// 本地存储层：文本数据（笔记/纪要/设置/草稿）存 localStorage；音频 Blob 存 IndexedDB
const LS_NOTES = 'sxj_notes_v1';
const LS_MINUTES = 'sxj_minutes_v1';
const LS_SETTINGS = 'sxj_settings_v1';
const LS_DRAFT = 'sxj_draft_v1';
const LS_BACKUP_META = 'sxj_backup_meta_v1';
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
    tag: TAGS.includes(tag) ? tag : '随手记',
    aiText: '',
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
  };
}

export function saveSettings(settings) {
  write(LS_SETTINGS, settings);
}

// ---------- 草稿（记录页输入框，意外刷新/切后台不丢） ----------
export function getDraft() {
  const d = read(LS_DRAFT, null);
  return {
    content: d && typeof d.content === 'string' ? d.content : '',
    tag: d && TAGS.includes(d.tag) ? d.tag : '随手记',
  };
}

export function saveDraft(draft) {
  write(LS_DRAFT, { content: draft.content || '', tag: draft.tag || '随手记' });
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
    settings: {
      text: { baseUrl: s.text.baseUrl, model: s.text.model },
      asr: { reuseText: s.asr.reuseText, baseUrl: s.asr.baseUrl, model: s.asr.model },
    },
  };
}

/** 导入备份（覆盖现有笔记与纪要；保留本机 API Key 与音频） */
export function importBackup(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.notes) || !Array.isArray(obj.minutes)) {
    throw new Error('备份文件格式不正确：缺少 notes / minutes');
  }
  write(LS_NOTES, obj.notes);
  write(LS_MINUTES, obj.minutes);
  if (obj.settings && typeof obj.settings === 'object') {
    const cur = getSettings();
    const next = {
      text: { ...cur.text, ...(obj.settings.text || {}) },
      asr: { ...cur.asr, ...(obj.settings.asr || {}) },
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
