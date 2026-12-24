// 个人随心记 · 主交互逻辑（原生 JS，无构建、无第三方库）
import * as store from './store.js';
import * as api from './api.js';
import { Recorder, extForMime } from './recorder.js';

const { formatTime } = api;

const $ = (sel, root = document) => root.querySelector(sel);

// ---------------- 常量 ----------------
const TEXT_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'qwen', label: '通义千问（兼容模式）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'THUDM/GLM-Z1-9B-0414' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'custom', label: '自定义（保留当前填写）', baseUrl: '', model: '' },
];

const ASR_PRESETS = [
  { id: 'siliconflow', label: '硅基流动 SenseVoice', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall' },
  { id: 'openai', label: 'OpenAI Whisper', baseUrl: 'https://api.openai.com/v1', model: 'whisper-1' },
  { id: 'qwen', label: '通义千问（兼容模式）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-asr-flash' },
  { id: 'custom', label: '自定义（保留当前填写）', baseUrl: '', model: '' },
];

// ---------------- 状态 ----------------
const recorder = new Recorder();

const state = {
  tab: 'record',
  sub: null, // { type: 'note'|'minute', id }
  draft: store.getDraft(),
  noteFilter: { q: '', tag: '全部' },
  // 录音
  recActive: false,
  recStarting: false,
  recSaving: false,
  recTarget: null, // { type:'page' } | { type:'note', noteId }
  recToolsOpen: false, // 记录页的「录音转文字」折叠区是否展开
  noteRecOpen: false, // 笔记详情里「录音与转写」可选区是否展开
  recTimer: null,
  pending: null, // 刚录完/上传的录音卡片 { noteId, recId }
  // 异步任务
  busy: null, // 'polish:<noteId>' | 'asr:<recId>' | 'minutes'
  errors: {},
  // 笔记编辑
  editingNote: false,
  editDraft: null,
  // 会议
  minuteForm: { time: '', attendees: '' },
  minuteSel: new Set(),
  minuteExportSel: new Set(),
  editingMinute: false,
  minuteEdit: null,
  // 其它
  audioUrls: [],
};

// 录音被系统打断（来电、切后台、锁屏回收等）时，录音器会自动收尾并把已录到的部分交回来，这里立即走正常保存流程
recorder.onAutoStop = (result) => {
  if (state.recActive) stopRecording(result);
};

// ---------------- 小工具 ----------------
function esc(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}
const escAttr = esc;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
}

function fmtSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024 * 1024) return Math.max(0, Math.round(b / 1024)) + ' KB';
  return (b / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtClock(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return '今天 ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return formatTime(d);
}

function stamp(d = new Date()) {
  // 精确到秒，避免同一分钟内多次导出时文件名相同互相覆盖
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function localDatetimeValue(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function humanDatetime(v) {
  return String(v || '').replace('T', ' ').trim();
}

function firstLine(text, max = 26) {
  const line = String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  return line.length > max ? line.slice(0, max) + '…' : line;
}

function noteTitle(note) {
  const t = firstLine(note.content);
  if (t) return t;
  if (note.recordings && note.recordings.length) return '（录音笔记）';
  return '（空白笔记）';
}

function sortDesc(list, field = 'createdAt') {
  return list.slice().sort((a, b) => new Date(b[field] || 0) - new Date(a[field] || 0));
}

function splitLines(v) {
  return String(v || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

// ---------------- Toast / 确认框 ----------------
let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function confirmDialog(message, okText = '确定') {
  return new Promise((resolve) => {
    const mask = $('#modal');
    const msg = $('#modal-msg');
    const ok = $('#modal-ok');
    const cancel = $('#modal-cancel');
    msg.textContent = message;
    ok.textContent = okText;
    mask.classList.remove('hidden');
    const done = (val) => {
      mask.classList.add('hidden');
      ok.onclick = null;
      cancel.onclick = null;
      mask.onclick = null;
      resolve(val);
    };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
    mask.onclick = (e) => {
      if (e.target === mask) done(false);
    };
  });
}

// ---------------- 导出 / 复制 ----------------
async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    /* 降级到 execCommand */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) {
    return false;
  }
}

function downloadText(filename, text, mime = 'text/markdown;charset=utf-8') {
  try {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return true;
  } catch (e) {
    return false;
  }
}

function noteToMarkdown(note) {
  const lines = [];
  lines.push(`# 随心记笔记｜${formatTime(note.createdAt)}`);
  lines.push('');
  lines.push(`- 标签：${note.tag || '笔记'}`);
  lines.push(`- 最后修改：${formatTime(note.updatedAt || note.createdAt)}`);
  lines.push('');
  lines.push('## 原始草稿');
  lines.push('');
  lines.push((note.content || '').trim() || '（无文字草稿）');
  const recs = note.recordings || [];
  recs.forEach((r, i) => {
    const t = String((r && r.transcript) || '').trim();
    if (t) {
      lines.push('');
      lines.push(`## 录音转写 ${i + 1}${r.duration ? `（${fmtDur(r.duration)}）` : ''}`);
      lines.push('');
      lines.push(t);
    }
  });
  if (note.aiText && note.aiText.trim()) {
    lines.push('');
    lines.push('## AI 润色稿');
    lines.push('');
    lines.push(note.aiText.trim());
  }
  if (note.memoryText && note.memoryText.trim()) {
    lines.push('');
    lines.push('## AI 回忆整理');
    lines.push('');
    lines.push(note.memoryText.trim());
  }
  lines.push('');
  return lines.join('\n');
}

function minuteToMarkdown(m) {
  const lines = [];
  lines.push(`# 会议纪要｜${m.time || formatTime(m.createdAt)}`);
  lines.push('');
  lines.push(`- **时间**：${m.time || '未填写'}`);
  lines.push(`- **参会人**：${m.attendees || '未填写'}`);
  lines.push('');
  lines.push('## 议题');
  lines.push('');
  if (m.topics && m.topics.length) m.topics.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
  else lines.push('（未提及）');
  lines.push('');
  lines.push('## 要点');
  lines.push('');
  if (m.points && m.points.length) m.points.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
  else lines.push('（未提及）');
  lines.push('');
  lines.push('## 待办事项');
  lines.push('');
  if (m.todos && m.todos.length) m.todos.forEach((t) => lines.push(`- [ ] ${t}`));
  else lines.push('（未提及）');
  lines.push('');
  lines.push('## 结论');
  lines.push('');
  if (m.conclusions && m.conclusions.length) m.conclusions.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
  else lines.push('（未提及）');
  lines.push('');
  lines.push('---');
  lines.push(`生成时间：${formatTime(m.createdAt)}`);
  lines.push('');
  return lines.join('\n');
}

// ---------------- 历史记录（详情页返回） ----------------
function pushHistory() {
  try {
    history.pushState({ sxj: 1 }, '');
  } catch (e) {
    /* 忽略 */
  }
}

function isRecBusy() {
  return state.recActive || state.recStarting;
}

// ---------------- 录音 ----------------
function recPanelHtml() {
  return `<div class="rec-panel" id="rec-panel">
    <div class="row between">
      <div class="rec-timer" id="rec-timer">${esc(fmtDur(recorder.elapsed()))}</div>
      <span class="muted"><span class="rec-dot"></span>录音中</span>
    </div>
    <p class="warn mt12">录音中请保持本页面在前台、屏幕常亮：iPhone 锁屏、切后台或来电会中断录音（已录部分会自动保存）。要锁屏录整段对话，请改用系统「语音备忘录」录完再回来导入。</p>
    <button class="btn primary block mt12" type="button" data-act="rec-stop">停止录音</button>
  </div>`;
}

function syncRecTimer() {
  if (state.recTimer) {
    clearInterval(state.recTimer);
    state.recTimer = null;
  }
  if (!state.recActive) return;
  const tick = () => {
    const el = document.getElementById('rec-timer');
    if (el) el.textContent = fmtDur(recorder.elapsed());
  };
  tick();
  state.recTimer = setInterval(tick, 250);
}

async function startRecording(target) {
  if (isRecBusy()) return;
  state.recStarting = true;
  delete state.errors.rec;
  render();
  try {
    await recorder.start();
    state.recActive = true;
    state.recTarget = target;
  } catch (e) {
    state.errors.rec = e.message || String(e);
  } finally {
    state.recStarting = false;
  }
  render();
}

async function stopRecording(autoResult) {
  if (!state.recActive) return;
  const target = state.recTarget;
  state.recActive = false;
  state.recTarget = null;
  state.recSaving = true;
  delete state.errors.rec;
  syncRecTimer();
  render();

  let result = autoResult || null;
  if (!result) {
    try {
      result = await recorder.stop();
    } catch (e) {
      state.recSaving = false;
      state.errors.rec = '停止录音失败：' + (e.message || e);
      render();
      return;
    }
  }
  if (!result || !result.size) {
    state.recSaving = false;
    state.errors.rec = '没有录到声音（音频为空）' + (result && result.aborted ? '，录音可能被系统打断' : '') + '。请检查麦克风权限后重试。';
    render();
    return;
  }

  try {
    const audioId = store.uid('a');
    const ext = extForMime(result.mime);
    const createdAt = new Date().toISOString();
    const name = `录音 ${formatTime(createdAt)}.${ext}`;
    await store.putAudio({
      id: audioId,
      blob: result.blob,
      mime: result.mime,
      name,
      duration: result.duration,
      size: result.size,
      createdAt,
    });
    const recMeta = {
      id: audioId,
      name,
      mime: result.mime,
      duration: result.duration,
      size: result.size,
      createdAt,
      transcript: '',
    };

    if (target && target.type === 'note') {
      const note = store.getNote(target.noteId);
      if (!note) throw new Error('目标笔记已不存在');
      store.updateNote(note.id, { recordings: [...(note.recordings || []), recMeta] });
      state.recSaving = false;
      state.sub = { type: 'note', id: note.id };
      state.editingNote = false;
      pushHistory();
      render();
      toast(result.aborted ? '录音被系统打断，已保存中断前的内容' : '录音已保存到这条笔记', 3200);
    } else {
      const note = store.addNote({ content: state.draft.content, tag: state.draft.tag, recordings: [recMeta] });
      state.draft = { content: '', tag: state.draft.tag };
      store.saveDraft(state.draft);
      state.recSaving = false;
      state.pending = { noteId: note.id, recId: audioId };
      state.recToolsOpen = false;
      delete state.errors['asr:' + audioId];
      render();
      if (result.aborted) toast('录音被系统打断（如来电、切后台或锁屏），已保存中断前的内容', 3600);
      else if (result.backgrounded) toast('提示：录音期间页面曾进入后台或锁屏，请试听确认是否完整', 3600);
    }
  } catch (e) {
    state.recSaving = false;
    state.errors.rec = '保存录音失败：' + (e.message || e);
    render();
  }
}

// ---------------- AI 补齐润色 ----------------
async function runPolish(noteId) {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  const note = store.getNote(noteId);
  if (!note) return;
  if (!note.content.trim()) {
    state.errors.polish = '原始草稿为空，无法润色';
    render();
    return;
  }
  delete state.errors.polish;
  state.busy = 'polish:' + noteId;
  render();
  let ok = false;
  try {
    const out = await api.polishDraft(note.content);
    store.updateNote(noteId, { aiText: out });
    ok = true;
  } catch (e) {
    state.errors.polish = e.message || String(e);
  }
  state.busy = null;
  render();
  if (ok) {
    toast('润色完成：原文与润色稿都已保存', 3000);
    const el = document.querySelector('#view .block-body.ai');
    if (el) el.scrollIntoView({ block: 'center' });
  }
}

// ---------------- AI 对话回忆整理 ----------------
async function runMemory(noteId) {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  const note = store.getNote(noteId);
  if (!note) return;
  const hasMaterial =
    !!String(note.content || '').trim() ||
    (note.recordings || []).some((r) => String((r && r.transcript) || '').trim());
  if (!hasMaterial) {
    state.errors.memory = '这条笔记既没有文字，也没有录音转写，无法整理';
    render();
    return;
  }
  delete state.errors.memory;
  state.busy = 'memory:' + noteId;
  render();
  let ok = false;
  try {
    const out = await api.organizeMemory(note);
    store.updateNote(noteId, { memoryText: out });
    ok = true;
  } catch (e) {
    state.errors.memory = e.message || String(e);
  }
  state.busy = null;
  render();
  if (ok) toast('对话回忆记录已生成并保存', 3000);
  return ok;
}

// ---------------- 语音转写 ----------------
async function runTranscribe(noteId, recId) {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  const note = store.getNote(noteId);
  if (!note) return;
  const rec = (note.recordings || []).find((r) => r.id === recId);
  if (!rec) return;
  const key = 'asr:' + recId;
  delete state.errors[key];
  state.busy = key;
  render();
  let ok = false;
  try {
    const audio = await store.getAudio(recId);
    if (!audio || !audio.blob) throw new Error('本机找不到这段录音的音频文件，无法转写');
    const ext = extForMime(audio.mime || rec.mime);
    const text = await api.transcribeAudio(audio.blob, 'audio.' + ext);
    const fresh = store.getNote(noteId);
    if (!fresh) throw new Error('笔记已被删除');
    const recs = (fresh.recordings || []).map((r) =>
      r.id === recId ? { ...r, transcript: text, transcribedAt: new Date().toISOString() } : r
    );
    store.updateNote(noteId, { recordings: recs });
    ok = true;
  } catch (e) {
    state.errors[key] = e.message || String(e);
  }
  state.busy = null;
  render();
  if (ok) toast('转写完成，已追加到这条笔记', 3000);
}

// ---------------- 上传音频文件转写 ----------------
async function handleAudioUpload(file) {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  if (!file) return;
  if (file.size === 0) {
    toast('这个音频文件是空的');
    return;
  }
  if (file.size > 200 * 1024 * 1024) {
    toast('文件超过 200MB，请换一个小一点的音频文件');
    return;
  }
  try {
    const audioId = store.uid('a');
    const mime = file.type || 'audio/mp4';
    const createdAt = new Date().toISOString();
    const name = file.name || `上传音频.${extForMime(mime)}`;
    const recMeta = {
      id: audioId,
      name,
      mime,
      duration: 0,
      size: file.size,
      createdAt,
      transcript: '',
      uploaded: true,
    };
    await store.putAudio({ id: audioId, blob: file, mime, name, duration: 0, size: file.size, createdAt });
    const note = store.addNote({ content: '', tag: '会议', recordings: [recMeta] });
    state.pending = { noteId: note.id, recId: audioId };
    delete state.errors['asr:' + audioId];
    render();
    await runTranscribe(note.id, audioId);
  } catch (e) {
    toast('上传音频失败：' + (e.message || e), 4000);
  }
}

// ---------------- 笔记列表 ----------------
function filteredNotes() {
  const q = state.noteFilter.q.trim().toLowerCase();
  const tag = state.noteFilter.tag;
  return sortDesc(store.getNotes())
    .filter((n) => tag === '全部' || n.tag === tag)
    .filter((n) => {
      if (!q) return true;
      const hay = [n.content || '', n.aiText || '', n.memoryText || '', ...(n.recordings || []).map((r) => r.transcript || '')]
        .join('\n')
        .toLowerCase();
      return hay.includes(q);
    });
}

function notesListHtml() {
  const list = filteredNotes();
  if (!list.length) {
    const hasAny = store.getNotes().length > 0;
    return `<div class="empty">${hasAny ? '没有匹配的笔记' : '还没有笔记<br>打开「记录」写下第一条吧'}</div>`;
  }
  return list
    .map((n) => {
      const recs = n.recordings || [];
      const hasTranscript = recs.some((r) => r.transcript);
      const hasText = !!String(n.content || '').trim();
      const preview = hasText ? n.content : recs.length ? '（录音笔记，暂无文字）' : '（空白笔记）';
      const badges = [];
      if (n.aiText) badges.push('<span class="badge ai">已润色</span>');
      if (recs.length) badges.push(`<span class="badge">录音 ${recs.length}</span>`);
      if (hasTranscript) badges.push('<span class="badge">转写</span>');
      // 列表里直接给最快的动作：没润色的点一下「AI 润色」，已润色的点一下「复制润色稿」
      const quick = hasText
        ? n.aiText
          ? `<button class="btn small" type="button" data-act="quick-copy-ai" data-id="${escAttr(n.id)}">复制润色稿</button>`
          : `<button class="btn small" type="button" data-act="quick-polish" data-id="${escAttr(n.id)}">AI 润色</button>`
        : '';
      return `<div class="note-item" data-act="open-note" data-id="${escAttr(n.id)}">
        <div class="note-top"><span class="pill">${esc(n.tag || '笔记')}</span><span class="note-time">${esc(fmtClock(n.createdAt))}</span></div>
        <div class="note-preview${hasText ? '' : ' placeholder'}">${esc(preview)}</div>
        ${badges.length || quick ? `<div class="note-foot"><div class="note-meta">${badges.join('')}</div>${quick}</div>` : ''}
      </div>`;
    })
    .join('');
}

function renderNotes() {
  const q = state.noteFilter.q;
  const tag = state.noteFilter.tag;
  const chips = ['全部', ...store.TAGS]
    .map((t) => `<button type="button" class="chip${tag === t ? ' active' : ''}" data-act="filter-tag" data-tag="${t}">${t}</button>`)
    .join('');
  return `<input id="note-search" type="search" placeholder="搜索笔记内容、转写、AI 稿" value="${escAttr(q)}" autocomplete="off" enterkeyhint="search">
    <div class="chips mt12" role="group" aria-label="按标签筛选">${chips}</div>
    <div id="notes-list" class="mt8">${notesListHtml()}</div>`;
}

function refreshNoteList() {
  const el = document.getElementById('notes-list');
  if (el) el.innerHTML = notesListHtml();
}

// ---------------- 笔记详情 ----------------
function renderNoteDetail(id) {
  const note = store.getNote(id);
  if (!note) return `<div class="empty">这条笔记不存在或已被删除</div>`;

  if (state.editingNote && state.editDraft) {
    const tagChips = store.TAGS.map(
      (t) => `<button type="button" class="chip${state.editDraft.tag === t ? ' active' : ''}" data-act="edit-tag" data-tag="${t}">${t}</button>`
    ).join('');
    return `<div class="mt8">
      <label class="field-label">标签</label>
      <div class="chips">${tagChips}</div>
      <label class="field-label mt12" for="edit-content">原始草稿（手动修改；润色稿和转写不会被动到）</label>
      <textarea id="edit-content" rows="9">${esc(state.editDraft.content)}</textarea>
      <div class="row mt12">
        <button class="btn primary" type="button" data-act="note-edit-save">保存修改</button>
        <button class="btn" type="button" data-act="note-edit-cancel">取消</button>
      </div>
    </div>`;
  }

  let html = '';
  if (state.recActive && state.recTarget && state.recTarget.type === 'note' && state.recTarget.noteId === id) {
    html += recPanelHtml();
  } else if (state.recSaving) {
    html += `<div class="card"><p class="muted" style="margin:0">正在保存录音…</p></div>`;
  }
  if (state.recStarting) {
    html += `<div class="card"><p class="muted" style="margin:0">等待麦克风授权…</p></div>`;
  }
  if (state.errors.rec) html += `<div class="error">${esc(state.errors.rec)}</div>`;

  // 1. 原始草稿（永久保留，可手动编辑）
  html += `<div class="block first">
    <div class="block-title"><span>原始草稿</span><span class="pill">${esc(note.tag || '笔记')}</span></div>
    ${String(note.content || '').trim() ? `<p class="note-text">${esc(note.content)}</p>` : `<p class="note-text placeholder">（无文字草稿）</p>`}
    <div class="row mt12">
      <button class="btn small" type="button" data-act="note-open-edit" data-id="${escAttr(note.id)}">编辑草稿</button>
    </div>
  </div>`;

  // 2. AI 润色稿（紧挨原文，一键复制）
  const polishing = state.busy === 'polish:' + note.id;
  const perr = state.errors.polish;
  const hasText = !!String(note.content || '').trim();
  html += `<div class="block">
    <div class="block-title"><span>AI 润色稿</span>${note.aiText ? '<span class="badge ai">不改原意 · 已保存</span>' : ''}</div>`;
  if (polishing) {
    html += `<div class="block-body"><p class="muted" style="margin:0">AI 正在润色，请稍候…</p></div>`;
  } else if (note.aiText) {
    html += `<div class="block-body ai"><p class="note-text">${esc(note.aiText)}</p></div>`;
  } else {
    html += `<div class="block-body"><p class="muted" style="margin:0">还没有润色稿。点下方按钮，AI 会补全语句、理顺逻辑、修正语病，不改原意。</p></div>`;
  }
  if (perr) html += `<div class="error">${esc(perr)}</div>`;
  html += `<div class="row mt12">
      ${
        note.aiText
          ? `<button class="btn primary" type="button" data-act="note-copy-ai" data-id="${escAttr(note.id)}">复制润色稿</button>
      <button class="btn" type="button" data-act="polish" data-id="${escAttr(note.id)}"${polishing ? ' disabled' : ''}>${polishing ? '生成中…' : '重新润色'}</button>`
          : `<button class="btn primary" type="button" data-act="polish" data-id="${escAttr(note.id)}"${polishing || !hasText ? ' disabled' : ''}>${polishing ? '生成中…' : 'AI 补齐润色'}</button>`
      }
    </div>
    <p class="hint">原文与润色稿同时保存、分开显示；对润色稿不满意可重新生成，原文不会被覆盖。${hasText ? '' : '（原始草稿为空时无法润色）'}</p>
  </div>`;

  // 3. 录音与转写（可选，放在文字之后；没有录音时收起，保持备忘录的简洁）
  const recs = note.recordings || [];
  if (!recs.length && !state.noteRecOpen) {
    html += `<div class="block"><div class="row between"><span class="muted">没有录音</span><button class="btn link" type="button" data-act="toggle-note-rec">录音与转写（可选）</button></div></div>`;
  } else {
  html += `<div class="block">
    <div class="block-title"><span>录音与转写${recs.length ? `（${recs.length}）` : ''}</span><span class="muted">可选</span></div>`;
  if (!recs.length) {
    html += `<p class="muted" style="margin:0 0 8px">没有录音。只写文字就不需要它；需要时可用系统「语音备忘录」录完，到「记录」页导入音频转文字，或在下面直接添加录音。</p>`;
  }
  recs.forEach((r, i) => {
    const key = 'asr:' + r.id;
    const busy = state.busy === key;
    const err = state.errors[key];
    const dur = r.duration ? fmtDur(r.duration) : '时长未知';
    html += `<div class="rec-item">
      <div class="rec-item-head"><span>录音 ${i + 1} · ${dur} · ${fmtSize(r.size || 0)}</span><span class="muted">${esc(fmtClock(r.createdAt))}</span></div>
      <audio controls preload="none" data-audio-id="${escAttr(r.id)}"></audio>
      <div class="row mt8">
        <button class="btn small${r.transcript ? '' : ' primary'}" type="button" data-act="asr" data-note="${escAttr(note.id)}" data-rec="${escAttr(r.id)}"${busy ? ' disabled' : ''}>${busy ? '转写中…' : r.transcript ? '重新转写' : '转写为文字'}</button>
        <button class="btn small danger" type="button" data-act="rec-delete" data-note="${escAttr(note.id)}" data-rec="${escAttr(r.id)}"${busy ? ' disabled' : ''}>删除录音</button>
      </div>
      ${err ? `<div class="error">${esc(err)}</div>` : ''}
      ${r.transcript ? `<p class="transcript">${esc(r.transcript)}</p>` : `<p class="hint">尚未转写。转写文本会显示在这里，不改动原始草稿。</p>`}
    </div>`;
  });
  html += `<div class="row mt12">
      ${state.recActive ? '' : `<button class="btn small" type="button" data-act="note-record" data-id="${escAttr(note.id)}">添加录音</button>`}
    </div>
  </div>`;
  }

  // 4. AI 回忆整理（把草稿 + 全部录音转写合成一段可复述的记录）
  const memoryBusy = state.busy === 'memory:' + note.id;
  const merr = state.errors.memory;
  const hasMemoryMaterial = hasText || recs.some((r) => String((r && r.transcript) || '').trim());
  html += `<div class="block">
    <div class="block-title"><span>AI 回忆整理</span>${note.memoryText ? '<span class="badge ai">已保存</span>' : ''}</div>`;
  if (memoryBusy) {
    html += `<div class="block-body"><p class="muted" style="margin:0">AI 正在把草稿和录音转写整理成对话回忆记录，内容多时需要等一会儿…</p></div>`;
  } else if (note.memoryText) {
    html += `<div class="block-body ai"><p class="note-text">${esc(note.memoryText)}</p></div>`;
  } else {
    html += `<div class="block-body"><p class="muted" style="margin:0">把原始草稿和所有录音转写合起来，整理成一段对话回忆：概要、聊了什么、对方说的、我说的、关键信息、待办约定，再给出一段第一人称的复述，方便你回忆和转述。</p></div>`;
  }
  if (merr) html += `<div class="error">${esc(merr)}</div>`;
  html += `<div class="row mt12">
      <button class="btn${note.memoryText ? '' : ' primary'}" type="button" data-act="memory" data-id="${escAttr(note.id)}"${memoryBusy || !hasMemoryMaterial ? ' disabled' : ''}>${memoryBusy ? '整理中…' : note.memoryText ? '重新整理' : 'AI 整理成回忆记录'}</button>
      ${note.memoryText ? `<button class="btn" type="button" data-act="note-copy-memory" data-id="${escAttr(note.id)}">复制回忆记录</button>` : ''}
    </div>
    <p class="hint">基于草稿 + 全部录音转写生成，结果单独保存，不会改动原始草稿、润色稿和转写；对结果不满意可以重新整理。${hasMemoryMaterial ? '' : '（需要先有文字草稿或录音转写）'}</p>
  </div>`;

  // 5. 底部操作
  html += `<div class="row mt24">
      <button class="btn" type="button" data-act="note-export" data-id="${escAttr(note.id)}">导出 Markdown</button>
      <button class="btn" type="button" data-act="note-copy" data-id="${escAttr(note.id)}">复制 Markdown</button>
      <button class="btn danger" type="button" data-act="note-delete" data-id="${escAttr(note.id)}">删除笔记</button>
    </div>
    <p class="hint">数据只保存在本机，清除浏览器数据会丢失。重要内容请及时导出 Markdown，或到「设置」导出备份。</p>`;
  return html;
}

function hydrateAudio(root, note) {
  const recs = note.recordings || [];
  recs.forEach((r) => {
    const el = root.querySelector(`audio[data-audio-id="${r.id}"]`);
    if (!el) return;
    store
      .getAudio(r.id)
      .then((audio) => {
        if (!audio || !audio.blob) return;
        if (!document.body.contains(el)) return;
        const url = URL.createObjectURL(audio.blob);
        state.audioUrls.push(url);
        el.src = url;
      })
      .catch(() => {});
  });
}

function revokeAudioUrls() {
  state.audioUrls.forEach((u) => {
    try {
      URL.revokeObjectURL(u);
    } catch (e) {
      /* 忽略 */
    }
  });
  state.audioUrls = [];
}

function openNote(id) {
  state.sub = { type: 'note', id };
  state.editingNote = false;
  state.editDraft = null;
  state.noteRecOpen = false;
  state.errors = {};
  pushHistory();
  render();
  window.scrollTo(0, 0);
}

// ---------------- 记录页 ----------------
function pendingHtml() {
  const p = state.pending;
  if (!p) return '';
  const note = store.getNote(p.noteId);
  const rec = note ? (note.recordings || []).find((r) => r.id === p.recId) : null;
  if (!note || !rec) {
    state.pending = null;
    return '';
  }
  const key = 'asr:' + p.recId;
  const busy = state.busy === key;
  const err = state.errors[key];
  const transcript = rec.transcript || '';
  let html = `<div class="card">
    <div class="row between">
      <strong>已保存录音 ${rec.duration ? fmtDur(rec.duration) : '（上传音频）'}</strong>
      <span class="muted">${fmtSize(rec.size || 0)}</span>
    </div>
    <div class="muted mt8">已存入笔记：${esc(noteTitle(note))}</div>`;
  if (transcript) {
    html += `<div class="ok-text">转写完成，已追加到这条笔记：</div><p class="transcript">${esc(transcript)}</p>`;
  } else if (err) {
    html += `<div class="error">${esc(err)}</div>`;
  }
  const memBusy = state.busy === 'memory:' + p.noteId;
  html += `<div class="row mt12">
      ${transcript ? `<button class="btn primary" type="button" data-act="pending-memory"${memBusy ? ' disabled' : ''}>${memBusy ? '整理中…' : 'AI 整理成回忆记录'}</button>` : `<button class="btn primary" type="button" data-act="pending-asr"${busy ? ' disabled' : ''}>${busy ? '转写中…' : err ? '重试转写' : '转写这段录音'}</button>`}
      <button class="btn" type="button" data-act="pending-open">查看笔记</button>
      <button class="btn link" type="button" data-act="pending-dismiss">收起</button>
    </div>`;
  if (!transcript && !busy) {
    html += `<p class="hint">转写会把识别出的文字追加到该笔记的「录音与转写」里，不会覆盖原始草稿。${err ? '若一直失败，请到「设置」检查语音转写配置。' : ''}</p>`;
  }
  html += `</div>`;
  return html;
}

function renderRecord() {
  const tagChips = store.TAGS.map(
    (t) => `<button type="button" class="chip${state.draft.tag === t ? ' active' : ''}" data-act="draft-tag" data-tag="${t}">${t}</button>`
  ).join('');

  let html = `<div class="chips" role="group" aria-label="笔记标签">${tagChips}</div>
    <textarea id="draft" class="mt12" rows="7" placeholder="随手写，不用通顺、不用完整……&#10;写完点「AI 润色并保存」，原文永久保留" autocomplete="off">${esc(state.draft.content)}</textarea>
    <div class="row mt12">
      <button class="btn primary grow" type="button" data-act="save-polish">AI 润色并保存</button>
      <button class="btn" type="button" data-act="save-note">只保存原文</button>
    </div>
    <p class="hint">原文与润色稿分开保存，润色只补全语句、理顺逻辑、修正语病，不改原意、不覆盖原文。输入内容会自动暂存。</p>`;

  // 录音 / 导入音频转文字：可选功能，默认收起，不打扰「打开就写」
  if (state.recActive && state.recTarget && state.recTarget.type === 'page') {
    html += recPanelHtml();
  } else if (state.recSaving) {
    html += `<div class="card"><p class="muted" style="margin:0">正在保存录音…</p></div>`;
  } else if (state.recToolsOpen) {
    html += `<div class="card" id="rec-tools">
      <div class="row">
        <button class="btn grow" type="button" data-act="rec-start"${state.recStarting ? ' disabled' : ''}>${state.recStarting ? '等待麦克风授权…' : '录一段音'}</button>
        <button class="btn grow" type="button" data-act="upload-audio">导入音频转文字</button>
      </div>
      <p class="hint">网页录音时若 iPhone 锁屏、切后台或来电会中断（已录到的部分会自动保存）。要锁屏录整段对话：用系统「语音备忘录」录完 → 分享「存储到文件」→ 回来点「导入音频转文字」。录音前请确认现场允许录音。</p>
      <input type="file" id="audio-file" class="visually-hidden" accept="audio/*,.m4a,.mp3,.wav,.aac,.webm,.ogg,.amr,.flac" tabindex="-1" aria-hidden="true">
    </div>`;
  } else if (state.errors.rec) {
    html += `<div class="error">${esc(state.errors.rec)}</div>`;
  }

  html += pendingHtml();

  html += `<div class="row mt12">
      <button class="btn link" type="button" data-act="toggle-rec" aria-expanded="${state.recToolsOpen ? 'true' : 'false'}">${state.recToolsOpen ? '收起录音转文字' : '录音转文字（可选）'}</button>
      <span class="muted">·</span>
      <button class="btn link" type="button" data-act="go-notes">全部笔记 ›</button>
    </div>`;
  return html;
}

function saveDraftAsNote() {
  const content = state.draft.content;
  if (!content.trim()) {
    toast('先写点内容再保存');
    return;
  }
  store.addNote({ content, tag: state.draft.tag });
  state.draft = { content: '', tag: state.draft.tag };
  store.saveDraft(state.draft);
  render();
  const ta = document.getElementById('draft');
  if (ta) ta.focus({ preventScroll: true });
  toast('原文已保存，可以接着写下一条');
}

// 主流程：写完一键润色并保存（原文不覆盖，润色稿出来后直接可复制）
async function saveAndPolish() {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  const content = state.draft.content;
  if (!content.trim()) {
    toast('先写点内容，再点「AI 润色并保存」');
    return;
  }
  const note = store.addNote({ content, tag: state.draft.tag });
  state.draft = { content: '', tag: state.draft.tag };
  store.saveDraft(state.draft);
  state.sub = { type: 'note', id: note.id };
  state.editingNote = false;
  state.editDraft = null;
  state.errors = {};
  pushHistory();
  window.scrollTo(0, 0);
  await runPolish(note.id);
}

// ---------------- 会议页 ----------------
function pickRowHtml(n) {
  const recs = n.recordings || [];
  const hasT = recs.some((r) => r.transcript);
  const hasText = !!String(n.content || '').trim();
  let badgeText = '';
  if (recs.length) badgeText = `录音 ${recs.length}${hasT ? ' · 含转写' : ''}`;
  else if (n.aiText) badgeText = '有 AI 润色稿';
  return `<label class="pick-row">
    <input type="checkbox" data-pick-note="${escAttr(n.id)}"${state.minuteSel.has(n.id) ? ' checked' : ''}>
    <span class="pick-main">
      <span class="note-top" style="margin-bottom:3px"><span class="pill">${esc(n.tag || '笔记')}</span><span class="note-time">${esc(fmtClock(n.createdAt))}</span></span>
      <span class="pick-preview${hasText ? '' : ' placeholder'}">${esc(hasText ? n.content : '（无文字草稿）')}</span>
      ${badgeText ? `<span class="note-meta"><span class="badge">${esc(badgeText)}</span></span>` : ''}
    </span>
  </label>`;
}

function minutesListHtml() {
  const minutes = sortDesc(store.getMinutes());
  return minutes
    .map((m) => {
      const title = (m.topics && m.topics[0]) || (m.points && m.points[0]) || '（未列议题）';
      const sub = [m.time || '', m.attendees ? '参会：' + m.attendees : ''].filter(Boolean).join(' · ');
      const count = (m.points || []).length;
      return `<div class="minutes-item">
        <input type="checkbox" data-pick-min="${escAttr(m.id)}"${state.minuteExportSel.has(m.id) ? ' checked' : ''} aria-label="选择这条纪要">
        <div class="minutes-main" data-act="open-minute" data-id="${escAttr(m.id)}">
          <div class="minutes-title">${esc(title)}</div>
          <div class="minutes-sub">${esc(sub)}${count ? ` · 要点 ${count} 条` : ''}</div>
        </div>
      </div>`;
    })
    .join('');
}

function pruneSet(set, list) {
  const ids = new Set(list.map((x) => x.id));
  Array.from(set).forEach((id) => {
    if (!ids.has(id)) set.delete(id);
  });
}

function renderMinutes() {
  const notes = sortDesc(store.getNotes());
  pruneSet(state.minuteSel, notes);
  const sel = state.minuteSel;
  const allSelected = notes.length > 0 && notes.every((n) => sel.has(n.id));
  const busy = state.busy === 'minutes';

  let html = `<div class="set-title" style="margin-top:2px">新建会议纪要</div>
    <p class="hint" style="margin-top:2px">勾选本次会议的速记笔记（原始草稿与录音转写会一起作为材料），填写时间和参会人，一键生成结构化纪要。</p>
    <div class="card">
      <label class="field-label" for="min-time">会议时间</label>
      <input id="min-time" type="datetime-local" value="${escAttr(state.minuteForm.time)}">
      <label class="field-label mt12" for="min-att">参会人（手动填写）</label>
      <input id="min-att" type="text" placeholder="例如：张三、李四、王五" value="${escAttr(state.minuteForm.attendees)}" autocomplete="off">
      <div class="row between mt12">
        <span class="field-label" style="margin:0">选择笔记（可多选）</span>
        <button id="btn-pick-all" class="btn link" type="button" data-act="min-pick-all">${allSelected ? '取消全选' : '全选'}</button>
      </div>
      ${notes.length ? `<div class="picker mt8">${notes.map(pickRowHtml).join('')}</div>` : `<div class="empty" style="padding:20px 0">还没有笔记，请先到「记录」页记录</div>`}
      ${state.errors.minutes ? `<div class="error">${esc(state.errors.minutes)}</div>` : ''}
      <button id="btn-min-gen" class="btn primary block mt12" type="button" data-act="minutes-gen"${busy || !sel.size ? ' disabled' : ''}>${busy ? '正在生成纪要…' : sel.size ? `生成会议纪要（已选 ${sel.size} 条）` : '生成会议纪要'}</button>
      <div id="min-gen-msg" class="hint">${busy ? '正在整理材料并请求大模型，通常需要 10~40 秒，请保持页面在前台。' : '纪要生成后会自动保存，可编辑、导出；源笔记不会被改动。'}</div>
    </div>`;

  const minutes = sortDesc(store.getMinutes());
  pruneSet(state.minuteExportSel, minutes);
  const expCount = state.minuteExportSel.size;
  html += `<div class="section-title">已有纪要（${minutes.length}）</div>`;
  if (!minutes.length) {
    html += `<div class="empty" style="padding:20px 0">还没有纪要。生成后可在这里查看、编辑、合并导出。</div>`;
  } else {
    html += `<div class="row between">
        <span class="muted">勾选多条可合并导出 Markdown</span>
        <button id="btn-min-export" class="btn small" type="button" data-act="min-export-sel"${expCount ? '' : ' disabled'}>${expCount ? `导出所选（${expCount}）` : '导出所选'}</button>
      </div>
      <div id="minutes-list" class="mt8">${minutesListHtml()}</div>`;
  }
  return html;
}

function updateMinutesFormUi() {
  const notes = store.getNotes();
  pruneSet(state.minuteSel, notes);
  const btn = document.getElementById('btn-min-gen');
  if (btn) {
    const busy = state.busy === 'minutes';
    btn.disabled = busy || state.minuteSel.size === 0;
    btn.textContent = busy ? '正在生成纪要…' : state.minuteSel.size ? `生成会议纪要（已选 ${state.minuteSel.size} 条）` : '生成会议纪要';
  }
  const all = document.getElementById('btn-pick-all');
  if (all) {
    const allSelected = notes.length > 0 && notes.every((n) => state.minuteSel.has(n.id));
    all.textContent = allSelected ? '取消全选' : '全选';
  }
}

function updateMinExportUi() {
  const btn = document.getElementById('btn-min-export');
  if (!btn) return;
  const n = state.minuteExportSel.size;
  btn.disabled = n === 0;
  btn.textContent = n ? `导出所选（${n}）` : '导出所选';
}

async function runGenerateMinutes() {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  delete state.errors.minutes;
  const notes = store.getNotes().filter((n) => state.minuteSel.has(n.id));
  if (!notes.length) {
    state.errors.minutes = '请至少勾选一条笔记';
    render();
    return;
  }
  const timeRaw = state.minuteForm.time || localDatetimeValue(new Date());
  const timeHuman = humanDatetime(timeRaw);
  const attendees = state.minuteForm.attendees.trim();
  state.busy = 'minutes';
  render();
  try {
    const res = await api.generateMinutes(notes, { time: timeHuman, attendees });
    const now = new Date().toISOString();
    const minute = {
      id: store.uid('m'),
      time: timeHuman,
      attendees,
      topics: res.topics,
      points: res.points,
      todos: res.todos,
      conclusions: res.conclusions,
      partial: !!res.partial,
      sourceNoteIds: notes.map((n) => n.id),
      sourceTitles: notes.map((n) => noteTitle(n)),
      createdAt: now,
      updatedAt: now,
    };
    store.addMinute(minute);
    state.minuteSel = new Set();
    state.busy = null;
    state.errors = {};
    state.sub = { type: 'minute', id: minute.id };
    state.editingMinute = false;
    state.minuteEdit = null;
    pushHistory();
    render();
    window.scrollTo(0, 0);
    toast(res.partial ? '已生成：模型未按结构返回，已整理为要点，请检查' : '会议纪要已生成并保存', 3000);
  } catch (e) {
    state.busy = null;
    state.errors.minutes = e.message || String(e);
    render();
  }
}

// ---------------- 纪要详情 ----------------
function listHtml(items, ordered = true) {
  const tag = ordered ? 'ol' : 'ul';
  return `<${tag} class="min-list">${items.map((i) => `<li>${esc(i)}</li>`).join('')}</${tag}>`;
}

function minuteSection(title, items, ordered = true) {
  return `<div class="min-block">
    <h2>${title}</h2>
    ${items && items.length ? listHtml(items, ordered) : '<p class="muted" style="margin:4px 0 0">（未提及）</p>'}
  </div>`;
}

function renderMinuteDetail(id) {
  const m = store.getMinute(id);
  if (!m) return `<div class="empty">这条纪要不存在或已被删除</div>`;

  if (state.editingMinute && state.minuteEdit) {
    const e = state.minuteEdit;
    return `<div class="card" style="margin-top:4px">
      <label class="field-label" for="me-time">时间</label>
      <input id="me-time" type="text" value="${escAttr(e.time)}">
      <label class="field-label mt12" for="me-att">参会人</label>
      <input id="me-att" type="text" value="${escAttr(e.attendees)}">
      <label class="field-label mt12" for="me-topics">议题（每行一条）</label>
      <textarea id="me-topics" rows="3">${esc(e.topics)}</textarea>
      <label class="field-label mt12" for="me-points">要点（每行一条）</label>
      <textarea id="me-points" rows="8">${esc(e.points)}</textarea>
      <label class="field-label mt12" for="me-todos">待办事项（每行一条）</label>
      <textarea id="me-todos" rows="4">${esc(e.todos)}</textarea>
      <label class="field-label mt12" for="me-concl">结论（每行一条）</label>
      <textarea id="me-concl" rows="4">${esc(e.conclusions)}</textarea>
      <div class="row mt12">
        <button class="btn primary" type="button" data-act="minute-edit-save">保存修改</button>
        <button class="btn" type="button" data-act="minute-edit-cancel">取消</button>
      </div>
    </div>`;
  }

  let html = `<div class="card" style="margin-top:4px">
      <p class="min-meta"><span>时间：</span>${esc(m.time || '未填写')}<br><span>参会人：</span>${esc(m.attendees || '未填写')}</p>
    </div>`;
  if (m.partial) {
    html += `<div class="warn mt12">本次模型没有按结构化格式返回，内容已按“要点”整理，请检查并手动编辑补全。</div>`;
  }
  html += minuteSection('议题', m.topics);
  html += minuteSection('要点', m.points);
  html += minuteSection('待办事项', m.todos);
  html += minuteSection('结论', m.conclusions);
  html += `<div class="row mt24">
      <button class="btn" type="button" data-act="minute-edit" data-id="${escAttr(m.id)}">编辑纪要</button>
      <button class="btn" type="button" data-act="minute-export" data-id="${escAttr(m.id)}">导出 Markdown</button>
      <button class="btn" type="button" data-act="minute-copy" data-id="${escAttr(m.id)}">复制 Markdown</button>
      <button class="btn danger" type="button" data-act="minute-delete" data-id="${escAttr(m.id)}">删除纪要</button>
    </div>
    <p class="hint">${m.sourceTitles && m.sourceTitles.length ? `由 ${m.sourceTitles.length} 条笔记生成：${esc(m.sourceTitles.join('；'))}。` : ''}生成时间 ${esc(formatTime(m.createdAt))}。重要纪要请及时导出备份，数据只保存在本机。</p>`;
  return html;
}

function openMinute(id) {
  state.sub = { type: 'minute', id };
  state.editingMinute = false;
  state.minuteEdit = null;
  state.errors = {};
  pushHistory();
  render();
  window.scrollTo(0, 0);
}

function startMinuteEdit() {
  const id = state.sub && state.sub.id;
  const m = id ? store.getMinute(id) : null;
  if (!m) return;
  state.editingMinute = true;
  state.minuteEdit = {
    time: m.time || '',
    attendees: m.attendees || '',
    topics: (m.topics || []).join('\n'),
    points: (m.points || []).join('\n'),
    todos: (m.todos || []).join('\n'),
    conclusions: (m.conclusions || []).join('\n'),
  };
  render();
}

function saveMinuteEdit() {
  const id = state.sub && state.sub.id;
  const e = state.minuteEdit;
  if (!id || !e) return;
  store.updateMinute(id, {
    time: e.time.trim(),
    attendees: e.attendees.trim(),
    topics: splitLines(e.topics),
    points: splitLines(e.points),
    todos: splitLines(e.todos),
    conclusions: splitLines(e.conclusions),
  });
  state.editingMinute = false;
  state.minuteEdit = null;
  render();
  toast('纪要修改已保存');
}

// ---------------- 设置页 ----------------
function presetOptionsHtml(presets, cur) {
  const matched = presets.find((p) => p.id !== 'custom' && p.baseUrl === cur.baseUrl && p.model === cur.model);
  const curId = matched ? matched.id : 'custom';
  return presets.map((p) => `<option value="${p.id}"${p.id === curId ? ' selected' : ''}>${esc(p.label)}</option>`).join('');
}

function renderSettings() {
  const s = store.getSettings();
  const asrReuse = !!s.asr.reuseText;

  const textCard = `<div class="card" style="margin-top:8px">
      <label class="field-label" for="set-text-preset">服务商预设</label>
      <select id="set-text-preset" data-setting="text.preset">${presetOptionsHtml(TEXT_PRESETS, s.text)}</select>
      <label class="field-label mt12" for="set-text-url">Base URL</label>
      <input id="set-text-url" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" value="${escAttr(s.text.baseUrl)}" data-setting="text.baseUrl" placeholder="https://api.deepseek.com/v1">
      <label class="field-label mt12" for="set-text-key">API Key（只保存在本机）</label>
      <input id="set-text-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" value="${escAttr(s.text.apiKey)}" data-setting="text.apiKey" placeholder="sk-...">
      <label class="field-label mt12" for="set-text-model">模型名</label>
      <input id="set-text-model" type="text" autocapitalize="off" autocomplete="off" spellcheck="false" value="${escAttr(s.text.model)}" data-setting="text.model" placeholder="deepseek-chat">
      <p class="hint">接口需兼容 OpenAI 的 /chat/completions。修改后自动保存；如提示“网络请求失败”，多半是该服务不允许浏览器直连（跨域 CORS），可换服务商或按部署说明搭转发代理。</p>
    </div>`;

  const asrCard = `<div class="card" style="margin-top:8px">
      <label class="check-row" style="padding-top:0">
        <input type="checkbox" data-setting="asr.reuseText"${asrReuse ? ' checked' : ''}>
        <span>转写沿用上面的文本模型配置</span>
      </label>
      ${
        asrReuse
          ? `<p class="hint" style="margin-top:0">已沿用文本模型的 Base URL、API Key 和模型名。注意：只有该服务同时支持 /audio/transcriptions 才能转写，否则请取消勾选并单独配置。</p>`
          : `<label class="field-label" for="set-asr-preset">服务商预设</label>
        <select id="set-asr-preset" data-setting="asr.preset">${presetOptionsHtml(ASR_PRESETS, s.asr)}</select>
        <label class="field-label mt12" for="set-asr-url">Base URL</label>
        <input id="set-asr-url" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" value="${escAttr(s.asr.baseUrl)}" data-setting="asr.baseUrl" placeholder="https://api.siliconflow.cn/v1">
        <label class="field-label mt12" for="set-asr-key">API Key（只保存在本机）</label>
        <input id="set-asr-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" value="${escAttr(s.asr.apiKey)}" data-setting="asr.apiKey" placeholder="sk-...">
        <label class="field-label mt12" for="set-asr-model">模型名</label>
        <input id="set-asr-model" type="text" autocapitalize="off" autocomplete="off" spellcheck="false" value="${escAttr(s.asr.model)}" data-setting="asr.model" placeholder="FunAudioLLM/SenseVoiceSmall">`
      }
      <p class="hint">转写走 OpenAI 兼容的 /audio/transcriptions（上传音频文件）。不同服务商开放情况不同，以服务商控制台为准；修改后自动保存。</p>
    </div>`;

  return `<div class="set-title" style="margin-top:2px">文本模型（用于 AI 补齐润色、生成纪要）</div>
    ${textCard}
    <div class="set-title">语音转写（用于录音转文字）</div>
    ${asrCard}
    <div class="set-title">数据与备份</div>
    <div class="card" style="margin-top:8px">
      <p class="muted" id="storage-usage" style="margin:0;line-height:1.6">正在统计本机存储占用…</p>
      <div class="row mt12">
        <button class="btn" type="button" data-act="export-backup">导出备份（JSON）</button>
        <button class="btn" type="button" data-act="import-backup">导入备份</button>
      </div>
      <input type="file" id="backup-file" class="visually-hidden" accept="application/json,.json" tabindex="-1" aria-hidden="true">
      <p class="hint">备份包含全部笔记、纪要与模型配置（不含 API Key，也不含录音音频文件）。重要纪要请记得手动导出 Markdown 或 JSON 备份。</p>
      <div class="row mt16">
        <button class="btn danger" type="button" data-act="clear-all">清空全部数据</button>
      </div>
      <p class="hint">清空会删除全部笔记、纪要、录音和草稿（保留设置与 API Key），不可恢复。</p>
    </div>
    <div class="set-title">关于</div>
    <div class="card" style="margin-top:8px">
      <p class="muted" style="margin:0;line-height:1.75">随心记 · AI 备忘录（本地优先 PWA）<br>所有笔记、纪要、录音仅保存在这台设备的浏览器中，不上传任何服务器（AI 润色、转写时才会把对应文字/音频发给你配置的模型服务）。<br>录音前请确认现场允许录音，遵守所在场所的合规要求。</p>
    </div>`;
}

async function fillStorageUsage() {
  let text = '';
  try {
    let audioBytes = 0;
    let audioCount = 0;
    try {
      const metas = await store.getAllAudioMeta();
      audioCount = metas.length;
      audioBytes = metas.reduce((sum, m) => sum + (m.size || 0), 0);
    } catch (e) {
      /* 音频库不可用时忽略 */
    }
    const notes = store.getNotes().length;
    const minutes = store.getMinutes().length;
    let quotaText = '';
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est && est.quota) quotaText = `；浏览器可用配额约 ${fmtSize(est.quota)}`;
      }
    } catch (e) {
      /* 忽略 */
    }
    text = `本机现有：笔记 ${notes} 条、纪要 ${minutes} 条、录音 ${audioCount} 段（${fmtSize(audioBytes)}）${quotaText}。`;
  } catch (e) {
    text = '无法统计存储占用';
  }
  const el = document.getElementById('storage-usage');
  if (el) el.textContent = text;
}

