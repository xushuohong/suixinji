// 本地存储层：文本数据（笔记/纪要/设置/草稿）存 localStorage；音频 Blob 存 IndexedDB
const LS_NOTES = 'sxj_notes_v1';
const LS_MINUTES = 'sxj_minutes_v1';
const LS_SETTINGS = 'sxj_settings_v1';
const LS_DRAFT = 'sxj_draft_v1';
const LS_BACKUP_META = 'sxj_backup_meta_v1';
const LS_TAGS = 'sxj_tags_v1';
const LS_UNDO = 'sxj_undo_v1';
const LS_MINUTE_TPL = 'sxj_minute_tpl_v1';
const LS_ONBOARD = 'sxj_onboard_v1';
const DB_NAME = 'sxj_audio_v1';
const DB_STORE = 'audio';

export const TAGS = ['会议', '待办', '随手记'];

export const DEFAULT_SETTINGS = {
  text: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
  },
  asr: {
    reuseText: false,
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'FunAudioLLM/SenseVoiceSmall',
  },
  privacy: {
    confirmKey: false,
  },
  ui: {
    theme: 'light',
  },
};

export function uid(prefix = 'id') {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const val = JSON.parse(raw);
    return val === null || val === undefined ? fallback : val;
  } catch (e) {
    console.warn('读取本地数据失败', key, e);
    return fallback;
  }
}

function write(key, val) {
  localStorage.setItem(key, JSON.stringify(val));
}

// ---------- 标签（默认 3 个 + 自定义） ----------
function cleanTagName(name) {
  return String(name === null || name === undefined ? '' : name).trim().slice(0, 12);
}

/** 自定义标签列表（不含默认标签） */
export function getCustomTags() {
  const list = read(LS_TAGS, []);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const t = cleanTagName(raw);
    if (!t || t === '全部' || TAGS.includes(t) || out.includes(t)) continue;
    out.push(t);
  }
  return out;
}

/** 全部可用标签：默认标签在前，自定义在后 */
export function getTags() {
  return [...TAGS, ...getCustomTags()];
}

/** 新增自定义标签；已存在或名称不合法时返回原因 */
export function addTag(name) {
  const t = cleanTagName(name);
  if (!t) return { ok: false, reason: '标签名不能为空' };
  if (t === '全部') return { ok: false, reason: '「全部」是筛选按钮，不能作为标签名' };
  if (getTags().includes(t)) return { ok: false, reason: '这个标签已经存在了' };
  write(LS_TAGS, [...getCustomTags(), t]);
  return { ok: true, tag: t };
}

/** 删除自定义标签：用了该标签的笔记与草稿自动改回「随手记」 */
export function removeTag(name) {
  const custom = getCustomTags();
  if (!custom.includes(name)) return false;
  write(LS_TAGS, custom.filter((t) => t !== name));
  const notes = getNotes();
  let changed = false;
  notes.forEach((n) => {
    if (n && n.tag === name) {
      n.tag = '随手记';
      changed = true;
    }
  });
  if (changed) saveNotes(notes);
  const d = getDraft();
  if (d.tag === name) saveDraft({ ...d, tag: '随手记' });
  return true;
}

// ---------- 笔记 ----------
export function getNotes() {
  const list = read(LS_NOTES, []);
  return Array.isArray(list) ? list : [];
}

export function saveNotes(notes) {
  write(LS_NOTES, notes);
}

export function getNote(id) {
  return getNotes().find((n) => n.id === id) || null;
}

export function addNote({ content = '', tag = '随手记', recordings = [] } = {}) {
  const now = new Date().toISOString();
  const note = {
    id: uid('n'),
    content,
    tag: getTags().includes(tag) ? tag : '随手记',
    aiText: '',
    starred: false,
    recordings,
    remindAt: null, // 定时提醒时间（ISO 字符串）；null 表示未设置
    remindDone: false,
    remindFired: false,
    createdAt: now,
    updatedAt: now,
  };
  const notes = getNotes();
  notes.unshift(note);
  saveNotes(notes);
  return note;
}

export function updateNote(id, patch) {
  const notes = getNotes();
  const idx = notes.findIndex((n) => n.id === id);
  if (idx === -1) return null;
  const updated = { ...notes[idx], ...patch, id, updatedAt: new Date().toISOString() };
  notes[idx] = updated;
  saveNotes(notes);
  return updated;
}

