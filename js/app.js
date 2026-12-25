// 个人随心记 · 主交互逻辑（原生 JS，无构建、无第三方库）
import * as store from './store.js';
import * as api from './api.js';
import { Recorder, extForMime } from './recorder.js';
import { makeZip, readZip } from './zip.js';
import {
  Reminders,
  fmtRemind,
  parseLocalDatetime,
  startAlarmLoop,
  stopAlarmLoop,
  unlockAudio,
  systemNotify,
  buildReminderIcs,
  buildRemindersIcs,
  buildTodoIcs,
} from './remind.js';

const { formatTime } = api;

const $ = (sel, root = document) => root.querySelector(sel);

// 应用版本（与 version.json、sw.js 的 VERSION 对应；发版时一起加 1）
const APP_VERSION = '13';

// 所有录音入口统一的 iOS 限制提示（长录音建议用系统语音备忘录）
const REC_IOS_TIP =
  'iOS 锁屏、切后台或来电会中断网页录音；长时间录音建议先用系统「语音备忘录」录好，再回来点「导入音频文件转文字」。';

// 删除后的撤销窗口（刷新后短时间内仍可撤销）
const UNDO_MS = 15000;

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
const reminders = new Reminders();

const state = {
  tab: 'record',
  sub: null, // { type: 'note'|'minute'|'privacy', id }
  draft: store.getDraft(),
  noteFilter: { q: '', tag: '全部', scope: 'all', starredOnly: false },
  // 录音 / 语音输入
  recActive: false,
  recStarting: false,
  recSaving: false,
  recTarget: null, // { type:'voice' } | { type:'note', noteId }
  noteRecOpen: false, // 笔记详情里「录音与转写」可选区是否展开
  recTimer: null,
  pending: null, // 刚上传的音频卡片 { noteId, recId }
  missingAudio: {}, // noteId -> 丢失的录音 id 列表
  // 定时提醒
  alerts: [], // 正在等用户处理的到期提醒（noteId 列表，最多显示第一条）
  // 异步任务
  busy: null, // 'polish:<noteId>' | 'asr:<recId>' | 'minutes'
  errors: {},
  // 笔记编辑
  editingNote: false,
  editDraft: null,
  // AI 润色：当前风格（default/short/formal/oral）与正在手动编辑的润色稿
  polishStyle: 'default',
  aiEdit: null, // { noteId, text }
  // 自定义标签输入
  newTagOpen: false,
  // 待办批量勾选（存候选下标）
  todoSel: new Set(),
  // Markdown 预览：{ type:'note'|'minute', id } | null
  mdPreview: null,
  // 会议
  minuteForm: { time: '', attendees: '', topics: '' },
  minuteSel: new Set(),
  minuteExportSel: new Set(),
  editingMinute: false,
  minuteEdit: null,
  // 导出预览兜底
  preview: null,
  // 首次引导步骤
  onboardStep: 0,
  onboardKey: '',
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

/** 文件名里显式带日期：YYYY-MM-DD */
function dateTag(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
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

/** 提醒时展示的内容：优先用润色稿（通顺），没有再用原始草稿 */
function remindLabel(note, max = 42) {
  const text = String(note.aiText || '').trim() || String(note.content || '').trim();
  return firstLine(text, max) || '（无文字笔记）';
}

/** 笔记详情里提醒时间输入框的默认值：已设提醒用原时间，否则默认 1 小时后 */
function remindInputValue(note) {
  if (note.remindAt) {
    const d = new Date(note.remindAt);
    if (!isNaN(d.getTime())) return localDatetimeValue(d);
  }
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setSeconds(0, 0);
  return localDatetimeValue(d);
}

/** 是否到了提醒时间 */
function isRemindDue(note) {
  if (!note || !note.remindAt) return false;
  const t = new Date(note.remindAt).getTime();
  return !isNaN(t) && t <= Date.now();
}

function sortDesc(list, field = 'createdAt') {
  return list.slice().sort((a, b) => new Date(b[field] || 0) - new Date(a[field] || 0));
}

function splitLines(v) {
  return String(v || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把命中的关键词包成 <mark>（先转义再高亮，避免 XSS） */
function highlightText(text, terms) {
  const s = String(text === null || text === undefined ? '' : text);
  const list = (terms || []).filter(Boolean);
  if (!list.length) return esc(s);
  let re;
  try {
    re = new RegExp('(' + list.map(escapeRegExp).join('|') + ')', 'gi');
  } catch (e) {
    return esc(s);
  }
  return s
    .split(re)
    .map((part, i) => (i % 2 === 1 ? `<mark>${esc(part)}</mark>` : esc(part)))
    .join('');
}

/** 找到搜索命中的字段并截一段上下文（用于列表里展示命中位置） */
function matchSnippet(n, terms, max = 56) {
  if (!terms || !terms.length) return null;
  const lowerTerms = terms.map((t) => t.toLowerCase());
  const fields = [
    ['原文', n.content || ''],
    ['润色稿', n.aiText || ''],
    ['回忆记录', n.memoryText || ''],
    ...(n.recordings || []).map((r, i) => [`转写 ${i + 1}`, (r && r.transcript) || '']),
  ];
  for (const [label, raw] of fields) {
    const s = String(raw || '');
    if (!s) continue;
    const low = s.toLowerCase();
    let idx = -1;
    for (const t of lowerTerms) {
      const p = low.indexOf(t);
      if (p !== -1 && (idx === -1 || p < idx)) idx = p;
    }
    if (idx === -1) continue;
    const start = Math.max(0, idx - 16);
    const end = Math.min(s.length, idx + max);
    const text = (start > 0 ? '…' : '') + s.slice(start, end) + (end < s.length ? '…' : '');
    return { label, text };
  }
  return null;
}

/** 极简 Markdown 渲染（仅用于笔记/纪要预览，全部先转义，安全） */
function renderMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const inline = (s) =>
    esc(s)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  let html = '';
  let list = '';
  const closeList = () => {
    if (list) {
      html += `</${list}>`;
      list = '';
    }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const h = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      closeList();
      const lv = h[1].length;
      html += `<h${lv + 1}>${inline(h[2])}</h${lv + 1}>`;
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeList();
      html += '<hr>';
      continue;
    }
    const ul = trimmed.match(/^[-*]\s+(.*)$/);
    if (ul) {
      if (list !== 'ul') {
        closeList();
        html += '<ul>';
        list = 'ul';
      }
      html += `<li>${inline(ul[1].replace(/^\[[ xX]\]\s*/, ''))}</li>`;
      continue;
    }
    const ol = trimmed.match(/^\d+[.、]\s+(.*)$/);
    if (ol) {
      if (list !== 'ol') {
        closeList();
        html += '<ol>';
        list = 'ol';
      }
      html += `<li>${inline(ol[1])}</li>`;
      continue;
    }
    closeList();
    html += `<p>${inline(trimmed)}</p>`;
  }
  closeList();
  return html || '<p class="muted">（无内容）</p>';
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

// ---------------- 可撤销删除（底部条：删除后 15 秒内可点「撤销」，刷新后短时间内仍有效） ----------------
let undoEntry = null; // { timer, onUndo, onCommit }

/** 收起撤销条；commit=true 时执行删除收尾（如清理录音文件）；同时清掉持久化的撤销记录 */
function hideUndoBar(commit) {
  const bar = $('#undo-bar');
  if (bar) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
  }
  const cur = undoEntry;
  undoEntry = null;
  store.clearUndo();
  if (cur) {
    clearTimeout(cur.timer);
    if (commit && cur.onCommit) {
      try {
        cur.onCommit();
      } catch (e) {
        /* 忽略：清理失败不影响主流程 */
      }
    }
  }
}

/**
 * 显示一条带「撤销」按钮的底部提示条
 * @param {string} text 提示文案
 * @param {Function} onUndo 点「撤销」时执行
 * @param {Function} [onCommit] 撤销窗口结束后执行（用于真正删除录音等）
 * @param {number} [ms] 撤销窗口，默认 15 秒
 */
function showUndoBar(text, onUndo, onCommit, ms = UNDO_MS) {
  const bar = $('#undo-bar');
  if (!bar) return;
  if (undoEntry) hideUndoBar(true); // 上一条的撤销窗口立即结束
  const t = $('#toast');
  if (t) t.classList.add('hidden');
  bar.innerHTML = `<span class="undo-text">${esc(text)}</span><button class="undo-btn" type="button">撤销</button>`;
  bar.classList.remove('hidden');
  const cur = { onUndo, onCommit: onCommit || null, timer: null };
  cur.timer = setTimeout(() => {
    if (undoEntry === cur) hideUndoBar(true);
  }, Math.max(500, ms));
  undoEntry = cur;
  const btn = bar.querySelector('.undo-btn');
  if (btn) {
    btn.addEventListener(
      'click',
      () => {
        if (undoEntry !== cur) return;
        hideUndoBar(false);
        try {
          cur.onUndo();
        } catch (e) {
          toast('撤销失败：' + (e.message || e), 3600);
        }
      },
      { once: true }
    );
  }
}

/** 把一条删除操作写入 localStorage，刷新/重新打开后短时间内仍能撤销 */
function persistUndo(kind, item, index, label) {
  const expiresAt = Date.now() + UNDO_MS;
  store.saveUndo({ kind, item, index, label, expiresAt });
  return expiresAt;
}

/** 启动时恢复尚未过期的撤销记录；已过期的执行删除收尾并清理 */
function restorePersistedUndo() {
  const u = store.getUndo();
  if (!u || !u.kind || !u.item) return;
  if (!u.expiresAt || u.expiresAt <= Date.now()) {
    if (u.kind === 'note') store.purgeNoteAudio(u.item);
    store.clearUndo();
    return;
  }
  const remain = u.expiresAt - Date.now();
  if (u.kind === 'note') {
    showUndoBar(
      '笔记已删除 · 刷新后短时间内可撤销（关闭页面后失效）',
      () => {
        store.restoreNote(u.item, u.index);
        render();
        toast('已恢复这条笔记', 2400);
      },
      () => store.purgeNoteAudio(u.item),
      remain
    );
  } else if (u.kind === 'minute') {
    showUndoBar(
      '纪要已删除 · 刷新后短时间内可撤销（关闭页面后失效）',
      () => {
        store.restoreMinute(u.item, u.index);
        render();
        toast('已恢复这条纪要', 2400);
      },
      null,
      remain
    );
  }
}

/** 通用弹窗：返回 'ok' | 'alt' | false */
function openModal(message, okText = '确定', opts = {}) {
  return new Promise((resolve) => {
    const mask = $('#modal');
    const msg = $('#modal-msg');
    const ok = $('#modal-ok');
    const cancel = $('#modal-cancel');
    const alt = $('#modal-alt');
    msg.textContent = message;
    ok.textContent = okText;
    cancel.textContent = opts.cancelText || '取消';
    if (opts.altText) {
      alt.textContent = opts.altText;
      alt.classList.remove('hidden');
    } else {
      alt.textContent = '';
      alt.classList.add('hidden');
    }
    mask.classList.remove('hidden');
    const done = (val) => {
      mask.classList.add('hidden');
      ok.onclick = null;
      cancel.onclick = null;
      alt.onclick = null;
      mask.onclick = null;
      resolve(val);
    };
    ok.onclick = () => done('ok');
    cancel.onclick = () => done(false);
    alt.onclick = () => done('alt');
    mask.onclick = (e) => {
      if (e.target === mask) done(false);
    };
  });
}

function confirmDialog(message, okText = '确定') {
  return openModal(message, okText).then((v) => v === 'ok');
}

/** 导入备份时的三选一弹窗：覆盖导入 / 追加导入 / 取消 */
async function chooseImportMode(message) {
  const v = await openModal(message, '覆盖导入', { altText: '追加导入' });
  if (v === 'ok') return 'overwrite';
  if (v === 'alt') return 'append';
  return null;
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

function downloadBlob(filename, blob) {
  try {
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

function downloadText(filename, text, mime = 'text/markdown;charset=utf-8') {
  try {
    return downloadBlob(filename, new Blob([text], { type: mime }));
  } catch (e) {
    return false;
  }
}

/** 是否能用系统分享面板发出这个文件（iPhone 上可直接「存储到文件」/ iCloud / 微信收藏） */
function canShareFile(file) {
  try {
    return (
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [file] })
    );
  } catch (e) {
    return false;
  }
}

/**
 * 导出文件：优先调系统分享面板；不支持、分享失败或用户取消时分别给出明确结果
 * share-failed 表示分享面板唤起失败（已尽力回退下载），文本导出可再打开预览兜底
 * @returns {Promise<'shared'|'downloaded'|'cancelled'|'share-failed'|'failed'>}
 */
async function saveFile(filename, blob, title = '') {
  let file = null;
  try {
    file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
  } catch (e) {
    file = null;
  }
  let shareFailed = false;
  if (file && canShareFile(file)) {
    try {
      await navigator.share({ files: [file], title });
      return 'shared';
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancelled';
      /* 其它错误（不支持、非用户手势等）：回退下载，同时标记分享唤起失败 */
      shareFailed = true;
    }
  }
  const downloaded = downloadBlob(filename, blob);
  if (shareFailed) return downloaded ? 'share-failed' : 'failed';
  return downloaded ? 'downloaded' : 'failed';
}

async function saveTextFile(filename, text, mime = 'text/markdown;charset=utf-8') {
  try {
    return await saveFile(filename, new Blob([text], { type: mime }), filename);
  } catch (e) {
    return 'failed';
  }
}

function saveResultTip(result, what) {
  if (result === 'shared') return what + ' 已打开分享面板：可存到「文件」、发到微信收藏或 AirDrop';
  if (result === 'downloaded') return what + ' 已下载；若未自动保存，可到「文件 → 下载」查看';
  if (result === 'share-failed') return '分享面板未能打开，已回退下载；也可在预览里手动复制';
  if (result === 'cancelled') return '已取消导出';
  return '导出失败，请重试';
}

/** 分享面板唤起失败 / 下载也失败时的兜底：显示 Markdown 等文本预览，可手动复制或下载 */
function showTextPreview(title, filename, text) {
  state.preview = { filename, text };
  const mask = $('#preview-mask');
  const t = $('#preview-title');
  const ta = $('#preview-text');
  if (!mask || !ta) return;
  if (t) t.textContent = title || '导出内容预览';
  ta.value = String(text || '');
  mask.classList.remove('hidden');
}

function hideTextPreview() {
  state.preview = null;
  const mask = $('#preview-mask');
  if (mask) mask.classList.add('hidden');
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
function recPanelHtml(kind = 'note') {
  if (kind === 'voice') {
    return `<div class="rec-panel" id="rec-panel">
    <div class="row between">
      <div class="rec-timer" id="rec-timer">${esc(fmtDur(recorder.elapsed()))}</div>
      <span class="muted"><span class="rec-dot"></span>正在听你说话</span>
    </div>
    <p class="warn mt12">说完点下方「说完了，转文字」，会自动转成文字、保存并润色。请保持本页在前台；${esc(REC_IOS_TIP)}</p>
    <div class="row mt12">
      <button class="btn primary grow" type="button" data-act="rec-stop">说完了，转文字</button>
      <button class="btn" type="button" data-act="voice-cancel">取消</button>
    </div>
  </div>`;
  }
  return `<div class="rec-panel" id="rec-panel">
    <div class="row between">
      <div class="rec-timer" id="rec-timer">${esc(fmtDur(recorder.elapsed()))}</div>
      <span class="muted"><span class="rec-dot"></span>录音中</span>
    </div>
    <p class="warn mt12">录音中请保持本页面在前台、屏幕常亮。${esc(REC_IOS_TIP)}</p>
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

// 记录页「语音输入」：先检查转写配置，再录音；说完后转文字、追加进草稿，并自动保存 + 润色
async function startVoice() {
  if (isRecBusy()) return;
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  if (!(await confirmAiCall())) {
    toast('已取消调用 AI');
    return;
  }
  delete state.errors.voice;
  try {
    api.assertAsrReady();
  } catch (e) {
    state.errors.voice = e.message || String(e);
    render();
    toast(state.errors.voice, 3600);
    return;
  }
  state.recStarting = true;
  render();
  try {
    await recorder.start();
    state.recActive = true;
    state.recTarget = { type: 'voice' };
  } catch (e) {
    state.errors.voice = e.message || String(e);
  } finally {
    state.recStarting = false;
  }
  render();
}

async function cancelVoice() {
  if (!state.recActive || !state.recTarget || state.recTarget.type !== 'voice') return;
  state.recActive = false;
  state.recTarget = null;
  syncRecTimer();
  render();
  try {
    await recorder.stop();
  } catch (e) {
    /* 忽略：只是取消 */
  }
  toast('已取消语音输入');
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
  const isVoice = !!(target && target.type === 'voice');
  const errKey = isVoice ? 'voice' : 'rec';
  state.recActive = false;
  state.recTarget = null;
  if (!isVoice) state.recSaving = true;
  delete state.errors[errKey];
  syncRecTimer();
  render();

  let result = autoResult || null;
  if (!result) {
    try {
      result = await recorder.stop();
    } catch (e) {
      state.recSaving = false;
      state.errors[errKey] = '停止录音失败：' + (e.message || e);
      render();
      return;
    }
  }
  if (!result || !result.size) {
    state.recSaving = false;
    state.errors[errKey] = '没有录到声音（音频为空）' + (result && result.aborted ? '，录音可能被系统打断' : '') + '。请检查麦克风权限后重试。';
    render();
    return;
  }

  // 语音输入：不保存音频文件，转成文字追加到草稿，再自动保存并润色（原文保留为转写文字）
  if (isVoice) {
    state.busy = 'voice';
    render();
    let text = '';
    try {
      const ext = extForMime(result.mime);
      text = await api.transcribeAudio(result.blob, 'voice.' + ext);
    } catch (e) {
      state.busy = null;
      state.errors.voice = '转文字失败：' + (e.message || e) + '（也可以直接打字，或检查「设置」里的语音转写配置）';
      render();
      return;
    }
    state.busy = null;
    const prev = String(state.draft.content || '').replace(/\s+$/, '');
    const said = String(text || '').trim();
    state.draft.content = prev ? prev + '\n' + said : said;
    store.saveDraft(state.draft);
    if (result.aborted) toast('录音被系统打断，已把中断前的话转成文字', 3400);
    else toast('已转成文字，正在润色…', 2600);
    await saveAndPolish();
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
      throw new Error('未知的录音目标');
    }
  } catch (e) {
    state.recSaving = false;
    state.errors.rec = '保存录音失败：' + (e.message || e);
    render();
  }
}

// ---------------- AI 调用前确认（设置里开启后生效） ----------------
/** 开启「调用 AI 前确认」时，每次真正请求模型前先弹窗确认；默认关闭直接放行 */
async function confirmAiCall() {
  const s = store.getSettings();
  if (!s.privacy || !s.privacy.confirmKey) return true;
  const key = String(s.text.apiKey || s.asr.apiKey || '').trim();
  if (!key) return true; // 没填 Key 时让后续逻辑给出“请先填写”的提示
  const tail = key.length >= 4 ? '（尾号 ' + key.slice(-4) + '）' : '';
  return confirmDialog(
    `即将使用本机已保存的 API Key${tail} 调用 AI 接口。\n\n对应文字或音频会发送到你配置的模型服务，确定继续吗？`,
    '继续调用'
  );
}

// ---------------- AI 补齐润色 ----------------
async function runPolish(noteId, opts = {}) {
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
  if (!opts.skipConfirm && !(await confirmAiCall())) {
    toast('已取消调用 AI');
    return;
  }
  const style = opts.style || state.polishStyle || 'default';
  delete state.errors.polish;
  state.busy = 'polish:' + noteId;
  render();
  let ok = false;
  try {
    const out = await api.polishDraft(note.content, style);
    const patch = { aiText: out };
    // 再次润色时保留上一版润色稿，可用「用回上一版」切回
    if (String(note.aiText || '').trim()) patch.aiPrevText = note.aiText;
    store.updateNote(noteId, patch);
    if (state.aiEdit && state.aiEdit.noteId === noteId) state.aiEdit = null;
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
  if (!(await confirmAiCall())) {
    toast('已取消调用 AI');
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

// ---------------- AI 待办提取 ----------------
/** 候选待办里识别出的时间：无效、已过去或太离谱时返回 null（纯函数） */
function todoDueDate(c, now = Date.now()) {
  const s = String((c && c.due) || '').trim();
  if (!s) return null;
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  if (d.getTime() <= now + 60000) return null;
  return d;
}

/** 候选待办没识别出时间时的默认提醒时间：1 小时后（整分） */
function todoFallbackDate(now = Date.now()) {
  const d = new Date(now + 60 * 60000);
  d.setSeconds(0, 0);
  return d;
}

async function runExtractTodos(noteId) {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  const note = store.getNote(noteId);
  if (!note) return;
  const src = String(note.aiText || '').trim() || String(note.content || '').trim();
  if (!src) {
    state.errors.todos = '这条笔记没有文字内容，无法提取待办';
    render();
    return;
  }
  if (!(await confirmAiCall())) {
    toast('已取消调用 AI');
    return;
  }
  delete state.errors.todos;
  state.busy = 'todos:' + noteId;
  render();
  try {
    const list = await api.extractTodos(src);
    const fresh = store.getNote(noteId);
    if (!fresh) throw new Error('笔记已被删除');
    store.updateNote(noteId, { todoCandidates: list });
    state.todoSel = new Set();
    state.busy = null;
    render();
    toast(list.length ? `识别到 ${list.length} 条待办，点「设为提醒」逐条确认` : '这段内容里没有识别到明确的待办', 3200);
  } catch (e) {
    state.busy = null;
    state.errors.todos = e.message || String(e);
    render();
  }
}

// ---------------- 语音转写 ----------------
async function runTranscribe(noteId, recId, skipConfirm) {
  if (state.busy) {
    toast('正在处理中，请稍候');
    return;
  }
  const note = store.getNote(noteId);
  if (!note) return;
  const rec = (note.recordings || []).find((r) => r.id === recId);
  if (!rec) return;
  if (!skipConfirm && !(await confirmAiCall())) {
    toast('已取消调用 AI');
    return;
  }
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
  if (!(await confirmAiCall())) {
    toast('已取消调用 AI');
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
    await runTranscribe(note.id, audioId, true);
  } catch (e) {
    toast('上传音频失败：' + (e.message || e), 4000);
  }
}

// ---------------- 笔记列表 ----------------
const SEARCH_SCOPES = [
  { id: 'all', label: '全部范围' },
  { id: 'content', label: '只看原文' },
  { id: 'ai', label: '只看润色稿' },
  { id: 'transcript', label: '只看录音转写' },
  { id: 'memory', label: '只看回忆记录' },
];

/** 按搜索范围拼出待匹配文本 */
function noteHay(n, scope) {
  if (scope === 'content') return String(n.content || '');
  if (scope === 'ai') return String(n.aiText || '');
  if (scope === 'memory') return String(n.memoryText || '');
  if (scope === 'transcript') return (n.recordings || []).map((r) => (r && r.transcript) || '').join('\n');
  return [n.content || '', n.aiText || '', n.memoryText || '', ...(n.recordings || []).map((r) => (r && r.transcript) || '')].join('\n');
}

function filteredNotes() {
  // 支持空格分隔的多关键词：每个词都要命中（按所选搜索范围）
  const terms = state.noteFilter.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const tag = state.noteFilter.tag;
  const scope = state.noteFilter.scope || 'all';
  const starredOnly = !!state.noteFilter.starredOnly;
  return sortDesc(store.getNotes())
    .filter((n) => tag === '全部' || n.tag === tag)
    .filter((n) => !starredOnly || !!n.starred)
    .filter((n) => {
      if (!terms.length) return true;
      const hay = noteHay(n, scope).toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
}

function notesListHtml() {
  const list = filteredNotes();
  const terms = state.noteFilter.q.trim().split(/\s+/).filter(Boolean);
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
      const previewHtml = terms.length ? highlightText(preview, terms) : esc(preview);
      const badges = [];
      if (n.starred) badges.push('<span class="badge star">★ 星标</span>');
      if (n.remindAt && !n.remindDone) {
        const due = isRemindDue(n);
        badges.push(`<span class="badge remind${due ? ' due' : ''}">提醒 ${esc(fmtRemind(n.remindAt))}</span>`);
      }
      if (n.aiText) badges.push('<span class="badge ai">已润色</span>');
      if (recs.length) badges.push(`<span class="badge rec">带录音 ${recs.length}</span>`);
      if (hasTranscript) badges.push('<span class="badge">转写</span>');
      // 搜索命中不在原文里时，额外展示命中片段（如润色稿/转写里的上下文）
      const snip = terms.length ? matchSnippet(n, terms) : null;
      const snipHtml =
        snip && (snip.label !== '原文' || !hasText)
          ? `<div class="note-match"><span class="note-match-label">${esc(snip.label)}</span>${highlightText(snip.text, terms)}</div>`
          : '';
      // 列表里直接给最快的动作：没润色的点一下「AI 润色」，已润色的点一下「复制润色稿」
      const quick = hasText
        ? n.aiText
          ? `<button class="btn small" type="button" data-act="quick-copy-ai" data-id="${escAttr(n.id)}">复制润色稿</button>`
          : `<button class="btn small" type="button" data-act="quick-polish" data-id="${escAttr(n.id)}">AI 润色</button>`
        : '';
      return `<div class="note-item" data-act="open-note" data-id="${escAttr(n.id)}">
        <div class="note-top"><span class="pill">${esc(n.tag || '笔记')}</span><span class="note-time">${esc(fmtClock(n.createdAt))}</span></div>
        <div class="note-preview${hasText ? '' : ' placeholder'}">${previewHtml}</div>
        ${snipHtml}
        ${badges.length || quick ? `<div class="note-foot"><div class="note-meta">${badges.join('')}</div>${quick}</div>` : ''}
      </div>`;
    })
    .join('');
}

// ---------------- 备份到期提醒 ----------------
const BACKUP_INTERVAL_DAYS = 7;

/** 列表页顶部备份提示文案；不需要提示时返回 ''（纯函数，便于核对） */
function backupHintText(lastBackupAt, noteCount, now = Date.now()) {
  if (!noteCount) return '';
  if (!lastBackupAt) return '还没有导出过备份：清除 Safari 数据或删掉主屏图标会丢失全部笔记';
  const t = new Date(lastBackupAt).getTime();
  if (!isFinite(t) || t > now) return '';
  const days = Math.floor((now - t) / 86400000);
  if (days < BACKUP_INTERVAL_DAYS) return '';
  return `距上次备份 ${days} 天：建议现在导出备份（文字或含录音完整备份）`;
}

/** 设置页「上次导出备份」说明文字（纯函数） */
function backupStatusText(lastBackupAt, now = Date.now()) {
  const t = lastBackupAt ? new Date(lastBackupAt).getTime() : NaN;
  if (!isFinite(t)) return '上次导出备份：还没有导出过';
  const days = Math.max(0, Math.floor((now - t) / 86400000));
  return `上次导出备份：${formatTime(t)}（${days === 0 ? '今天' : days + ' 天前'}）`;
}

function backupHintHtml() {
  const hint = backupHintText(store.getBackupMeta().lastBackupAt, store.getNotes().length);
  if (!hint) return '';
  return `<div class="backup-hint" id="backup-hint" role="status">
      <span class="backup-hint-text">${esc(hint)}</span>
      <button class="btn small" type="button" data-act="export-backup">导出备份</button>
    </div>`;
}

function renderNotes() {
  const q = state.noteFilter.q;
  const tag = state.noteFilter.tag;
  const scope = state.noteFilter.scope || 'all';
  const tags = ['全部', ...store.getTags()];
  if (tag !== '全部' && !tags.includes(tag)) tags.push(tag);
  const chips = tags
    .map((t) => `<button type="button" class="chip${tag === t ? ' active' : ''}" data-act="filter-tag" data-tag="${escAttr(t)}">${esc(t)}</button>`)
    .join('');
  const starChip = `<button type="button" class="chip${state.noteFilter.starredOnly ? ' active' : ''}" data-act="filter-star">★ 星标</button>`;
  const scopeOpts = SEARCH_SCOPES.map(
    (s) => `<option value="${s.id}"${scope === s.id ? ' selected' : ''}>${esc(s.label)}</option>`
  ).join('');
  return `${backupHintHtml()}
    <div class="search-row">
      <input id="note-search" type="search" placeholder="搜索笔记内容、转写、AI 稿（空格分隔多个词）" value="${escAttr(q)}" autocomplete="off" enterkeyhint="search">
      <select id="note-scope" aria-label="搜索范围">${scopeOpts}</select>
    </div>
    <div class="chips mt12" role="group" aria-label="按标签筛选">${chips}${starChip}</div>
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
    const tagChips = store
      .getTags()
      .map(
        (t) => `<button type="button" class="chip${state.editDraft.tag === t ? ' active' : ''}" data-act="edit-tag" data-tag="${escAttr(t)}">${esc(t)}</button>`
      )
      .join('');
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
  const missingIds = state.missingAudio[id] || [];
  if (missingIds.length) {
    html += `<div class="warn mt8" id="missing-audio-warn">检测到 ${missingIds.length} 段录音的音频文件在本机已丢失（可能被清理，或未随备份恢复）。转写文字仍保留；可重新录音，或导入含录音的完整备份恢复音频。</div>`;
  }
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
      <button class="btn small" type="button" data-act="note-star" data-id="${escAttr(note.id)}">${note.starred ? '★ 取消星标' : '☆ 星标'}</button>
    </div>
  </div>`;

  // 2. AI 润色稿（紧挨原文，一键复制；可手动微调、换风格再润色、保留上一版）
  const polishing = state.busy === 'polish:' + note.id;
  const perr = state.errors.polish;
  const hasText = !!String(note.content || '').trim();
  const editingAi = !!(state.aiEdit && state.aiEdit.noteId === note.id && note.aiText);
  const styleChips = api.POLISH_STYLE_LIST.map(
    (s) =>
      `<button type="button" class="chip${state.polishStyle === s.id ? ' active' : ''}" data-act="polish-style" data-style="${s.id}">${esc(s.label)}</button>`
  ).join('');
  html += `<div class="block">
    <div class="block-title"><span>AI 润色稿</span>${note.aiText ? '<span class="badge ai">不改原意 · 已保存</span>' : ''}</div>`;
  if (polishing) {
    html += `<div class="block-body"><p class="muted" style="margin:0">AI 正在润色，请稍候…</p></div>`;
  } else if (editingAi) {
    html += `<textarea id="ai-edit" rows="6" aria-label="编辑润色稿">${esc(state.aiEdit.text)}</textarea>
      <div class="row mt12">
        <button class="btn primary" type="button" data-act="ai-edit-save">保存润色稿</button>
        <button class="btn" type="button" data-act="ai-edit-cancel">取消</button>
      </div>`;
  } else if (note.aiText) {
    html += `<div class="block-body ai"><p class="note-text">${esc(note.aiText)}</p></div>
      <div class="row mt8">
        <button class="btn small primary" type="button" data-act="note-copy-ai" data-id="${escAttr(note.id)}">一键复制润色稿</button>
        <span class="muted">原文与润色稿都已保存</span>
      </div>`;
  } else {
    html += `<div class="block-body"><p class="muted" style="margin:0">还没有润色稿。点下方按钮，AI 会补全语句、理顺逻辑、修正语病，不改原意。</p></div>`;
  }
  if (perr) html += `<div class="error">${esc(perr)}</div>`;
  if (hasText && !editingAi) {
    html += `<div class="style-row mt12"><span class="muted">润色风格</span><div class="chips" role="group" aria-label="润色风格">${styleChips}</div></div>`;
  }
  if (!editingAi) {
    html += `<div class="row mt12">
      ${
        note.aiText
          ? `<button class="btn primary" type="button" data-act="note-copy-ai" data-id="${escAttr(note.id)}">复制润色稿</button>
      <button class="btn" type="button" data-act="ai-edit-start" data-id="${escAttr(note.id)}"${polishing ? ' disabled' : ''}>编辑润色稿</button>
      <button class="btn" type="button" data-act="polish" data-id="${escAttr(note.id)}"${polishing ? ' disabled' : ''}>${polishing ? '生成中…' : '再润色一版'}</button>`
          : `<button class="btn primary" type="button" data-act="polish" data-id="${escAttr(note.id)}"${polishing || !hasText ? ' disabled' : ''}>${polishing ? '生成中…' : 'AI 补齐润色'}</button>`
      }
    </div>`;
    if (note.aiPrevText) {
      html += `<div class="row mt8">
        <button class="btn small" type="button" data-act="ai-restore-prev" data-id="${escAttr(note.id)}"${polishing ? ' disabled' : ''}>用回上一版</button>
        <span class="muted">上一版润色稿已保留，可随时切回</span>
      </div>`;
    }
  }
  html += `<p class="hint">原文永久保留、润色稿单独保存；润色稿可点「编辑润色稿」手动微调，不会动原始草稿。再润色一版会把当前这版留作「上一版」，可随时用回。${hasText ? '' : '（原始草稿为空时无法润色）'}</p>
  </div>`;

  // 2b. 待办提取（从润色稿/原文抽待办，确认后直接设为提醒）
  const todosBusy = state.busy === 'todos:' + note.id;
  const terr = state.errors.todos;
  const todoSrc = String(note.aiText || '').trim() || String(note.content || '').trim();
  const cands = Array.isArray(note.todoCandidates) ? note.todoCandidates : [];
  const selCount = cands.filter((_, i) => state.todoSel.has(i)).length;
  const allTodoSelected = cands.length > 0 && selCount === cands.length;
  html += `<div class="block" id="todo-block">
    <div class="block-title"><span>待办提取</span>${cands.length ? `<button class="btn link" type="button" data-act="todo-select-all" data-id="${escAttr(note.id)}">${allTodoSelected ? '取消全选' : '全选'}</button>` : ''}${cands.length ? `<span class="badge">待确认 ${cands.length}</span>` : ''}</div>`;
  if (todosBusy) {
    html += `<div class="block-body"><p class="muted" style="margin:0">AI 正在从内容里找待办…</p></div>`;
  } else if (cands.length) {
    html += `<div class="block-body">${cands
      .map((c, i) => {
        const d = todoDueDate(c);
        const when = d ? '建议提醒：' + fmtRemind(d.toISOString()) : '未识别到具体时间（设为 1 小时后）';
        return `<div class="todo-cand">
          <label class="todo-cand-head">
            <input type="checkbox" data-pick-todo="${i}"${state.todoSel.has(i) ? ' checked' : ''} aria-label="选择这条待办">
            <span class="todo-cand-text">${esc(c.text || '')}</span>
          </label>
          <div class="todo-cand-when">${esc(when)}</div>
          <div class="row mt8">
            <button class="btn small primary" type="button" data-act="todo-remind" data-id="${escAttr(note.id)}" data-idx="${i}">设为提醒</button>
            <button class="btn small" type="button" data-act="todo-dismiss" data-id="${escAttr(note.id)}" data-idx="${i}">忽略</button>
          </div>
        </div>`;
      })
      .join('')}
      <div class="row mt8 todo-batch-row">
        <button class="btn small primary" type="button" data-act="todo-batch-remind" data-id="${escAttr(note.id)}"${selCount ? '' : ' disabled'}>批量设为提醒（<span id="todo-batch-count">${selCount}</span>）</button>
        <button class="btn small" type="button" data-act="todo-batch-ics" data-id="${escAttr(note.id)}"${selCount ? '' : ' disabled'}>批量导出日历（.ics）</button>
      </div>
      <p class="hint">勾选后可批量处理：每条待办会各自生成一条提醒（标签「待办」），或合并导出为一个日历文件（.ics）。</p>
    </div>`;
  } else {
    html += `<div class="block-body"><p class="muted" style="margin:0">把内容里「要去做的事」抽出来：识别到明确时间就连时间一起设为提醒，没识别到时间就默认 1 小时后，设好还能改。</p></div>`;
  }
  if (terr) html += `<div class="error">${esc(terr)}</div>`;
  html += `<div class="row mt12">
      <button class="btn${cands.length ? '' : ' primary'}" type="button" data-act="todos" data-id="${escAttr(note.id)}"${todosBusy || !todoSrc ? ' disabled' : ''}>${todosBusy ? '识别中…' : cands.length ? '重新提取待办' : '从内容中提取待办'}</button>
    </div>
    <p class="hint">基于润色稿（还没有润色稿时用原文）抽取，不会改动原文和润色稿。只给模糊时间（如“下周”“尽快”）时不会自动换算；原文没提时间就按 1 小时后提醒。</p>
  </div>`;

  // 3. 定时提醒（到点弹窗响铃；也可生成 .ics 交给系统日历，锁屏也能提醒）
  const remindSet = !!(note.remindAt && !note.remindDone);
  const remindDue = isRemindDue(note);
  const nowH = new Date().getHours();
  const tonightLabel = nowH < 20 ? '今晚 20:00' : '明晚 20:00';
  const tonightDay = nowH < 20 ? '' : ' data-day="1"';
  html += `<div class="block" id="remind-block">
    <div class="block-title"><span>定时提醒</span>${remindSet ? `<span class="badge remind${remindDue ? ' due' : ''}">${esc(fmtRemind(note.remindAt))}</span>` : ''}</div>
    <div class="remind-modes">
      <div class="remind-mode"><strong>前台弹窗提醒</strong><span>仅 App 打开时有效：到点弹出全屏卡片、循环响铃并尝试系统通知。</span></div>
      <div class="remind-mode"><strong>系统日历提醒（.ics）</strong><span>锁屏 / 退出 App 也可用：导入系统日历后，由 iPhone 系统日历准时提醒。</span></div>
    </div>`;
  if (remindSet) {
    html += `<p class="muted" style="margin:0 0 8px">已设定：${esc(formatTime(note.remindAt))}。App 开着时到点会弹全屏卡片并响铃；要锁屏也能响，点「添加到系统日历」生成 .ics。</p>
      <div class="row">
        <button class="btn small" type="button" data-act="remind-done" data-id="${escAttr(note.id)}">完成</button>
        <button class="btn small" type="button" data-act="remind-ics" data-id="${escAttr(note.id)}">添加到系统日历</button>
        <button class="btn small danger" type="button" data-act="remind-clear" data-id="${escAttr(note.id)}">清除提醒</button>
      </div>`;
  }
  html += `<div class="row mt12">
      <input id="remind-at" class="grow" type="datetime-local" value="${escAttr(remindInputValue(note))}" aria-label="提醒时间">
      <button class="btn${remindSet ? '' : ' primary'}" type="button" data-act="remind-set" data-id="${escAttr(note.id)}">${remindSet ? '修改时间' : '设置提醒'}</button>
    </div>
    <div class="chips mt8">
      <button class="chip" type="button" data-act="remind-quick" data-id="${escAttr(note.id)}" data-min="30">30 分钟后</button>
      <button class="chip" type="button" data-act="remind-quick" data-id="${escAttr(note.id)}" data-min="60">1 小时后</button>
      <button class="chip" type="button" data-act="remind-quick" data-id="${escAttr(note.id)}" data-tod="20:00"${tonightDay}>${tonightLabel}</button>
      <button class="chip" type="button" data-act="remind-quick" data-id="${escAttr(note.id)}" data-tod="09:00" data-day="1">明早 9:00</button>
    </div>
    <p class="hint">前台弹窗提醒依赖 App 打开；iPhone 锁屏或退出后网页无法自己响铃（系统限制）。需要锁屏也提醒时，请点「添加到系统日历」生成 .ics，在「文件」里打开后点「添加」。</p>
  </div>`;

  // 4. 录音与转写（可选，放在文字之后；没有录音时收起，保持备忘录的简洁）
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
    const lost = missingIds.includes(r.id);
    html += `<div class="rec-item${lost ? ' rec-missing' : ''}">
      <div class="rec-item-head"><span>录音 ${i + 1} · ${dur} · ${fmtSize(r.size || 0)}</span><span class="muted">${esc(fmtClock(r.createdAt))}</span></div>
      ${
        lost
          ? `<div class="warn">音频文件已丢失，无法播放或转写；转写文字仍保留。</div>`
          : `<audio controls preload="none" data-audio-id="${escAttr(r.id)}"></audio>`
      }
      <div class="row mt8">
        <button class="btn small${r.transcript ? '' : ' primary'}" type="button" data-act="asr" data-note="${escAttr(note.id)}" data-rec="${escAttr(r.id)}"${busy || lost ? ' disabled' : ''}>${busy ? '转写中…' : r.transcript ? '重新转写' : '转写为文字'}</button>
        <button class="btn small danger" type="button" data-act="rec-delete" data-note="${escAttr(note.id)}" data-rec="${escAttr(r.id)}"${busy ? ' disabled' : ''}>删除录音</button>
      </div>
      ${err ? `<div class="error">${esc(err)}</div>` : ''}
      ${r.transcript ? `<p class="transcript">${esc(r.transcript)}</p>` : `<p class="hint">尚未转写。转写文本会显示在这里，不改动原始草稿。</p>`}
    </div>`;
  });
  html += `<div class="row mt12">
      ${state.recActive ? '' : `<button class="btn small" type="button" data-act="note-record" data-id="${escAttr(note.id)}">添加录音</button>`}
    </div>
    <p class="hint">${esc(REC_IOS_TIP)}</p>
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

  // 5. Markdown 预览（可选）
  const mdOpen = !!(state.mdPreview && state.mdPreview.type === 'note' && state.mdPreview.id === note.id);
  if (mdOpen) {
    html += `<div class="block" id="md-preview-block">
      <div class="block-title"><span>Markdown 预览</span><button class="btn link" type="button" data-act="md-preview-close">关闭预览</button></div>
      <div class="md-body">${renderMarkdown(noteToMarkdown(note))}</div>
    </div>`;
  }

  // 6. 底部操作
  html += `<div class="row mt24">
      <button class="btn" type="button" data-act="note-export" data-id="${escAttr(note.id)}">导出 Markdown</button>
      <button class="btn" type="button" data-act="note-copy" data-id="${escAttr(note.id)}">复制 Markdown</button>
      <button class="btn" type="button" data-act="md-preview" data-kind="note" data-id="${escAttr(note.id)}">${mdOpen ? '关闭 Markdown 预览' : 'Markdown 预览'}</button>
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
  state.aiEdit = null;
  state.noteRecOpen = false;
  state.todoSel = new Set();
  state.mdPreview = null;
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
  const tagChips = store
    .getTags()
    .map(
      (t) => `<button type="button" class="chip${state.draft.tag === t ? ' active' : ''}" data-act="draft-tag" data-tag="${escAttr(t)}">${esc(t)}</button>`
    )
    .join('');
  const addTagHtml = state.newTagOpen
    ? `<div class="row mt8" id="new-tag-row">
        <input id="new-tag-input" type="text" class="grow" maxlength="12" placeholder="新标签名（最多 12 字）" autocomplete="off">
        <button class="btn small primary" type="button" data-act="tag-add-confirm">保存标签</button>
        <button class="btn small" type="button" data-act="tag-add-cancel">取消</button>
      </div>`
    : '';
  const voiceBusy = state.busy === 'voice';
  const anyBusy = !!state.busy;

  let html = `<div class="chips" role="group" aria-label="笔记标签">${tagChips}<button type="button" class="chip chip-add" data-act="tag-open">＋ 新标签</button></div>
    ${addTagHtml}
    ${upcomingRemindersHtml()}
    <textarea id="draft" class="mt12" rows="7" placeholder="随手写，不用通顺、不用完整……&#10;也可以点下方「语音输入」说一段，自动转成文字并润色" autocomplete="off">${esc(state.draft.content)}</textarea>`;

  // 语音输入：点一下开录，说完点「说完了，转文字」→ 转文字 → 保存原文 → 自动润色
  if (state.recActive && state.recTarget && state.recTarget.type === 'voice') {
    html += recPanelHtml('voice');
  } else if (voiceBusy) {
    html += `<div class="card"><p class="muted" style="margin:0">正在把语音转成文字…</p></div>`;
  } else if (state.recStarting) {
    html += `<div class="card"><p class="muted" style="margin:0">等待麦克风授权…</p></div>`;
  } else {
    html += `<button class="btn block mt12" type="button" data-act="voice-start"${anyBusy ? ' disabled' : ''}>语音输入（说完自动转文字并润色）</button>
      <p class="hint">${esc(REC_IOS_TIP)}</p>`;
  }
  if (state.errors.voice) html += `<div class="error">${esc(state.errors.voice)}</div>`;

  html += `<div class="row mt12">
      <button class="btn primary grow" type="button" data-act="save-polish"${anyBusy ? ' disabled' : ''}>AI 润色并保存</button>
      <button class="btn" type="button" data-act="save-note"${anyBusy ? ' disabled' : ''}>只保存原文</button>
    </div>
    <p class="hint">${voiceBusy ? '正在转写，请稍候……' : '原文与润色稿分开保存，润色只补全语句、理顺逻辑、修正语病，不改原意、不覆盖原文。输入内容会自动暂存。语音输入时请确认现场允许录音；录音时保持本页在前台。'}</p>`;

  html += pendingHtml();

  html += `<div class="row mt12">
      <button class="btn link" type="button" data-act="paste-clipboard">从剪贴板导入</button>
      <span class="muted">·</span>
      <button class="btn link" type="button" data-act="upload-audio">导入音频文件转文字</button>
      <span class="muted">·</span>
      <button class="btn link" type="button" data-act="go-notes">全部笔记 ›</button>
    </div>
    <p class="hint">${esc(REC_IOS_TIP)}</p>
    <input type="file" id="audio-file" class="visually-hidden" accept="audio/*,.m4a,.mp3,.wav,.aac,.webm,.ogg,.amr,.flac" tabindex="-1" aria-hidden="true">`;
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
  if (!(await confirmAiCall())) {
    toast('已取消调用 AI');
    return;
  }
  const note = store.addNote({ content, tag: state.draft.tag });
  state.draft = { content: '', tag: state.draft.tag };
  store.saveDraft(state.draft);
  state.sub = { type: 'note', id: note.id };
  state.editingNote = false;
  state.editDraft = null;
  state.aiEdit = null;
  state.errors = {};
  pushHistory();
  window.scrollTo(0, 0);
  await runPolish(note.id, { skipConfirm: true });
}

// ---------------- 定时提醒 ----------------
async function ensureNotify(showToast) {
  if (!('Notification' in window)) {
    if (showToast) toast('当前环境不支持系统通知；页面打开时仍会弹窗提醒并响铃', 3600);
    return 'unsupported';
  }
  let perm = Notification.permission;
  if (perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch (e) {
      perm = 'default';
    }
  }
  if (showToast) {
    if (perm === 'granted') toast('系统通知已开启');
    else if (perm === 'denied') toast('系统通知被拒绝：可在 iPhone「设置 → 通知 → 随心记」里开启', 3800);
    else toast('未开启系统通知，页面内仍会弹窗提醒', 3200);
  }
  return perm;
}

function notifyStatusText() {
  if (!('Notification' in window)) {
    return '当前环境不支持系统通知：页面打开时会弹窗提醒并响铃；要锁屏也提醒，请用笔记里的「添加到系统日历」。';
  }
  const p = Notification.permission;
  if (p === 'granted') return '系统通知已开启：提醒到点时，若页面在前台或刚切回，会弹出系统通知并响铃。';
  if (p === 'denied') return '系统通知被拒绝：可到 iPhone「设置 → 通知 → 随心记」重新开启；否则只在页面内提醒。';
  return '系统通知未开启：点下方按钮开启（iOS 需 16.4 及以上，并已添加到主屏幕）。';
}

function onReminderDue(note) {
  store.updateNote(note.id, { remindFired: true, remindFiredAt: new Date().toISOString(), remindAck: false });
  if (!state.alerts.includes(note.id)) state.alerts.push(note.id);
  try {
    startAlarmLoop();
  } catch (e) {
    /* 忽略：没有声音也还有全屏提醒卡片 */
  }
  try {
    systemNotify('随心记提醒 · ' + fmtRemind(note.remindAt), remindLabel(note, 60), 'sxj-' + note.id);
  } catch (e) {
    /* 忽略 */
  }
  renderAlert();
}

/** 打开页面时，把「已经到点但还没处理」的提醒重新摆到台面上（关掉 App 期间到点的也补上） */
function restoreDueAlerts() {
  const now = Date.now();
  const due = store
    .getNotes()
    .filter((n) => {
      if (!n || !n.remindAt || n.remindDone || n.remindAck) return false;
      const t = new Date(n.remindAt).getTime();
      return !isNaN(t) && t <= now;
    })
    .sort((a, b) => new Date(a.remindAt) - new Date(b.remindAt));
  let added = false;
  for (const n of due) {
    if (!n.remindFired) {
      onReminderDue(n); // 内含 renderAlert 与响铃
    } else if (!state.alerts.includes(n.id)) {
      state.alerts.push(n.id);
      added = true;
    }
  }
  if (added) renderAlert();
}

function alertClock(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function renderAlert() {
  const bar = document.getElementById('alert-bar');
  if (!bar) return;
  state.alerts = state.alerts.filter((id) => {
    const n = store.getNote(id);
    return !!(n && n.remindAt && !n.remindDone);
  });
  const id = state.alerts[0];
  if (!id) {
    stopAlarmLoop();
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const n = store.getNote(id);
  const more = state.alerts.length > 1 ? `还有 ${state.alerts.length - 1} 条到点提醒` : '响铃中，处理后自动停止';
  bar.innerHTML = `<div class="alert-card" role="alertdialog" aria-modal="true" aria-label="到点提醒">
      <div class="alert-kicker">随心记 · 到点提醒</div>
      <div class="alert-clock">${esc(alertClock(n.remindAt))}</div>
      <div class="alert-title">${esc(fmtRemind(n.remindAt))} · ${esc(more)}</div>
      <div class="alert-body">${esc(remindLabel(n, 160))}</div>
      <div class="alert-actions">
        <button class="btn primary" type="button" data-alert="open" data-id="${escAttr(id)}">查看笔记</button>
        <button class="btn" type="button" data-alert="snooze" data-id="${escAttr(id)}">10 分钟后再提醒</button>
        <button class="btn" type="button" data-alert="done" data-id="${escAttr(id)}">完成</button>
      </div>
    </div>`;
  bar.classList.remove('hidden');
  try {
    startAlarmLoop();
  } catch (e) {
    /* 忽略 */
  }
}

function setRemind(noteId, date, opts = {}) {
  if (!date || isNaN(date.getTime())) {
    toast('请先选择提醒时间');
    return;
  }
  if (date.getTime() <= Date.now() + 500) {
    toast('这个时间已经过去了，请选择将来的时间');
    return;
  }
  if (!store.getNote(noteId)) return;
  store.updateNote(noteId, { remindAt: date.toISOString(), remindDone: false, remindFired: false, remindAck: false });
  ensureNotify(false).catch(() => {});
  render();
  toast('已设置提醒：' + formatTime(date), 2600);
  if (opts.offer !== false) offerSystemCalendar(noteId);
}

/** 设好提醒后，引导把同一时间写进系统日历：iPhone 锁屏/退出后唯一能准时响铃的路径 */
async function offerSystemCalendar(noteId) {
  const n = store.getNote(noteId);
  if (!n || !n.remindAt) return;
  try {
    const ok = await confirmDialog(
      '已设好提醒。\n\n要同时在手机系统日历里加一个闹钟吗？\n锁屏或退出随心记后，只有系统日历能在到点时叫醒你（iPhone 上网页无法后台响铃）。\n\n点「加入系统日历」会下载一个 .ics 文件，打开后点「添加」即可。',
      '加入系统日历'
    );
    if (ok) exportReminderIcs(noteId);
  } catch (e) {
    /* 忽略 */
  }
}

function clearRemind(noteId) {
  store.updateNote(noteId, { remindAt: null, remindDone: false, remindFired: false, remindAck: false });
  state.alerts = state.alerts.filter((x) => x !== noteId);
  renderAlert();
  render();
  toast('提醒已清除');
}

function finishRemind(noteId) {
  store.updateNote(noteId, { remindAt: null, remindDone: true, remindFired: false, remindAck: false });
  state.alerts = state.alerts.filter((x) => x !== noteId);
  renderAlert();
  render();
  toast('已标记完成');
}

function snoozeRemind(noteId, minutes = 10) {
  if (!store.getNote(noteId)) return;
  store.updateNote(noteId, {
    remindAt: new Date(Date.now() + minutes * 60000).toISOString(),
    remindDone: false,
    remindFired: false,
    remindAck: false,
  });
  state.alerts = state.alerts.filter((x) => x !== noteId);
  renderAlert();
  render();
  toast(minutes + ' 分钟后再提醒你');
}

function exportReminderIcs(noteId) {
  const n = store.getNote(noteId);
  if (!n || !n.remindAt) {
    toast('请先设置提醒时间');
    return;
  }
  try {
    const ics = buildReminderIcs(n, remindLabel(n, 60));
    const d = new Date(n.remindAt);
    const ok = downloadText(`随心记-提醒-${stamp(d)}.ics`, ics, 'text/calendar;charset=utf-8');
    toast(ok ? '已下载 .ics：在「文件」里点开它 → 点「添加」加入日历，锁屏也会响' : '生成失败，请重试', 4600);
  } catch (e) {
    toast('生成日历提醒失败：' + (e.message || e), 3600);
  }
}

/** 记录页待提醒区：显示最近 3 条 + 把所有待提醒合并导出成一个 .ics */
function upcomingRemindersHtml() {
  const list = store
    .getNotes()
    .filter((n) => n && n.remindAt && !n.remindDone && !isNaN(new Date(n.remindAt).getTime()))
    .sort((a, b) => new Date(a.remindAt) - new Date(b.remindAt));
  if (!list.length) return '';
  const rows = list
    .slice(0, 3)
    .map((n) => {
      const due = isRemindDue(n);
      return `<button class="remind-row${due ? ' due' : ''}" type="button" data-act="open-note" data-id="${escAttr(n.id)}">
        <span class="when">${esc(fmtRemind(n.remindAt))}</span>
        <span class="what">${esc(remindLabel(n, 30))}</span>
      </button>`;
    })
    .join('');
  const more = list.length > 3 ? `<div class="remind-row"><span class="what">还有 ${list.length - 3} 条待提醒，见「笔记」列表</span></div>` : '';
  return `<div class="remind-strip" aria-label="待提醒">${rows}${more}</div>
    <div class="remind-strip-foot"><button class="btn link" type="button" data-act="remind-ics-all">把这 ${list.length} 条提醒一次导出到系统日历（.ics）</button></div>`;
}

/** 把当前全部未完成的提醒合并成一个 .ics（导入系统日历一次即可） */
function exportAllRemindersIcs() {
  const list = store
    .getNotes()
    .filter((n) => n && n.remindAt && !n.remindDone && !isNaN(new Date(n.remindAt).getTime()))
    .sort((a, b) => new Date(a.remindAt) - new Date(b.remindAt));
  if (!list.length) {
    toast('当前没有待提醒的笔记');
    return;
  }
  try {
    const ics = buildRemindersIcs(list, (n) => remindLabel(n, 60));
    const ok = downloadText(`随心记-全部提醒-${stamp()}.ics`, ics, 'text/calendar;charset=utf-8');
    toast(
      ok
        ? `已打包 ${list.length} 条提醒：在「文件」里点开这个 .ics 一次导入日历，锁屏也会响`
        : '生成失败，请重试',
      4800
    );
  } catch (e) {
    toast('生成日历提醒失败：' + (e.message || e), 3600);
  }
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
  const tpls = store.getMinuteTemplates();
  const tplOpts = tpls.length
    ? tpls.map((t) => `<option value="${escAttr(t.id)}">${esc(t.name)}</option>`).join('')
    : '<option value="">（还没有模板）</option>';

  let html = `<div class="set-title" style="margin-top:2px">新建会议纪要</div>
    <p class="hint" style="margin-top:2px">勾选本次会议的速记笔记（原始草稿与录音转写会一起作为材料），填写时间和参会人，一键生成结构化纪要。</p>
    <div class="card">
      <label class="field-label" for="min-time">会议时间</label>
      <input id="min-time" type="datetime-local" value="${escAttr(state.minuteForm.time)}">
      <label class="field-label mt12" for="min-att">参会人（手动填写）</label>
      <input id="min-att" type="text" placeholder="例如：张三、李四、王五" value="${escAttr(state.minuteForm.attendees)}" autocomplete="off">
      <label class="field-label mt12" for="min-topics">议题（可选，每行一条，可存为模板）</label>
      <textarea id="min-topics" rows="2" placeholder="例如：Q4 预算&#10;人员安排">${esc(state.minuteForm.topics)}</textarea>
      <div class="tpl-box mt12">
        <div class="row">
          <select id="min-tpl-select" class="grow" aria-label="纪要模板">${tplOpts}</select>
          <button class="btn small" type="button" data-act="min-tpl-apply"${tpls.length ? '' : ' disabled'}>一键填充</button>
          <button class="btn small danger" type="button" data-act="min-tpl-delete"${tpls.length ? '' : ' disabled'}>删除</button>
        </div>
        <div class="row mt8">
          <input id="min-tpl-name" type="text" class="grow" maxlength="20" placeholder="模板名称（如：周会）" autocomplete="off">
          <button class="btn small" type="button" data-act="min-tpl-save">保存当前为模板</button>
        </div>
        <p class="hint">模板会保存当前填写的参会人与议题（每行一条），下次点「一键填充」即可带入；可保存多套。</p>
      </div>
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
  if (!(await confirmAiCall())) {
    toast('已取消调用 AI');
    return;
  }
  const timeRaw = state.minuteForm.time || localDatetimeValue(new Date());
  const timeHuman = humanDatetime(timeRaw);
  const attendees = state.minuteForm.attendees.trim();
  const topics = splitLines(state.minuteForm.topics);
  state.busy = 'minutes';
  render();
  try {
    const res = await api.generateMinutes(notes, { time: timeHuman, attendees, topics });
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
  const mdOpen = !!(state.mdPreview && state.mdPreview.type === 'minute' && state.mdPreview.id === m.id);
  if (mdOpen) {
    html += `<div class="block" id="md-preview-block">
      <div class="block-title"><span>Markdown 预览</span><button class="btn link" type="button" data-act="md-preview-close">关闭预览</button></div>
      <div class="md-body">${renderMarkdown(minuteToMarkdown(m))}</div>
    </div>`;
  }
  html += `<div class="row mt24">
      <button class="btn" type="button" data-act="minute-edit" data-id="${escAttr(m.id)}">编辑纪要</button>
      <button class="btn" type="button" data-act="minute-export" data-id="${escAttr(m.id)}">导出 Markdown</button>
      <button class="btn" type="button" data-act="minute-copy" data-id="${escAttr(m.id)}">复制 Markdown</button>
      <button class="btn" type="button" data-act="md-preview" data-kind="minute" data-id="${escAttr(m.id)}">${mdOpen ? '关闭 Markdown 预览' : 'Markdown 预览'}</button>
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
  const customTags = store.getCustomTags();
  const theme = (s.ui && s.ui.theme) || 'auto';

  const textCard = `<div class="card" style="margin-top:8px">
      <label class="field-label" for="set-text-preset">服务商预设</label>
      <select id="set-text-preset" data-setting="text.preset">${presetOptionsHtml(TEXT_PRESETS, s.text)}</select>
      <label class="field-label mt12" for="set-text-url">Base URL</label>
      <input id="set-text-url" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" value="${escAttr(s.text.baseUrl)}" data-setting="text.baseUrl" placeholder="https://api.deepseek.com/v1">
      <label class="field-label mt12" for="set-text-key">API Key（只保存在本机）</label>
      <input id="set-text-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" value="${escAttr(s.text.apiKey)}" data-setting="text.apiKey" placeholder="sk-...">
      <div class="warn key-risk">API Key 风险提示：Key 只保存在本机浏览器，但任何能使用这台设备或浏览器的人都能在设置里查看、复制或调用它。请不要截图、转发给他人或写进共享文档；怀疑泄露请立刻到服务商控制台吊销并重新生成。可在下方「隐私与安全」开启「调用 AI 前确认」。</div>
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
        <div class="warn key-risk">API Key 风险提示：转写 Key 同样只保存在本机浏览器，任何能使用这台设备或浏览器的人都能看到或调用它；不要截图或发给他人，泄露后请立刻到服务商控制台吊销重建。</div>
        <label class="field-label mt12" for="set-asr-model">模型名</label>
        <input id="set-asr-model" type="text" autocapitalize="off" autocomplete="off" spellcheck="false" value="${escAttr(s.asr.model)}" data-setting="asr.model" placeholder="FunAudioLLM/SenseVoiceSmall">`
      }
      <p class="hint">转写走 OpenAI 兼容的 /audio/transcriptions（上传音频文件）。不同服务商开放情况不同，以服务商控制台为准；修改后自动保存。</p>
    </div>`;

  const tagChips = customTags.length
    ? customTags
        .map(
          (t) =>
            `<span class="chip tag-manage">${esc(t)}<button class="tag-del" type="button" data-act="tag-delete" data-tag="${escAttr(t)}" aria-label="删除标签 ${escAttr(t)}">×</button></span>`
        )
        .join('')
    : '<span class="muted">还没有自定义标签；到「记录」页点「＋ 新标签」添加。</span>';

  return `<div class="set-title" style="margin-top:2px">文本模型（用于 AI 补齐润色、生成纪要）</div>
    ${textCard}
    <div class="set-title">语音转写（用于语音输入、录音转文字）</div>
    ${asrCard}
    <div class="set-title">提醒与通知</div>
    <div class="card" style="margin-top:8px">
      <p class="muted" id="notify-status" style="margin:0;line-height:1.6">${esc(notifyStatusText())}</p>
      <div class="row mt12">
        <button class="btn" type="button" data-act="ask-notify">开启系统通知</button>
        <button class="btn" type="button" data-act="test-alarm">测试响铃</button>
      </div>
      <p class="hint"><b>前台弹窗提醒</b>（仅 App 打开时有效）：到点弹出全屏闹钟卡片、循环响铃并尽量震动，发系统通知，直到你点「完成」或「稍后」。<b>系统日历提醒（.ics）</b>（锁屏/退出也可用）：设置提醒后选「加入系统日历」，在「文件」里点开下载的 .ics 点「添加」，由系统日历准时响铃。iPhone 锁屏或退出后网页无法自己响铃（系统限制，开任何权限都不行）。</p>
    </div>
    <div class="set-title">数据与备份</div>
    <div class="card" style="margin-top:8px">
      <p class="muted" id="storage-usage" style="margin:0;line-height:1.6">正在统计本机存储占用…</p>
      <p class="muted" id="backup-estimate" style="margin:6px 0 0;line-height:1.6">正在估算备份大小…</p>
      <p class="muted" id="backup-status" style="margin:6px 0 0;line-height:1.6">${esc(backupStatusText(store.getBackupMeta().lastBackupAt))}</p>
      <div class="row mt12">
        <button id="btn-export-text" class="btn" type="button" data-act="export-backup">导出文字备份（JSON）</button>
        <button id="btn-export-zip" class="btn" type="button" data-act="export-backup-zip">导出完整备份（含录音）</button>
        <button class="btn" type="button" data-act="import-backup">导入备份</button>
      </div>
      <input type="file" id="backup-file" class="visually-hidden" accept="application/json,.json,application/zip,.zip" tabindex="-1" aria-hidden="true">
      <p class="hint"><b>文字备份（JSON）</b>：只有笔记、纪要、标签、模板与模型配置（不含录音与 API Key），体积小；<b>完整备份（含录音 ZIP）</b>：文字 + 全部录音音频打成一个 <code>.zip</code>，体积较大，换机/防丢推荐用这个。导入前会先校验文件，校验失败不会改动现有笔记；导入时可选择<b>覆盖</b>或<b>追加</b>。导出成功后会更新「上次导出备份」时间：超过 7 天没备份，「笔记」页顶部会出现提醒。重要纪要也请单独导出 Markdown。</p>
      <div class="row mt16">
        <button class="btn danger" type="button" data-act="clear-all">清空全部数据</button>
      </div>
      <p class="hint">清空会删除全部笔记、纪要、录音和草稿（保留设置、API Key 与自定义标签），不可恢复。</p>
    </div>
    <div class="set-title">自定义标签</div>
    <div class="card" style="margin-top:8px">
      <p class="muted" style="margin:0 0 8px;line-height:1.6">默认标签：会议 / 待办 / 随手记。自定义标签可在「记录」页点「＋ 新标签」添加；删除后使用该标签的笔记会改回「随手记」。</p>
      <div class="chips">${tagChips}</div>
    </div>
    <div class="set-title">隐私与安全</div>
    <div class="card" style="margin-top:8px">
      <label class="check-row" style="padding-top:0">
        <input type="checkbox" data-setting="privacy.confirmKey"${s.privacy.confirmKey ? ' checked' : ''}>
        <span>调用 AI 前确认是否使用已保存的 API Key</span>
      </label>
      <p class="hint">开启后，每次 AI 润色、转写、回忆整理、待办提取、生成纪要前都会弹窗确认，避免无意中把内容发给模型服务。</p>
      <label class="field-label mt12" for="set-theme">外观</label>
      <select id="set-theme" data-setting="ui.theme">
        <option value="auto"${theme === 'auto' ? ' selected' : ''}>跟随系统</option>
        <option value="light"${theme === 'light' ? ' selected' : ''}>浅色</option>
        <option value="dark"${theme === 'dark' ? ' selected' : ''}>深色</option>
      </select>
    </div>
    <div class="set-title">关于</div>
    <div class="card" style="margin-top:8px">
      <p class="muted" style="margin:0;line-height:1.75">随心记 · AI 备忘录（本地优先 PWA）<br>所有笔记、纪要、录音仅保存在这台设备的浏览器中，不上传任何服务器（AI 润色、转写时才会把对应文字/音频发给你配置的模型服务）。<br>录音前请确认现场允许录音，遵守所在场所的合规要求。<br>版本 v${APP_VERSION}</p>
      <div class="row mt12">
        <button class="btn" type="button" data-act="check-update">检查更新</button>
        <button class="btn" type="button" data-act="open-privacy">隐私说明</button>
        <button class="btn" type="button" data-act="copy-share-text">复制推荐文案</button>
      </div>
      <p class="hint">联网时会自动使用最新版；如果刚发过新版而界面还是旧的，点一下「检查更新」即可强制刷新（不会删除笔记与设置）。</p>
    </div>`;
}

async function fillStorageUsage() {
  let text = '';
  let estimateText = '';
  let textBytes = 0;
  let zipEstimate = 0;
  let audioCount = 0;
  try {
    let audioBytes = 0;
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
    // 备份大小预估：文字备份 = JSON 字节数；完整备份 = 文字 + 录音 + zip 头部开销
    try {
      textBytes = new Blob([JSON.stringify(store.buildBackup(), null, 2)]).size;
    } catch (e) {
      textBytes = 0;
    }
    zipEstimate = textBytes + audioBytes + audioCount * 160 + 512;
    estimateText = `预估大小：文字备份约 ${fmtSize(textBytes)}；含录音完整备份约 ${fmtSize(zipEstimate)}（录音 ${audioCount} 段，共 ${fmtSize(audioBytes)}）。`;
  } catch (e) {
    text = '无法统计存储占用';
    estimateText = '无法估算备份大小';
  }
  const el = document.getElementById('storage-usage');
  if (el) el.textContent = text;
  const estEl = document.getElementById('backup-estimate');
  if (estEl) estEl.textContent = estimateText;
  const btnText = document.getElementById('btn-export-text');
  if (btnText) btnText.textContent = `导出文字备份（约 ${fmtSize(textBytes)}）`;
  const btnZip = document.getElementById('btn-export-zip');
  if (btnZip) btnZip.textContent = `导出完整备份（含录音，约 ${fmtSize(zipEstimate)}）`;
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

/** 音频文件名后缀 → mime（导入 zip 时录音元信息里没带 mime 的情况用） */
function mimeFromExt(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const map = {
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    webm: 'audio/webm',
    ogg: 'audio/ogg',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aac: 'audio/aac',
  };
  return map[ext] || 'application/octet-stream';
}

async function handleBackupImport(file) {
  let obj = null;
  let audioEntries = [];
  // 第一步：解析 + 校验（全部通过之前不碰任何现有数据）
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    // 按文件头判断是 zip 还是纯 JSON，不依赖扩展名
    const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);
    if (isZip) {
      const entries = await readZip(buf);
      const jsonEntry = entries.find((e) => e.name === 'backup.json') || entries.find((e) => /\.json$/i.test(e.name));
      if (!jsonEntry) throw new Error('zip 里没有 backup.json，不是本应用导出的备份');
      if (jsonEntry.method !== 0) throw new Error('暂不支持压缩过的备份 zip，请用本应用「导出完整备份（含录音）」生成的包');
      try {
        obj = JSON.parse(new TextDecoder().decode(jsonEntry.data));
      } catch (e) {
        throw new Error('备份清单不是有效的 JSON');
      }
      audioEntries = entries.filter((e) => e.name.indexOf('audio/') === 0 && e.data && e.data.length > 0);
    } else {
      try {
        obj = JSON.parse(new TextDecoder().decode(buf));
      } catch (e) {
        throw new Error('不是有效的 JSON 或 zip 备份文件');
      }
    }
  } catch (e) {
    toast('导入失败：' + (e.message || e) + '；现有笔记未改动', 4800);
    return;
  }
  const v = store.validateBackup(obj);
  if (!v.ok) {
    toast('备份文件校验失败：' + v.error + '；现有笔记未改动', 5000);
    return;
  }
  const cnt = obj.notes.length;
  const mcnt = obj.minutes.length;
  const audioTip = audioEntries.length
    ? `并把备份里的 ${audioEntries.length} 段录音写回本机`
    : '（不含录音文件）';
  const mode = await chooseImportMode(
    `文件校验通过：笔记 ${cnt} 条、纪要 ${mcnt} 条，录音文件 ${audioEntries.length} 段。\n\n请选择导入方式：\n· 覆盖导入：用备份替换当前全部笔记与纪要（换机/恢复推荐）\n· 追加导入：保留当前内容，把备份追加进来（不会删除现有笔记）\n\n${audioTip}。`
  );
  if (!mode) return;
  try {
    let importObj = obj;
    let recMap = null;
    if (mode === 'append') {
      // 追加模式：给导入的笔记、纪要、录音都换新 id，避免和现有数据冲突
      recMap = new Map();
      const newNotes = obj.notes.map((n) => {
        const recs = (Array.isArray(n.recordings) ? n.recordings : []).map((r) => {
          const rid = store.uid('a');
          recMap.set(r.id, rid);
          return { ...r, id: rid };
        });
        return { ...n, id: store.uid('n'), recordings: recs };
      });
      const newMinutes = obj.minutes.map((m) => ({ ...m, id: store.uid('m') }));
      const newTpls = (Array.isArray(obj.minuteTemplates) ? obj.minuteTemplates : [])
        .filter((t) => t && typeof t === 'object' && t.id)
        .map((t) => ({ ...t, id: store.uid('tpl') }));
      importObj = { ...obj, notes: newNotes, minutes: newMinutes, minuteTemplates: newTpls };
    }
    store.importBackup(importObj, { mode });
    // 录音元信息（mime、名称、时长、创建时间）来自笔记里的 recordings 列表，音频内容来自 zip
    let restored = 0;
    let skipped = 0;
    if (audioEntries.length) {
      const metaById = {};
      importObj.notes.forEach((n) => {
        (Array.isArray(n.recordings) ? n.recordings : []).forEach((r) => {
          if (r && r.id) metaById[r.id] = r;
        });
      });
      for (const e of audioEntries) {
        const oldId = e.name.slice('audio/'.length).replace(/\.[^./]+$/, '');
        const id = mode === 'append' && recMap ? recMap.get(oldId) : oldId;
        const meta = id ? metaById[id] : null;
        if (!meta || e.method !== 0) {
          skipped++;
          continue;
        }
        try {
          const mime = meta.mime || mimeFromExt(e.name) || 'application/octet-stream';
          const blob = new Blob([e.data], { type: mime });
          await store.putAudio({
            id,
            blob,
            mime,
            name: meta.name || id,
            duration: meta.duration || 0,
            size: blob.size,
            createdAt: meta.createdAt || new Date().toISOString(),
          });
          restored++;
        } catch (err) {
          skipped++;
        }
      }
    }
    state.noteFilter = { q: '', tag: '全部', scope: 'all', starredOnly: false };
    state.todoSel = new Set();
    render();
    const audioMsg = audioEntries.length ? `、录音 ${restored} 段` + (skipped ? `（${skipped} 段未恢复）` : '') : '';
    toast(`已${mode === 'append' ? '追加导入' : '覆盖导入'}：笔记 ${cnt} 条、纪要 ${mcnt} 条${audioMsg}`, 3800);
  } catch (e) {
    toast('导入失败：' + (e.message || e) + '；现有笔记未改动', 4600);
  }
}

async function exportBackup() {
  const data = JSON.stringify(store.buildBackup(), null, 2);
  const filename = `随心记-备份-${dateTag()}-${stamp().split('-')[1]}.json`;
  const res = await saveTextFile(filename, data, 'application/json;charset=utf-8');
  if (res === 'shared' || res === 'downloaded' || res === 'share-failed') {
    store.markBackupDone();
    toast(saveResultTip(res, '文字备份 JSON（不含录音与 API Key）'), 4400);
    if (res === 'share-failed') showTextPreview('文字备份（JSON）预览', filename, data);
  } else if (res === 'cancelled') {
    toast('已取消导出', 2000);
  } else {
    toast('导出失败，请重试', 3200);
    showTextPreview('文字备份（JSON）预览', filename, data);
  }
  render();
}

let zipExportBusy = false;

/** 导出「文字 + 录音」的 zip 备份：backup.json + audio/<录音id>.<后缀> */
async function exportBackupZip() {
  if (zipExportBusy) {
    toast('正在打包备份，请稍候…', 2200);
    return;
  }
  zipExportBusy = true;
  try {
    toast('正在打包备份（含录音），录音多时请稍等…', 6000);
    const backup = store.buildBackup();
    const files = [
      {
        name: 'backup.json',
        blob: new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' }),
      },
    ];
    let audioCount = 0;
    let missing = 0;
    for (const n of backup.notes) {
      for (const r of Array.isArray(n.recordings) ? n.recordings : []) {
        if (!r || !r.id) continue;
        let rec = null;
        try {
          rec = await store.getAudio(r.id);
        } catch (e) {
          rec = null;
        }
        if (!rec || !rec.blob) {
          missing++;
          continue;
        }
        const mime = r.mime || rec.mime || '';
        files.push({ name: `audio/${r.id}.${extForMime(mime)}`, blob: rec.blob });
        audioCount++;
      }
    }
    const zip = await makeZip(files);
    const res = await saveFile(`随心记-备份含录音-${dateTag()}-${stamp().split('-')[1]}.zip`, zip, '随心记完整备份（含录音）');
    if (res === 'shared' || res === 'downloaded' || res === 'share-failed') {
      store.markBackupDone();
      const missTip = missing ? `；另有 ${missing} 段录音音频在本机已找不到，未包含` : '';
      const how = res === 'shared' ? '已打开分享面板' : '已下载';
      toast(`${how}：文字 + ${audioCount} 段录音，共 ${fmtSize(zip.size)}${missTip}`, 4600);
    } else if (res === 'cancelled') {
      toast('已取消导出', 2000);
    } else {
      toast('导出失败，请重试', 3200);
    }
    render();
  } catch (e) {
    toast('打包备份失败：' + (e.message || e), 4200);
  } finally {
    zipExportBusy = false;
  }
}

async function clearAll() {
  const ok = await confirmDialog('确定清空全部数据吗？\n将删除所有笔记、纪要、录音和草稿，不可恢复。\n（设置与 API Key 会保留）', '清空');
  if (!ok) return;
  hideUndoBar(false); // 丢弃尚未结束的撤销窗口，避免清空后又被恢复
  try {
    await store.clearAllData();
    state.pending = null;
    state.alerts = [];
    state.minuteSel = new Set();
    state.minuteExportSel = new Set();
    state.draft = { content: '', tag: '随手记' };
    renderAlert();
    render();
    toast('已清空全部数据', 3000);
  } catch (e) {
    toast('清空失败：' + (e.message || e), 4000);
  }
}

/** 勾选待办后更新批量按钮的计数与可用状态（不重绘整页，保留勾选状态） */
function updateTodoBatchUi() {
  const note = state.sub && state.sub.type === 'note' ? store.getNote(state.sub.id) : null;
  const cands = note && Array.isArray(note.todoCandidates) ? note.todoCandidates : [];
  const selCount = cands.filter((_, i) => state.todoSel.has(i)).length;
  const countEl = document.getElementById('todo-batch-count');
  if (countEl) countEl.textContent = String(selCount);
  document.querySelectorAll('[data-act="todo-batch-remind"],[data-act="todo-batch-ics"]').forEach((b) => {
    b.disabled = selCount === 0;
  });
}

// ---------------- 剪贴板 / 分享文案 / 主题 / 引导 ----------------
async function pasteFromClipboard() {
  if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
    toast('当前浏览器不支持读取剪贴板，请长按输入框手动粘贴', 3600);
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    const incoming = String(text || '').trim();
    if (!incoming) {
      toast('剪贴板里没有文字');
      return;
    }
    const prev = String(state.draft.content || '').replace(/\s+$/, '');
    state.draft.content = prev ? prev + '\n' + incoming : incoming;
    store.saveDraft(state.draft);
    render();
    toast('已把剪贴板内容放到草稿', 2600);
  } catch (e) {
    toast('读取剪贴板失败：请在弹窗里允许粘贴，或长按输入框手动粘贴', 3800);
  }
}

function shareFriendText() {
  const url = location.origin + location.pathname + (location.search || '');
  return (
    '推荐一个本地优先的 AI 备忘录「随心记」：打开就写、一键润色、原文不覆盖，数据只存在自己手机里，不用注册、没有广告。\n' +
    '用手机浏览器打开链接，添加到主屏幕即可像 App 一样用（AI 功能需填写自己的 API Key）：\n' +
    url
  );
}

/** 解析当前应使用的主题：light / dark（跟随系统时读 matchMedia） */
function resolvedTheme() {
  const s = store.getSettings();
  const pref = (s.ui && s.ui.theme) || 'auto';
  if (pref === 'dark' || pref === 'light') return pref;
  try {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch (e) {
    return 'light';
  }
}

function applyTheme() {
  const t = resolvedTheme();
  document.documentElement.dataset.theme = t;
  try {
    document.documentElement.style.colorScheme = t;
  } catch (e) {
    /* 忽略 */
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#121212' : '#ffffff');
}

function renderOnboarding() {
  const card = $('#onboard-card');
  if (!card) return;
  const step = state.onboardStep;
  let body = '';
  if (step === 0) {
    body = `<div class="onboard-step">第 1 步 / 共 3 步</div>
      <h2 class="onboard-title">欢迎使用随心记</h2>
      <p class="muted" style="margin:0 0 10px;line-height:1.7">打开就写、一键润色、原文永久保留；笔记和录音只保存在这台设备的浏览器里。</p>
      <label class="field-label" for="onboard-key">文本模型 API Key（可先跳过，之后到「设置」填写）</label>
      <input id="onboard-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-..." value="${escAttr(state.onboardKey || '')}">
      <p class="hint">Key 只保存在本机浏览器，不会上传；不填也能先记录、搜索、备份，只是不能 AI 润色和转写。</p>`;
  } else if (step === 1) {
    body = `<div class="onboard-step">第 2 步 / 共 3 步</div>
      <h2 class="onboard-title">录音与语音输入的限制</h2>
      <p class="muted" style="line-height:1.8">iOS 上网页录音在<b>锁屏、切后台或来电</b>时会中断，开任何权限都无法绕过。</p>
      <ul class="onboard-list">
        <li>短句速记：直接用记录页的「语音输入」，说完自动转文字并润色。</li>
        <li>长时间对话：先用系统「语音备忘录」录完整段，再回到记录页点「导入音频文件转文字」。</li>
        <li>录音前请确认现场允许录音，遵守所在场所的合规要求。</li>
      </ul>`;
  } else {
    body = `<div class="onboard-step">第 3 步 / 共 3 步</div>
      <h2 class="onboard-title">数据只在本机，请定期备份</h2>
      <p class="muted" style="line-height:1.8">本应用没有账号和云同步。清除 Safari 数据、换手机、删除主屏幕图标或系统清理存储，都可能让笔记和录音丢失。</p>
      <ul class="onboard-list">
        <li>到「设置 → 数据与备份」定期导出：<b>文字备份（JSON）</b>体积小，<b>完整备份（含录音 ZIP）</b>换机必备。</li>
        <li>重要内容也可以单独导出 Markdown 或复制到剪贴板。</li>
        <li>需要锁屏也响的提醒：设好提醒后选「加入系统日历」（.ics），由系统日历准时提醒。</li>
      </ul>`;
  }
  card.innerHTML = `${body}
    <div class="row between mt16">
      <div>${step > 0 ? '<button class="btn small" id="onboard-prev" type="button">上一步</button>' : ''}</div>
      <div class="row">
        <button class="btn link" id="onboard-skip" type="button">跳过</button>
        ${
          step < 2
            ? '<button class="btn primary" id="onboard-next" type="button">下一步</button>'
            : '<button class="btn primary" id="onboard-finish" type="button">开始使用</button>'
        }
      </div>
    </div>`;
}

function showOnboarding(reset) {
  if (reset) {
    state.onboardStep = 0;
    state.onboardKey = '';
  }
  const mask = $('#onboard-mask');
  if (!mask) return;
  renderOnboarding();
  mask.classList.remove('hidden');
}

function finishOnboarding() {
  const key = String(state.onboardKey || '').trim();
  if (key) {
    const s = store.getSettings();
    s.text.apiKey = key;
    store.saveSettings(s);
  }
  store.markOnboarded();
  const mask = $('#onboard-mask');
  if (mask) mask.classList.add('hidden');
  render();
  toast(key ? 'API Key 已保存到本机，可在「设置」修改' : '已跳过填写 API Key，可稍后到「设置」填写', 3000);
}

// ---------------- 隐私说明页 ----------------
function renderPrivacy() {
  return `<div class="card" style="margin-top:8px">
      <p class="muted" style="margin:0;line-height:1.8">随心记 · AI 备忘录（本地优先 PWA）隐私说明</p>
    </div>
    <div class="block">
      <div class="block-title"><span>数据存在哪里</span></div>
      <p class="note-text">所有笔记、纪要、标签、纪要模板、草稿和设置都保存在你当前设备的浏览器本地（localStorage）；录音音频保存在本机 IndexedDB。本应用没有账号系统、没有云同步、没有自己的后端服务器，也不会把这些内容上传到任何服务器。</p>
    </div>
    <div class="block">
      <div class="block-title"><span>AI 功能会发送什么</span></div>
      <p class="note-text">只有你主动点击 AI 润色、语音转写、回忆整理、待办提取、生成纪要时，本应用才会把你选中的对应文字或音频，从浏览器直接发送到你在「设置」里填写的模型服务地址（如硅基流动、DeepSeek 等）。请求由你的设备直连服务商，不经过本应用的托管服务器；这些内容在服务商侧如何处理，取决于该服务商的隐私政策。你可以在「设置 → 隐私与安全」开启「调用 AI 前确认」。</p>
    </div>
    <div class="block">
      <div class="block-title"><span>API Key</span></div>
      <p class="note-text">API Key 只保存在本机浏览器，不包含在导出的备份文件里，也不会随分享链接传给他人。但任何能使用这台设备或这个浏览器的人都可以在设置中看到或调用它；请不要截图、转发给他人或写进共享文档。怀疑泄露时请立刻到服务商控制台吊销并重新生成。</p>
    </div>
    <div class="block">
      <div class="block-title"><span>分享给朋友使用时</span></div>
      <p class="note-text">别人打开同一个链接时，网页代码来自托管平台，但每个人的笔记、录音、设置和 API Key 都只存在各自设备的浏览器里，彼此互不可见、不会同步。对方需要填写自己的 API Key 才能使用 AI 功能。</p>
    </div>
    <div class="block">
      <div class="block-title"><span>网页托管与访问日志</span></div>
      <p class="note-text">应用页面本身托管在第三方静态托管平台（如 workbuddy.host、GitHub Pages），平台可能按其规则记录常规访问日志（如 IP、访问时间）；页面也可能加载托管平台提供的统计脚本。这些日志不包含你的笔记内容。若你自行部署到其他位置，请以该托管方的说明为准。</p>
    </div>
    <div class="block">
      <div class="block-title"><span>提醒与通知</span></div>
      <p class="note-text">App 打开时的全屏提醒、响铃和系统通知都在本机完成；添加到系统日历的 .ics 文件只包含你选择导出的提醒标题、时间和内容摘要，由系统日历保存。本应用不会向任何服务器发送提醒内容。</p>
    </div>
    <div class="block">
      <div class="block-title"><span>数据删除</span></div>
      <p class="note-text">删除笔记、清空全部数据、清除 Safari 网站数据或删除主屏幕图标，都会移除对应本地数据且不可恢复；请在操作前导出备份。本应用无法远程删除你设备上的数据，也无法帮你找回已清除的内容。</p>
    </div>`;
}

// ---------------- 渲染入口 ----------------
function renderTopbar() {
  const back = $('#btn-back');
  const title = $('#top-title');
  if (state.sub) {
    back.classList.remove('hidden');
    title.textContent =
      state.sub.type === 'note' ? '笔记详情' : state.sub.type === 'minute' ? '会议纪要' : '隐私说明';
  } else {
    back.classList.add('hidden');
    title.textContent = { record: '随心记 · 备忘录', notes: '笔记', minutes: '会议', settings: '设置' }[state.tab] || '随心记';
  }
  const activeTab = state.sub
    ? state.sub.type === 'note'
      ? 'notes'
      : state.sub.type === 'minute'
        ? 'minutes'
        : 'settings'
    : state.tab;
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
  else if (state.sub && state.sub.type === 'privacy') html = renderPrivacy();
  else if (state.tab === 'notes') html = renderNotes();
  else if (state.tab === 'minutes') html = renderMinutes();
  else if (state.tab === 'settings') html = renderSettings();
  else html = renderRecord();

  view.innerHTML = html;
  syncRecTimer();

  if (state.sub && state.sub.type === 'note') {
    const n = store.getNote(state.sub.id);
    if (n) {
      hydrateAudio(view, n);
      checkNoteAudio(n);
    }
  }
  if (!state.sub && state.tab === 'settings') fillStorageUsage();
  renderAlert();
}

/** 检测笔记关联的录音音频是否还在本机 IndexedDB 里；丢了就提示（转写文字仍在） */
let audioCheckBusy = {};
async function checkNoteAudio(note) {
  const recs = Array.isArray(note.recordings) ? note.recordings : [];
  if (!recs.length) {
    if (state.missingAudio[note.id] && state.missingAudio[note.id].length) {
      delete state.missingAudio[note.id];
      if (state.sub && state.sub.type === 'note' && state.sub.id === note.id) render();
    }
    return;
  }
  if (audioCheckBusy[note.id]) return;
  audioCheckBusy[note.id] = true;
  try {
    let have = new Set();
    try {
      const metas = await store.getAllAudioMeta();
      have = new Set(metas.map((m) => m.id));
    } catch (e) {
      return;
    }
    const missing = recs.filter((r) => r && r.id && !have.has(r.id)).map((r) => r.id);
    const prev = state.missingAudio[note.id] || [];
    if (missing.join(',') !== prev.join(',')) {
      if (missing.length) state.missingAudio[note.id] = missing;
      else delete state.missingAudio[note.id];
      if (state.sub && state.sub.type === 'note' && state.sub.id === note.id) render();
    }
  } finally {
    audioCheckBusy[note.id] = false;
  }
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
    case 'tag-open': {
      state.newTagOpen = true;
      render();
      const input = document.getElementById('new-tag-input');
      if (input) input.focus({ preventScroll: true });
      return;
    }
    case 'tag-add-cancel': {
      state.newTagOpen = false;
      render();
      return;
    }
    case 'tag-add-confirm': {
      const input = document.getElementById('new-tag-input');
      const res = store.addTag(input ? input.value : '');
      if (!res.ok) {
        toast(res.reason || '添加标签失败');
        return;
      }
      state.draft.tag = res.tag;
      store.saveDraft(state.draft);
      state.newTagOpen = false;
      render();
      toast(`已添加标签「${res.tag}」并选中`, 2400);
      return;
    }
    case 'paste-clipboard':
      await pasteFromClipboard();
      return;
    case 'save-note':
      saveDraftAsNote();
      return;
    case 'save-polish':
      await saveAndPolish();
      return;
    case 'toggle-note-rec':
      state.noteRecOpen = !state.noteRecOpen;
      render();
      return;
    case 'voice-start':
      await startVoice();
      return;
    case 'voice-cancel':
      await cancelVoice();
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
    case 'filter-star': {
      state.noteFilter.starredOnly = !state.noteFilter.starredOnly;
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
    case 'note-star': {
      const n = store.getNote(el.dataset.id);
      if (!n) return;
      store.updateNote(n.id, { starred: !n.starred });
      render();
      toast(n.starred ? '已取消星标' : '已加星标，可在「笔记」页用「★ 星标」筛选', 2600);
      return;
    }
    case 'md-preview': {
      const kind = el.dataset.kind;
      const id = el.dataset.id;
      const same = state.mdPreview && state.mdPreview.type === kind && state.mdPreview.id === id;
      state.mdPreview = same ? null : { type: kind, id };
      render();
      return;
    }
    case 'md-preview-close':
      state.mdPreview = null;
      render();
      return;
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
    case 'polish-style': {
      const style = el.dataset.style || 'default';
      if (state.polishStyle === style) return;
      state.polishStyle = style;
      render();
      return;
    }
    case 'ai-edit-start': {
      const n = store.getNote(el.dataset.id);
      if (!n || !n.aiText) return;
      state.aiEdit = { noteId: n.id, text: n.aiText };
      render();
      const ta = document.getElementById('ai-edit');
      if (ta) ta.focus({ preventScroll: true });
      return;
    }
    case 'ai-edit-cancel':
      state.aiEdit = null;
      render();
      return;
    case 'ai-edit-save': {
      const cur = state.aiEdit;
      if (!cur) return;
      const n = store.getNote(cur.noteId);
      if (!n) {
        state.aiEdit = null;
        render();
        return;
      }
      const text = String(cur.text || '').trim();
      if (!text) {
        toast('润色稿不能为空；不想保留可点「取消」');
        return;
      }
      store.updateNote(n.id, { aiText: text });
      state.aiEdit = null;
      render();
      toast('润色稿修改已保存（原始草稿未改动）');
      return;
    }
    case 'ai-restore-prev': {
      const n = store.getNote(el.dataset.id);
      if (!n || !n.aiPrevText) return;
      const curText = n.aiText || '';
      store.updateNote(n.id, { aiText: n.aiPrevText, aiPrevText: curText });
      render();
      toast('已用回上一版（刚才那版也保留着，可再切回）', 3000);
      return;
    }
    case 'memory':
      await runMemory(el.dataset.id);
      return;
    case 'todos':
      await runExtractTodos(el.dataset.id);
      return;
    case 'todo-remind': {
      const id = el.dataset.id;
      const idx = Number(el.dataset.idx);
      const n = store.getNote(id);
      const cands = n && Array.isArray(n.todoCandidates) ? n.todoCandidates.slice() : [];
      const c = cands[idx];
      if (!c) return;
      const due = todoDueDate(c);
      const when = due || todoFallbackDate();
      cands.splice(idx, 1);
      state.todoSel = new Set();
      store.updateNote(id, { todoCandidates: cands });
      setRemind(id, when, { offer: false });
      toast(due ? '已设为提醒：' + formatTime(when) : '未识别到具体时间：已设为 1 小时后，可在「定时提醒」里修改', 3600);
      return;
    }
    case 'todo-dismiss': {
      const id = el.dataset.id;
      const idx = Number(el.dataset.idx);
      const n = store.getNote(id);
      if (!n) return;
      const cands = Array.isArray(n.todoCandidates) ? n.todoCandidates.slice() : [];
      if (!cands[idx]) return;
      cands.splice(idx, 1);
      state.todoSel = new Set();
      store.updateNote(id, { todoCandidates: cands });
      render();
      toast('已忽略这条待办');
      return;
    }
    case 'todo-select-all': {
      const n = store.getNote(el.dataset.id);
      const cands = n && Array.isArray(n.todoCandidates) ? n.todoCandidates : [];
      if (!cands.length) return;
      const all = cands.every((_, i) => state.todoSel.has(i));
      state.todoSel = all ? new Set() : new Set(cands.map((_, i) => i));
      render();
      return;
    }
    case 'todo-batch-remind': {
      const id = el.dataset.id;
      const n = store.getNote(id);
      if (!n) return;
      const cands = Array.isArray(n.todoCandidates) ? n.todoCandidates.slice() : [];
      const idxs = Array.from(state.todoSel).filter((i) => cands[i]).sort((a, b) => a - b);
      if (!idxs.length) {
        toast('请先勾选要处理的待办');
        return;
      }
      const keep = cands.filter((_, i) => !state.todoSel.has(i));
      store.updateNote(id, { todoCandidates: keep });
      let made = 0;
      for (const i of idxs) {
        const c = cands[i];
        const due = todoDueDate(c);
        const when = due || todoFallbackDate();
        const nn = store.addNote({ content: String(c.text || '').trim(), tag: '待办' });
        store.updateNote(nn.id, {
          remindAt: when.toISOString(),
          remindDone: false,
          remindFired: false,
          remindAck: false,
        });
        made++;
      }
      state.todoSel = new Set();
      render();
      toast(`已为 ${made} 条待办分别建立提醒（标签「待办」，有建议时间按建议，否则 1 小时后）`, 4000);
      return;
    }
    case 'todo-batch-ics': {
      const id = el.dataset.id;
      const n = store.getNote(id);
      if (!n) return;
      const cands = Array.isArray(n.todoCandidates) ? n.todoCandidates : [];
      const idxs = Array.from(state.todoSel).filter((i) => cands[i]).sort((a, b) => a - b);
      if (!idxs.length) {
        toast('请先勾选要导出的待办');
        return;
      }
      try {
        const items = idxs.map((i) => {
          const c = cands[i];
          const due = todoDueDate(c);
          const when = due || todoFallbackDate();
          return { id: `${id}-${i}`, text: c.text || '', at: when.toISOString() };
        });
        const ics = buildTodoIcs(items);
        const ok = downloadText(`随心记-待办日历-${dateTag()}.ics`, ics, 'text/calendar;charset=utf-8');
        toast(ok ? `已导出 ${items.length} 条待办到 .ics：在「文件」里打开导入日历，锁屏也会提醒` : '生成失败，请重试', 4600);
      } catch (e) {
        toast('生成待办日历失败：' + (e.message || e), 3600);
      }
      return;
    }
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
    case 'remind-set': {
      const input = document.getElementById('remind-at');
      const d = parseLocalDatetime(input ? input.value : '');
      if (!d) {
        toast('请先选择提醒时间');
        return;
      }
      setRemind(el.dataset.id, d);
      return;
    }
    case 'remind-quick': {
      const id = el.dataset.id;
      let d = null;
      if (el.dataset.min) {
        d = new Date(Date.now() + Number(el.dataset.min) * 60000);
        d.setSeconds(0, 0);
      } else if (el.dataset.tod) {
        const parts = el.dataset.tod.split(':').map(Number);
        d = new Date();
        d.setHours(parts[0] || 0, parts[1] || 0, 0, 0);
        if (el.dataset.day === '1' || d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
      }
      if (d) setRemind(id, d);
      return;
    }
    case 'remind-clear':
      clearRemind(el.dataset.id);
      return;
    case 'remind-done':
      finishRemind(el.dataset.id);
      return;
    case 'remind-ics':
      exportReminderIcs(el.dataset.id);
      return;
    case 'remind-ics-all':
      exportAllRemindersIcs();
      return;
    case 'note-export': {
      const n = store.getNote(el.dataset.id);
      if (!n) return;
      const filename = `随心记-笔记-${stamp(new Date(n.createdAt))}.md`;
      const md = noteToMarkdown(n);
      const res = await saveTextFile(filename, md);
      toast(saveResultTip(res, 'Markdown'), res === 'cancelled' ? 2000 : 3600);
      if (res === 'share-failed' || res === 'failed') showTextPreview('笔记 Markdown 预览', filename, md);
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
      const id = el.dataset.id;
      const removed = store.removeNote(id);
      if (!removed) return;
      state.sub = null;
      state.editingNote = false;
      state.editDraft = null;
      state.alerts = state.alerts.filter((x) => x !== id);
      renderAlert();
      try {
        history.back();
      } catch (e) {
        /* 忽略 */
      }
      render();
      persistUndo('note', removed.note, removed.index, '笔记已删除');
      showUndoBar(
        '笔记已删除 · 刷新后短时间内可撤销（关闭页面后失效）',
        () => {
          store.restoreNote(removed.note, removed.index);
          render();
          toast('已恢复这条笔记', 2400);
        },
        () => {
          store.purgeNoteAudio(removed.note);
        }
      );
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
    case 'min-tpl-apply': {
      const selEl = document.getElementById('min-tpl-select');
      const tpl = store.getMinuteTemplates().find((t) => t.id === (selEl ? selEl.value : ''));
      if (!tpl) {
        toast('请先选择模板');
        return;
      }
      state.minuteForm.attendees = tpl.attendees || '';
      state.minuteForm.topics = (tpl.topics || []).join('\n');
      render();
      toast(`已填充模板「${tpl.name}」的参会人与议题`, 2600);
      return;
    }
    case 'min-tpl-save': {
      const nameEl = document.getElementById('min-tpl-name');
      const name = nameEl ? nameEl.value.trim() : '';
      if (!name) {
        toast('请先填写模板名称');
        return;
      }
      const tpl = store.addMinuteTemplate({
        name,
        attendees: state.minuteForm.attendees,
        topics: splitLines(state.minuteForm.topics),
      });
      render();
      toast(`已保存模板「${tpl.name}」`, 2400);
      return;
    }
    case 'min-tpl-delete': {
      const selEl = document.getElementById('min-tpl-select');
      const tpl = store.getMinuteTemplates().find((t) => t.id === (selEl ? selEl.value : ''));
      if (!tpl) {
        toast('请先选择要删除的模板');
        return;
      }
      const ok = await confirmDialog(`确定删除纪要模板「${tpl.name}」吗？`, '删除');
      if (!ok) return;
      store.deleteMinuteTemplate(tpl.id);
      render();
      toast('模板已删除');
      return;
    }
    case 'min-export-sel': {
      const minutes = sortDesc(store.getMinutes()).filter((m) => state.minuteExportSel.has(m.id));
      if (!minutes.length) {
        toast('请先勾选要导出的纪要');
        return;
      }
      const md = minutes.map(minuteToMarkdown).join('\n');
      const filename = `随心记-会议纪要-${dateTag()}-${stamp().split('-')[1]}.md`;
      const res = await saveTextFile(filename, md);
      toast(saveResultTip(res, `${minutes.length} 条纪要 Markdown`), res === 'cancelled' ? 2000 : 3600);
      if (res === 'share-failed' || res === 'failed') showTextPreview('会议纪要 Markdown 预览', filename, md);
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
      const filename = `随心记-会议纪要-${stamp(new Date(m.createdAt))}.md`;
      const md = minuteToMarkdown(m);
      const res = await saveTextFile(filename, md);
      toast(saveResultTip(res, 'Markdown'), res === 'cancelled' ? 2000 : 3600);
      if (res === 'share-failed' || res === 'failed') showTextPreview('会议纪要 Markdown 预览', filename, md);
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
      const removed = store.removeMinute(el.dataset.id);
      if (!removed) return;
      state.sub = null;
      state.editingMinute = false;
      state.minuteEdit = null;
      try {
        history.back();
      } catch (e) {
        /* 忽略 */
      }
      render();
      persistUndo('minute', removed.minute, removed.index, '纪要已删除');
      showUndoBar('纪要已删除 · 刷新后短时间内可撤销（关闭页面后失效）', () => {
        store.restoreMinute(removed.minute, removed.index);
        render();
        toast('已恢复这条纪要', 2400);
      });
      return;
    }

    // 设置页
    case 'tag-delete': {
      const tag = el.dataset.tag;
      const ok = await confirmDialog(`确定删除自定义标签「${tag}」吗？\n使用这个标签的笔记会改回「随手记」。`, '删除');
      if (!ok) return;
      store.removeTag(tag);
      if (state.noteFilter.tag === tag) state.noteFilter.tag = '全部';
      render();
      toast(`已删除标签「${tag}」`);
      return;
    }
    case 'open-privacy': {
      state.sub = { type: 'privacy' };
      state.mdPreview = null;
      pushHistory();
      render();
      window.scrollTo(0, 0);
      return;
    }
    case 'copy-share-text': {
      const ok = await copyText(shareFriendText());
      toast(ok ? '推荐文案已复制，可直接发给朋友' : '复制失败，请手动复制链接', 3000);
      return;
    }
    case 'test-alarm': {
      unlockAudio();
      startAlarmLoop();
      toast('正在测试响铃 6 秒：听不到请检查 iPhone 侧边静音键和音量', 4200);
      setTimeout(() => {
        if (!state.alerts.length) stopAlarmLoop();
      }, 6000);
      return;
    }
    case 'ask-notify': {
      const perm = await ensureNotify(true);
      if (perm === 'granted') render();
      return;
    }
    case 'export-backup':
      await exportBackup();
      return;
    case 'export-backup-zip':
      await exportBackupZip();
      return;
    case 'import-backup': {
      const input = document.getElementById('backup-file');
      if (input) input.click();
      return;
    }
    case 'check-update': {
      try { sessionStorage.removeItem('sxj_auto_reload'); } catch (e) { /* 忽略 */ }
      const r = await checkRemoteVersion(true);
      if (r === 'latest') toast('当前已是最新版本 v' + APP_VERSION, 2600);
      else if (r === 'error') toast('检查失败，请确认网络后重试', 3000);
      else if (r === 'busy') toast('正在检查，请稍候');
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
  if (isRecBusy() && act !== 'rec-stop' && act !== 'voice-cancel') {
    toast('录音中，请先点「说完了，转文字」或「停止录音」');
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
  } else if (t.id === 'ai-edit') {
    if (state.aiEdit) state.aiEdit.text = t.value;
  } else if (t.id === 'min-time') {
    state.minuteForm.time = t.value;
  } else if (t.id === 'min-att') {
    state.minuteForm.attendees = t.value;
  } else if (t.id === 'min-topics') {
    state.minuteForm.topics = t.value;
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
  if (t.id === 'note-scope') {
    state.noteFilter.scope = t.value || 'all';
    refreshNoteList();
    return;
  }
  if (t.matches && t.matches('input[data-pick-todo]')) {
    const idx = Number(t.dataset.pickTodo);
    if (t.checked) state.todoSel.add(idx);
    else state.todoSel.delete(idx);
    updateTodoBatchUi();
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
    } else if (key === 'theme') {
      applyTheme();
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
  state.aiEdit = null;
  state.editingMinute = false;
  state.minuteEdit = null;
  state.errors = {};
  state.todoSel = new Set();
  state.mdPreview = null;
  state.newTagOpen = false;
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
    state.aiEdit = null;
    state.editingMinute = false;
    state.minuteEdit = null;
    state.todoSel = new Set();
    state.mdPreview = null;
    state.errors = {};
    render();
  }
});

$('#alert-bar').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-alert]');
  if (!btn) return;
  const id = btn.dataset.id;
  const act = btn.dataset.alert;
  if (act === 'open') {
    store.updateNote(id, { remindAck: true });
    state.alerts = state.alerts.filter((x) => x !== id);
    renderAlert();
    if (isRecBusy()) {
      toast('录音中，请先结束录音');
      return;
    }
    state.tab = 'notes';
    openNote(id);
    return;
  }
  if (act === 'snooze') {
    snoozeRemind(id, 10);
    return;
  }
  if (act === 'done') {
    finishRemind(id);
  }
});

// ---------------- 版本自愈 ----------------
let versionBusy = false;
let versionCheckedAt = 0;

async function resetCachesAndReload() {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister().catch(() => {})));
    }
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('sxj-')).map((k) => caches.delete(k)));
    }
  } catch (e) {
    /* 忽略 */
  }
  location.reload();
}