function applyPreset(presetId) {
  const s = store.getSettings();
  const isText = presetId.indexOf('text.') === 0;
  const which = isText ? 'text' : 'asr';
  const list = isText ? TEXT_PRESETS : ASR_PRESETS;
  const p = list.find((x) => x.id === presetId.split('.')[1]);
  if (p && p.id !== 'custom') {
    s[which].baseUrl = p.baseUrl;
    s[which].model = p.model;
    store.saveSettings(s);
    toast('已应用预设并保存，请填写 API Key', 2600);
  }
  render();
}

async function handleBackupImport(file) {
  try {
    const text = await file.text();
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      throw new Error('不是有效的 JSON 文件');
    }
    const cnt = Array.isArray(obj.notes) ? obj.notes.length : 0;
    const mcnt = Array.isArray(obj.minutes) ? obj.minutes.length : 0;
    const ok = await confirmDialog(
      `导入备份将覆盖当前全部笔记与纪要（音频文件不导入也不删除）。\n\n备份内容：笔记 ${cnt} 条、纪要 ${mcnt} 条。\n确定导入吗？`,
      '导入'
    );
    if (!ok) return;
    store.importBackup(obj);
    state.noteFilter = { q: '', tag: '全部' };
    render();
    toast(`已导入：笔记 ${cnt} 条、纪要 ${mcnt} 条`, 3200);
  } catch (e) {
    toast('导入失败：' + (e.message || e), 4200);
  }
}