/** 删除笔记，并清理它名下的录音音频文件 */
export function deleteNote(id) {
  const notes = getNotes();
  const target = notes.find((n) => n.id === id);
  if (!target) return;
  saveNotes(notes.filter((n) => n.id !== id));
  purgeNoteAudio(target);
}

/** 只把笔记从列表移除、先不删录音（删除后可撤销用）；返回 { note, index } */
export function removeNote(id) {
  const notes = getNotes();
  const index = notes.findIndex((n) => n.id === id);
  if (index === -1) return null;
  const note = notes[index];
  saveNotes(notes.filter((n) => n.id !== id));
  return { note, index };
}

/** 把笔记按原来的位置放回列表（撤销删除） */
export function restoreNote(note, index = 0) {
  if (!note || !note.id) return false;
  const notes = getNotes();
  if (notes.some((n) => n.id === note.id)) return true;
  const at = Math.max(0, Math.min(Number(index) || 0, notes.length));
  notes.splice(at, 0, note);
  saveNotes(notes);
  return true;
}

/** 删除一条笔记名下的录音音频文件（撤销窗口结束后再调用） */
export function purgeNoteAudio(note) {
  if (!note) return;
  const recs = Array.isArray(note.recordings) ? note.recordings : [];
  recs.forEach((r) => {
    if (r && r.id) deleteAudio(r.id).catch(() => {});
  });
}

// ---------- 会议纪要 ----------
export function getMinutes() {
  const list = read(LS_MINUTES, []);
  return Array.isArray(list) ? list : [];
}

export function saveMinutes(list) {
  write(LS_MINUTES, list);
}

export function getMinute(id) {
  return getMinutes().find((m) => m.id === id) || null;
}

export function addMinute(minute) {
  const list = getMinutes();
  list.unshift(minute);
  saveMinutes(list);
  return minute;
}

export function updateMinute(id, patch) {
  const list = getMinutes();
  const idx = list.findIndex((m) => m.id === id);
  if (idx === -1) return null;
  const updated = { ...list[idx], ...patch, id, updatedAt: new Date().toISOString() };
  list[idx] = updated;
  saveMinutes(list);
  return updated;
}

export function deleteMinute(id) {
  saveMinutes(getMinutes().filter((m) => m.id !== id));
}

/** 把纪要移除（可撤销用）；返回 { minute, index } */
export function removeMinute(id) {
  const list = getMinutes();
  const index = list.findIndex((m) => m.id === id);
  if (index === -1) return null;
  const minute = list[index];
  saveMinutes(list.filter((m) => m.id !== id));
  return { minute, index };
}

/** 把纪要按原来的位置放回列表（撤销删除） */
export function restoreMinute(minute, index = 0) {
  if (!minute || !minute.id) return false;
  const list = getMinutes();
  if (list.some((m) => m.id === minute.id)) return true;
  const at = Math.max(0, Math.min(Number(index) || 0, list.length));
  list.splice(at, 0, minute);
  saveMinutes(list);
  return true;
}

// ---------- 设置 ----------
export function getSettings() {
  const s = read(LS_SETTINGS, {});
  return {
    text: { ...DEFAULT_SETTINGS.text, ...(s && typeof s.text === 'object' ? s.text : {}) },
    asr: { ...DEFAULT_SETTINGS.asr, ...(s && typeof s.asr === 'object' ? s.asr : {}) },
    privacy: { ...DEFAULT_SETTINGS.privacy, ...(s && typeof s.privacy === 'object' ? s.privacy : {}) },
    ui: { ...DEFAULT_SETTINGS.ui, ...(s && typeof s.ui === 'object' ? s.ui : {}) },
  };
}

export function saveSettings(settings) {
  write(LS_SETTINGS, settings);
}

// ---------- 会议纪要模板（多套参会人 + 议题） ----------
export function getMinuteTemplates() {
  const list = read(LS_MINUTE_TPL, []);
  return Array.isArray(list) ? list.filter((t) => t && typeof t === 'object' && t.id) : [];
}

export function saveMinuteTemplates(list) {
  write(LS_MINUTE_TPL, Array.isArray(list) ? list : []);
}

export function addMinuteTemplate({ name = '', attendees = '', topics = [] } = {}) {
  const list = getMinuteTemplates();
  const tpl = {
    id: uid('tpl'),
    name: String(name || '').trim().slice(0, 20) || '未命名模板',
    attendees: String(attendees || '').trim(),
    topics: Array.isArray(topics) ? topics.map((x) => String(x).trim()).filter(Boolean) : splitTopicLines(topics),
    createdAt: new Date().toISOString(),
  };
  list.push(tpl);
  saveMinuteTemplates(list);
  return tpl;
}