// 返回：'latest' 已是最新 | 'reloaded' 已触发刷新 | 'error' 检查失败 | 'busy' 正在检查 | 'skip' 刚查过
async function checkRemoteVersion(force) {
  if (versionBusy) return 'busy';
  const now = Date.now();
  if (!force && now - versionCheckedAt < 60000) return 'skip';
  versionCheckedAt = now;
  versionBusy = true;
  try {
    const res = await fetch('./version.json?t=' + now, { cache: 'no-store' });
    if (!res.ok) return 'error';
    const data = await res.json();
    const remote = String((data && data.version) || '');
    if (!remote || remote === APP_VERSION) return 'latest';
    // 线上已有新版本而本机仍是旧代码：清掉旧 Service Worker 与缓存后重载
    // 防死循环：5 分钟内自动重载过一次就不再自动重载（手动点「检查更新」会重置）
    const last = Number(sessionStorage.getItem('sxj_auto_reload') || 0);
    if (!force && Date.now() - last < 5 * 60 * 1000) return 'skip';
    sessionStorage.setItem('sxj_auto_reload', String(Date.now()));
    await resetCachesAndReload();
    return 'reloaded';
  } catch (e) {
    return 'error';
  } finally {
    versionBusy = false;
  }
}

// ---------------- 键盘适配 ----------------
/** iOS 键盘弹起时可视区域变矮：算出被键盘占掉的高度写到 --kb，底部标签栏、提示、撤销条一起抬到键盘上方 */
function syncKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const gap = Math.round(window.innerHeight - vv.height - vv.offsetTop);
  const kb = gap > 80 ? gap : 0; // 小于 80px 的多半是浏览器工具栏收缩，忽略
  document.documentElement.style.setProperty('--kb', kb + 'px');
}