function exportBackup() {
  const data = JSON.stringify(store.buildBackup(), null, 2);
  const ok = downloadText(`随心记-备份-${stamp()}.json`, data, 'application/json;charset=utf-8');
  toast(ok ? '已导出备份 JSON（不含录音与 API Key）' : '导出失败，请重试', 3200);
}

async function clearAll() {
  const ok = await confirmDialog('确定清空全部数据吗？\n将删除所有笔记、纪要、录音和草稿，不可恢复。\n（设置与 API Key 会保留）', '清空');
  if (!ok) return;
  try {
    await store.clearAllData();
    state.pending = null;
    state.minuteSel = new Set();
    state.minuteExportSel = new Set();
    state.draft = { content: '', tag: '会议' };
    render();
    toast('已清空全部数据', 3000);
  } catch (e) {
    toast('清空失败：' + (e.message || e), 4000);
  }
}

// ---------------- 渲染入口 ----------------
function renderTopbar() {
  const back = $('#btn-back');
  const title = $('#top-title');
  if (state.sub) {
    back.classList.remove('hidden');
    title.textContent = state.sub.type === 'note' ? '笔记详情' : '会议纪要';
  } else {
    back.classList.add('hidden');
    title.textContent = { record: '随心记 · 备忘录', notes: '笔记', minutes: '会议', settings: '设置' }[state.tab] || '随心记';
  }
  const activeTab = state.sub ? (state.sub.type === 'note' ? 'notes' : 'minutes') : state.tab;
  document.querySelectorAll('#tabbar button[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === activeTab);
  });
}