export function deleteMinuteTemplate(id) {
  saveMinuteTemplates(getMinuteTemplates().filter((t) => t.id !== id));
}

function splitTopicLines(v) {
  return String(v || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------- 撤销记录（短暂持久化：刷新后短时间内仍可撤销） ----------
export function getUndo() {
  const u = read(LS_UNDO, null);
  if (!u || typeof u !== 'object') return null;
  return u;
}

export function saveUndo(entry) {
  if (!entry) return;
  write(LS_UNDO, entry);
}

export function clearUndo() {
  try {
    localStorage.removeItem(LS_UNDO);
  } catch (e) {
    /* 忽略 */
  }
}

// ---------- 首次引导标记 ----------
export function isOnboarded() {
  try {
    return localStorage.getItem(LS_ONBOARD) === '1';
  } catch (e) {
    return true;
  }
}

export function markOnboarded() {
  try {
    localStorage.setItem(LS_ONBOARD, '1');
  } catch (e) {
    /* 忽略 */
  }
}

// ---------- 草稿（记录页输入框，意外刷新/切后台不丢） ----------
export function getDraft() {
  const d = read(LS_DRAFT, null);
  const tags = getTags();
  return {
    content: d && typeof d.content === 'string' ? d.content : '',
    tag: d && tags.includes(d.tag) ? d.tag : '随手记',
  };
}

export function saveDraft(draft) {
  const tags = getTags();
  write(LS_DRAFT, { content: draft.content || '', tag: tags.includes(draft.tag) ? draft.tag : '随手记' });
}

// ---------- 备份记录 ----------
/** 上次导出备份的时间（ISO 字符串）；从未导出过返回 '' */
export function getBackupMeta() {
  const m = read(LS_BACKUP_META, {});
  return {
    lastBackupAt: m && typeof m.lastBackupAt === 'string' ? m.lastBackupAt : '',
  };
}

/** 记录一次成功的备份导出 */
export function markBackupDone(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at);
  if (isNaN(d.getTime())) return;
  write(LS_BACKUP_META, { lastBackupAt: d.toISOString() });
}

// ---------- 备份 ----------
/** 生成全部文本数据的备份对象（不含音频文件与 API Key） */
export function buildBackup() {
  const s = getSettings();
  return {
    app: '个人随心记',
    schema: 1,
    exportedAt: new Date().toISOString(),
    notes: getNotes(),
    minutes: getMinutes(),
    tags: getCustomTags(),
    minuteTemplates: getMinuteTemplates(),
    settings: {
      text: { baseUrl: s.text.baseUrl, model: s.text.model },
      asr: { reuseText: s.asr.reuseText, baseUrl: s.asr.baseUrl, model: s.asr.model },
      ui: { theme: s.ui.theme },
    },
  };
}

/** 导入前校验备份内容；不修改任何本地数据（纯校验，便于失败时保持现状） */
export function validateBackup(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: '备份内容不是有效的对象' };
  }
  if (!Array.isArray(obj.notes)) return { ok: false, error: '备份缺少笔记列表（notes）' };
  if (!Array.isArray(obj.minutes)) return { ok: false, error: '备份缺少纪要列表（minutes）' };
  for (let i = 0; i < obj.notes.length; i++) {
    const n = obj.notes[i];
    if (!n || typeof n !== 'object' || typeof n.id !== 'string' || !n.id) {
      return { ok: false, error: `第 ${i + 1} 条笔记格式不正确（缺少 id）` };
    }
    if (n.content !== undefined && typeof n.content !== 'string') {
      return { ok: false, error: `第 ${i + 1} 条笔记的正文格式不正确` };
    }
    if (n.recordings !== undefined && !Array.isArray(n.recordings)) {
      return { ok: false, error: `第 ${i + 1} 条笔记的录音列表格式不正确` };
    }
    if (Array.isArray(n.recordings)) {
      for (const r of n.recordings) {
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) {
          return { ok: false, error: `第 ${i + 1} 条笔记里有录音缺少 id` };
        }
      }
    }
  }
  for (let i = 0; i < obj.minutes.length; i++) {
    const m = obj.minutes[i];
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) {
      return { ok: false, error: `第 ${i + 1} 条纪要格式不正确（缺少 id）` };
    }
  }
  if (obj.tags !== undefined && !Array.isArray(obj.tags)) {
    return { ok: false, error: '备份里的标签列表格式不正确' };
  }
  if (obj.minuteTemplates !== undefined && !Array.isArray(obj.minuteTemplates)) {
    return { ok: false, error: '备份里的纪要模板格式不正确' };
  }
  return { ok: true, noteCount: obj.notes.length, minuteCount: obj.minutes.length };
}