// ---------------- 导出预览 / 新手引导 全局事件 ----------------
$('#preview-close').addEventListener('click', hideTextPreview);
$('#preview-mask').addEventListener('click', (e) => {
  if (e.target === $('#preview-mask')) hideTextPreview();
});
$('#preview-copy').addEventListener('click', async () => {
  if (!state.preview) return;
  const ok = await copyText(state.preview.text);
  toast(ok ? '已复制全文，可手动粘贴' : '复制失败，请长按文本框全选复制', 2800);
});
$('#preview-download').addEventListener('click', () => {
  if (!state.preview) return;
  const isJson = /\.json$/i.test(state.preview.filename || '');
  const blob = new Blob([state.preview.text], {
    type: isJson ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8',
  });
  const ok = downloadBlob(state.preview.filename || '随心记-导出.md', blob);
  toast(ok ? '已触发下载；若未自动保存可到「文件 → 下载」查看' : '下载失败，请点「复制全文」手动粘贴', 3000);
});

$('#onboard-mask').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'onboard-prev') {
    state.onboardStep = Math.max(0, state.onboardStep - 1);
    renderOnboarding();
  } else if (btn.id === 'onboard-next') {
    if (state.onboardStep === 0) {
      const input = $('#onboard-key');
      state.onboardKey = input ? input.value : '';
    }
    state.onboardStep = Math.min(2, state.onboardStep + 1);
    renderOnboarding();
  } else if (btn.id === 'onboard-skip') {
    store.markOnboarded();
    const mask = $('#onboard-mask');
    if (mask) mask.classList.add('hidden');
    render();
    toast('已跳过引导，可随时到「设置」填写 API Key', 2800);
  } else if (btn.id === 'onboard-finish') {
    finishOnboarding();
  }
});