function render() {
  revokeAudioUrls();
  renderTopbar();
  const view = $('#view');

  let html = '';
  if (state.sub && state.sub.type === 'note') html = renderNoteDetail(state.sub.id);
  else if (state.sub && state.sub.type === 'minute') html = renderMinuteDetail(state.sub.id);
  else if (state.tab === 'notes') html = renderNotes();
  else if (state.tab === 'minutes') html = renderMinutes();
  else if (state.tab === 'settings') html = renderSettings();
  else html = renderRecord();

  view.innerHTML = html;
  syncRecTimer();

  if (state.sub && state.sub.type === 'note') {
    const n = store.getNote(state.sub.id);
    if (n) hydrateAudio(view, n);
  }
  if (!state.sub && state.tab === 'settings') fillStorageUsage();
}

// ---------------- 事件：点击 ----------------
async function handleAction(act, el) {
  switch (act) {
    // 记录页
    case 'draft-tag': {
      state.draft.tag = el.dataset.tag;
      store.saveDraft(state.draft);
      render();
      return;
    }
    case 'save-note':
      saveDraftAsNote();
      return;
    case 'save-polish':
      await saveAndPolish();
      return;
    case 'toggle-rec':
      state.recToolsOpen = !state.recToolsOpen;
      render();
      return;
    case 'toggle-note-rec':
      state.noteRecOpen = !state.noteRecOpen;
      render();
      return;
    case 'rec-start':
      await startRecording({ type: 'page' });
      return;
    case 'rec-stop':
      await stopRecording();
      return;
    case 'upload-audio': {
      const input = document.getElementById('audio-file');
      if (input) input.click();
      return;
    }
    case 'go-notes':
      state.tab = 'notes';
      state.sub = null;
      render();
      window.scrollTo(0, 0);
      return;
    case 'pending-asr': {
      if (state.pending) await runTranscribe(state.pending.noteId, state.pending.recId);
      return;
    }
    case 'pending-memory': {
      if (!state.pending) return;
      const pid = state.pending.noteId;
      const ok = await runMemory(pid);
      const fresh = store.getNote(pid);
      if (ok && fresh) {
        state.pending = null;
        openNote(pid);
      }
      return;
    }
    case 'pending-open': {
      if (state.pending) openNote(state.pending.noteId);
      return;
    }
    case 'pending-dismiss':
      state.pending = null;
      render();
      return;

    // 笔记列表
    case 'filter-tag': {
      state.noteFilter.tag = el.dataset.tag;
      render();
      return;
    }
    case 'open-note':
      openNote(el.dataset.id);
      return;

    // 笔记详情
    case 'note-record': {
      const id = el.dataset.id;
      if (state.recActive) {
        toast('正在录音中');
        return;
      }
      await startRecording({ type: 'note', noteId: id });
      return;
    }
    case 'note-open-edit': {
      const n = store.getNote(el.dataset.id);
      if (!n) return;
      state.editingNote = true;
      state.editDraft = { content: n.content || '', tag: n.tag || '随手记' };
      delete state.errors.polish;
      render();
      return;
    }
    case 'edit-tag': {
      if (!state.editDraft) return;
      state.editDraft.tag = el.dataset.tag;
      render();
      return;
    }
    case 'note-edit-save': {
      const id = state.sub && state.sub.id;
      if (!id || !state.editDraft) return;
      store.updateNote(id, { content: state.editDraft.content, tag: state.editDraft.tag });
      state.editingNote = false;
      state.editDraft = null;
      delete state.errors.polish;
      render();
      toast('修改已保存');
      return;
    }
    case 'note-edit-cancel':
      state.editingNote = false;
      state.editDraft = null;
      render();
      return;
    case 'quick-polish': {
      await runPolish(el.dataset.id);
      if (state.errors.polish) toast(state.errors.polish, 4000);
      return;
    }
    case 'quick-copy-ai': {
      const n = store.getNote(el.dataset.id);
      if (!n || !n.aiText) return;
      const ok = await copyText(n.aiText);
      toast(ok ? '润色稿已复制' : '复制失败，请长按文字手动复制');
      return;
    }
    case 'polish':
      await runPolish(el.dataset.id);
      return;
    case 'memory':
      await runMemory(el.dataset.id);
      return;
    case 'asr':
      await runTranscribe(el.dataset.note, el.dataset.rec);
      return;
    case 'rec-delete': {
      const noteId = el.dataset.note;
      const recId = el.dataset.rec;
      const ok = await confirmDialog('确定删除这段录音吗？\n转写文本会一起删除，不可恢复。', '删除');
      if (!ok) return;
      const n = store.getNote(noteId);
      if (!n) return;
      store.updateNote(noteId, { recordings: (n.recordings || []).filter((r) => r.id !== recId) });
      store.deleteAudio(recId).catch(() => {});
      if (state.pending && state.pending.recId === recId) state.pending = null;
      delete state.errors['asr:' + recId];
      render();
      toast('录音已删除');
      return;
    }
    case 'note-copy-ai': {
      const n = store.getNote(el.dataset.id);
      if (!n || !n.aiText) return;
      const ok = await copyText(n.aiText);
      toast(ok ? '润色稿已复制' : '复制失败，请长按文字手动复制');
      return;
    }
    case 'note-copy-memory': {
      const n = store.getNote(el.dataset.id);
      if (!n || !n.memoryText) return;
      const ok = await copyText(n.memoryText);
      toast(ok ? '回忆记录已复制' : '复制失败，请长按文字手动复制');
      return;
    }
    case 'note-export': {
      const n = store.getNote(el.dataset.id);
      if (!n) return;
      const ok = downloadText(`随心记-笔记-${stamp(new Date(n.createdAt))}.md`, noteToMarkdown(n));
      toast(ok ? '已导出 Markdown；若未自动下载，可用「复制 Markdown」' : '导出失败，请重试', 3600);
      return;
    }
    case 'note-copy': {
      const n = store.getNote(el.dataset.id);
      if (!n) return;
      const ok = await copyText(noteToMarkdown(n));
      toast(ok ? 'Markdown 已复制，可粘贴到 Word 或其他应用' : '复制失败，请重试', 3200);
      return;
    }
    case 'note-delete': {
      const ok = await confirmDialog('确定删除这条笔记吗？\n笔记下的录音也会一并删除，不可恢复。', '删除');
      if (!ok) return;
      store.deleteNote(el.dataset.id);
      state.sub = null;
      state.editingNote = false;
      state.editDraft = null;
      try {
        history.back();
      } catch (e) {
        /* 忽略 */
      }
      render();
      toast('笔记已删除');
      return;
    }

    // 会议页
    case 'min-pick-all': {
      const notes = store.getNotes();
      const allSelected = notes.length > 0 && notes.every((n) => state.minuteSel.has(n.id));
      if (allSelected) state.minuteSel = new Set();
      else state.minuteSel = new Set(notes.map((n) => n.id));
      document.querySelectorAll('input[data-pick-note]').forEach((cb) => {
        cb.checked = state.minuteSel.has(cb.dataset.pickNote);
      });
      updateMinutesFormUi();
      return;
    }
    case 'minutes-gen':
      await runGenerateMinutes();
      return;
    case 'min-export-sel': {
      const minutes = sortDesc(store.getMinutes()).filter((m) => state.minuteExportSel.has(m.id));
      if (!minutes.length) {
        toast('请先勾选要导出的纪要');
        return;
      }
      const md = minutes.map(minuteToMarkdown).join('\n');
      const ok = downloadText(`随心记-会议纪要-${stamp()}.md`, md);
      toast(ok ? `已导出 ${minutes.length} 条纪要（Markdown）；若未自动下载，请逐条复制` : '导出失败，请重试', 3600);
      return;
    }
    case 'open-minute':
      openMinute(el.dataset.id);
      return;

    // 纪要详情
    case 'minute-edit':
      startMinuteEdit();
      return;
    case 'minute-edit-save':
      saveMinuteEdit();
      return;
    case 'minute-edit-cancel':
      state.editingMinute = false;
      state.minuteEdit = null;
      render();
      return;
    case 'minute-export': {
      const m = store.getMinute(el.dataset.id);
      if (!m) return;
      const ok = downloadText(`随心记-会议纪要-${stamp(new Date(m.createdAt))}.md`, minuteToMarkdown(m));
      toast(ok ? '已导出 Markdown；若未自动下载，可用「复制 Markdown」' : '导出失败，请重试', 3600);
      return;
    }
    case 'minute-copy': {
      const m = store.getMinute(el.dataset.id);
      if (!m) return;
      const ok = await copyText(minuteToMarkdown(m));
      toast(ok ? '纪要 Markdown 已复制，可粘贴到 Word' : '复制失败，请重试', 3200);
      return;
    }
    case 'minute-delete': {
      const ok = await confirmDialog('确定删除这条纪要吗？不可恢复。\n（生成它的源笔记不受影响）', '删除');
      if (!ok) return;
      store.deleteMinute(el.dataset.id);
      state.sub = null;
      state.editingMinute = false;
      state.minuteEdit = null;
      try {
        history.back();
      } catch (e) {
        /* 忽略 */
      }
      render();
      toast('纪要已删除');
      return;
    }

    // 设置页
    case 'export-backup':
      exportBackup();
      return;
    case 'import-backup': {
      const input = document.getElementById('backup-file');
      if (input) input.click();
      return;
    }
    case 'clear-all':
      await clearAll();
      return;
    default:
      return;
  }
}