/**
 * 导入备份：先校验，校验失败直接抛错且不改动现有数据。
 * @param {object} obj 备份对象
 * @param {{mode?: 'overwrite'|'append'}} [opts] 默认覆盖；append 保留现有笔记/纪要并追加
 */
export function importBackup(obj, opts = {}) {
  const v = validateBackup(obj);
  if (!v.ok) throw new Error('备份文件校验失败：' + v.error);
  const mode = opts && opts.mode === 'append' ? 'append' : 'overwrite';
  if (mode === 'append') {
    write(LS_NOTES, [...getNotes(), ...obj.notes]);
    write(LS_MINUTES, [...getMinutes(), ...obj.minutes]);
    if (Array.isArray(obj.tags)) {
      const merged = [...getCustomTags()];
      obj.tags.forEach((t) => {
        const name = cleanTagName(t);
        if (name && name !== '全部' && !TAGS.includes(name) && !merged.includes(name)) merged.push(name);
      });
      write(LS_TAGS, merged);
    }
    if (Array.isArray(obj.minuteTemplates)) {
      const cur = getMinuteTemplates();
      const ids = new Set(cur.map((t) => t.id));
      const add = obj.minuteTemplates.filter((t) => t && typeof t === 'object' && t.id && !ids.has(t.id));
      saveMinuteTemplates([...cur, ...add]);
    }
    return;
  }
  write(LS_NOTES, obj.notes);
  write(LS_MINUTES, obj.minutes);
  if (Array.isArray(obj.tags)) {
    const custom = [];
    obj.tags.forEach((t) => {
      const name = cleanTagName(t);
      if (name && name !== '全部' && !TAGS.includes(name) && !custom.includes(name)) custom.push(name);
    });
    write(LS_TAGS, custom);
  }
  if (Array.isArray(obj.minuteTemplates)) {
    saveMinuteTemplates(obj.minuteTemplates.filter((t) => t && typeof t === 'object' && t.id));
  }
  if (obj.settings && typeof obj.settings === 'object') {
    const cur = getSettings();
    const next = {
      text: { ...cur.text, ...(obj.settings.text || {}) },
      asr: { ...cur.asr, ...(obj.settings.asr || {}) },
      privacy: cur.privacy,
      ui: { ...cur.ui, ...(obj.settings.ui || {}) },
    };
    saveSettings(next);
  }
}

/** 清空全部笔记、纪要、草稿与录音（保留设置和 API Key） */
export async function clearAllData() {
  localStorage.removeItem(LS_NOTES);
  localStorage.removeItem(LS_MINUTES);
  localStorage.removeItem(LS_DRAFT);
  localStorage.removeItem(LS_BACKUP_META);
  localStorage.removeItem(LS_UNDO);
  await clearAudio().catch(() => {});
}

// ---------- 音频（IndexedDB） ----------
let dbPromise = null;

function openDB() {
  if (!('indexedDB' in window)) {
    return Promise.reject(new Error('当前浏览器不支持 IndexedDB，无法保存录音'));
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('打开音频数据库失败'));
    });
  }
  return dbPromise;
}

async function withStore(mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode);
    const store = tx.objectStore(DB_STORE);
    let result;
    const req = fn(store);
    if (req) {
      req.onsuccess = () => {
        result = req.result;
      };
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('音频数据库操作失败'));
    tx.onabort = () => reject(tx.error || new Error('音频数据库操作被中止（可能空间不足）'));
  });
}

/** 保存一段录音：{ id, blob, mime, name, duration, size, createdAt } */
export async function putAudio(record) {
  await withStore('readwrite', (store) => store.put(record));
}

export async function getAudio(id) {
  const rec = await withStore('readonly', (store) => store.get(id));
  return rec || null;
}

export async function deleteAudio(id) {
  await withStore('readwrite', (store) => store.delete(id));
}

export async function clearAudio() {
  await withStore('readwrite', (store) => store.clear());
}

export async function getAllAudioMeta() {
  const all = await withStore('readonly', (store) => store.getAll());
  return (all || []).map((r) => ({ id: r.id, size: r.size || (r.blob ? r.blob.size : 0) }));
}