// 从 URL 参数接收文本（适配 iOS 快捷指令）：?text=... 或 ?content=...，可选 &tag=待办
function consumeUrlText() {
  try {
    const params = new URLSearchParams(location.search);
    const raw = params.get('text') || params.get('content');
    if (!raw) return false;
    const incoming = String(raw).trim();
    if (!incoming) return false;
    const prev = String(state.draft.content || '').replace(/\s+$/, '');
    state.draft.content = prev ? prev + '\n' + incoming : incoming;
    const tag = params.get('tag');
    if (tag && store.getTags().includes(tag)) state.draft.tag = tag;
    store.saveDraft(state.draft);
    ['text', 'content', 'tag'].forEach((k) => params.delete(k));
    const qs = params.toString();
    try {
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
    } catch (e) {
      /* 忽略 */
    }
    state.tab = 'record';
    return true;
  } catch (e) {
    return false;
  }
}

// ---------------- 启动 ----------------
function init() {
  applyTheme();
  try {
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) {
        mq.addEventListener('change', () => {
          const s = store.getSettings();
          if (((s.ui && s.ui.theme) || 'auto') === 'auto') applyTheme();
        });
      }
    }
  } catch (e) {
    /* 忽略 */
  }
  state.minuteForm = { time: localDatetimeValue(new Date()), attendees: '', topics: '' };
  const fromUrl = consumeUrlText();
  if ('serviceWorker' in navigator) {
    let hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) {
        hadController = true;
        return;
      }
      toast('已更新到新版本，重新打开应用即可生效', 4200);
    });
    navigator.serviceWorker
      .register('./sw.js?v=' + APP_VERSION, { updateViaCache: 'none' })
      .then((reg) => {
        try { reg.update(); } catch (e) { /* 忽略 */ }
      })
      .catch((err) => {
        console.warn('Service Worker 注册失败（需 HTTPS 或 localhost）', err);
      });
  }
  // 联网时确认线上版本；若线上已更新而本机仍跑旧缓存，自动清理并重载
  setTimeout(() => checkRemoteVersion(), 1500);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkRemoteVersion();
  });
  // 第一次触摸屏幕时解锁音频上下文，保证提醒到点时能响铃（iOS 要求先有用户手势）
  document.addEventListener('pointerdown', () => unlockAudio(), { passive: true });
  // 键盘抬升：iOS 键盘弹起后可视区域变矮，把底部标签栏抬到键盘上方，别挡住按钮
  syncKeyboard();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncKeyboard);
    window.visualViewport.addEventListener('scroll', syncKeyboard);
  }
  window.addEventListener('resize', syncKeyboard);
  // 离线提示：离线时记录照常保存，只是润色/转写要等联网
  const offlineTip = () => toast('当前离线：记录照常保存，联网后再润色、转写', 4200);
  window.addEventListener('offline', offlineTip);
  window.addEventListener('online', () => toast('网络已恢复', 2400));
  if (!navigator.onLine) setTimeout(offlineTip, 800);
  // 定时提醒：每 3 秒检查一次，页面切回前台也会立即检查
  reminders.start(() => store.getNotes(), onReminderDue);
  // 关掉 App 期间到点、还没处理的提醒：重新打开时补上（全屏卡片 + 响铃）
  restoreDueAlerts();
  renderAlert();
  render();
  // 刷新/重开后短时间内恢复删除撤销条
  restorePersistedUndo();
  if (!store.isOnboarded()) showOnboarding(true);
  if (fromUrl) setTimeout(() => toast('已从链接导入文字到草稿', 3200), 500);
}

init();