$('#view').addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (isRecBusy() && act !== 'rec-stop') {
    toast('录音中，请先点「停止录音」');
    return;
  }
  handleAction(act, el).catch((err) => {
    console.error(err);
    toast('操作失败：' + ((err && err.message) || err), 4000);
  });
});

// ---------------- 事件：输入 ----------------
$('#view').addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'draft') {
    state.draft.content = t.value;
    store.saveDraft(state.draft);
  } else if (t.id === 'note-search') {
    state.noteFilter.q = t.value;
    refreshNoteList();
  } else if (t.id === 'edit-content') {
    if (state.editDraft) state.editDraft.content = t.value;
  } else if (t.id === 'min-time') {
    state.minuteForm.time = t.value;
  } else if (t.id === 'min-att') {
    state.minuteForm.attendees = t.value;
  } else if (state.minuteEdit) {
    const map = {
      'me-time': 'time',
      'me-att': 'attendees',
      'me-topics': 'topics',
      'me-points': 'points',
      'me-todos': 'todos',
      'me-concl': 'conclusions',
    };
    const key = map[t.id];
    if (key) state.minuteEdit[key] = t.value;
  }
});

// ---------------- 事件：change（复选框 / 下拉 / 文件） ----------------
$('#view').addEventListener('change', (e) => {
  const t = e.target;

  if (t.id === 'audio-file') {
    const f = t.files && t.files[0];
    t.value = '';
    if (f) handleAudioUpload(f);
    return;
  }
  if (t.id === 'backup-file') {
    const f = t.files && t.files[0];
    t.value = '';
    if (f) handleBackupImport(f);
    return;
  }
  if (t.matches && t.matches('input[data-pick-note]')) {
    const id = t.dataset.pickNote;
    if (t.checked) state.minuteSel.add(id);
    else state.minuteSel.delete(id);
    updateMinutesFormUi();
    return;
  }
  if (t.matches && t.matches('input[data-pick-min]')) {
    const id = t.dataset.pickMin;
    if (t.checked) state.minuteExportSel.add(id);
    else state.minuteExportSel.delete(id);
    updateMinExportUi();
    return;
  }

  const setting = t.closest ? t.closest('[data-setting]') : null;
  if (setting) {
    const path = setting.dataset.setting;
    if (path.endsWith('.preset')) {
      applyPreset(path.split('.')[0] + '.' + setting.value);
      return;
    }
    const parts = path.split('.');
    const sec = parts[0];
    const key = parts[1];
    const s = store.getSettings();
    if (!s[sec]) return;
    s[sec][key] = setting.type === 'checkbox' ? setting.checked : setting.value.trim();
    store.saveSettings(s);
    if (key === 'reuseText') {
      render();
    }
    toast('已保存');
  }
});

// ---------------- 全局事件 ----------------
$('#btn-back').addEventListener('click', () => {
  if (isRecBusy()) {
    toast('录音中，请先停止录音');
    return;
  }
  if (state.sub) {
    try {
      history.back();
    } catch (e) {
      state.sub = null;
      render();
    }
  }
});

$('#tabbar').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  if (isRecBusy()) {
    toast('录音中，请先停止录音');
    return;
  }
  const tab = btn.dataset.tab;
  if (tab === state.tab && !state.sub) return;
  state.tab = tab;
  state.sub = null;
  state.editingNote = false;
  state.editDraft = null;
  state.editingMinute = false;
  state.minuteEdit = null;
  state.errors = {};
  render();
  window.scrollTo(0, 0);
});

window.addEventListener('popstate', () => {
  if (isRecBusy()) {
    toast('录音中，请先停止录音');
    pushHistory();
    return;
  }
  if (state.sub) {
    state.sub = null;
    state.editingNote = false;
    state.editDraft = null;
    state.editingMinute = false;
    state.minuteEdit = null;
    state.errors = {};
    render();
  }
});

// ---------------- 启动 ----------------
function init() {
  state.minuteForm = { time: localDatetimeValue(new Date()), attendees: '' };
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Service Worker 注册失败（需 HTTPS 或 localhost）', err);
    });
  }
  render();
}

init();
