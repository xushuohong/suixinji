// 提醒工具：到期调度、响铃、系统通知、生成 .ics 系统日历事件
//
// 说明：纯前端 PWA 没有后台进程，App 关闭或锁屏后网页无法自己响铃。
// - Reminders 在页面打开时每 3 秒检查一次到期提醒（页面切回前台时也立即检查），配合页面弹条、响铃和系统通知；
// - 想锁屏也能被叫醒：用 buildReminderIcs 生成 .ics 导入 iPhone「日历」，由系统闹钟提醒（可靠）。

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 把提醒时间格式化成人话：今天 14:30 / 明天 09:00 / 12-28 14:30 / 2027-01-05 09:00 */
export function fmtRemind(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOfDay(d) - startOfDay(now)) / 86400000);
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  if (diff === 0) return '今天 ' + hm;
  if (diff === 1) return '明天 ' + hm;
  if (diff === 2) return '后天 ' + hm;
  if (diff === -1) return '昨天 ' + hm;
  if (d.getFullYear() === now.getFullYear()) {
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm;
  }
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm;
}

/** 解析页面里 datetime-local 输入框的值（按本地时间） */
export function parseLocalDatetime(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/** 提醒调度器：轮询笔记的 remindAt / remindDone / remindFired，到期时回调 onDue(note) */
export class Reminders {
  constructor(intervalMs = 3000) {
    this.intervalMs = intervalMs;
    this.timer = null;
    this.getNotes = null;
    this.onDue = null;
    this._onVis = () => {
      if (!document.hidden) this.check();
    };
    this._onFocus = () => this.check();
  }

  start(getNotes, onDue) {
    this.getNotes = getNotes;
    this.onDue = onDue;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.check(), this.intervalMs);
    document.addEventListener('visibilitychange', this._onVis);
    window.addEventListener('focus', this._onFocus);
    this.check();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    document.removeEventListener('visibilitychange', this._onVis);
    window.removeEventListener('focus', this._onFocus);
  }

  check() {
    if (!this.getNotes || !this.onDue) return;
    let notes = [];
    try {
      notes = this.getNotes() || [];
    } catch (e) {
      return;
    }
    const now = Date.now();
    for (const n of notes) {
      if (!n || !n.remindAt || n.remindDone || n.remindFired) continue;
      const t = new Date(n.remindAt).getTime();
      if (isNaN(t) || t > now) continue;
      try {
        this.onDue(n);
      } catch (e) {
        /* 单条提醒失败不影响其它提醒 */
      }
    }
  }
}

// ---------- 响铃（WebAudio，无音频文件依赖；需要用户先点过屏幕才能出声） ----------
let audioCtx = null;

export function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch (e) {
    /* 不支持则静默 */
  }
}

export function playAlarm(repeats = 3) {
  try {
    unlockAudio();
    if (!audioCtx) return;
    const t0 = audioCtx.currentTime + 0.03;
    const tone = (at, freq, dur) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.18, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(at);
      osc.stop(at + dur + 0.03);
    };
    for (let i = 0; i < repeats; i++) {
      const base = t0 + i * 0.8;
      tone(base, 880, 0.15);
      tone(base + 0.2, 660, 0.15);
    }
  } catch (e) {
    /* 忽略：没有声音也还有页面弹条和系统通知 */
  }
}

// ---------- 闹钟式持续响铃（循环，直到用户在提醒卡片上处理） ----------
let alarmTimer = null;

function vibratePattern(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch (e) {
    /* 忽略：iOS Safari 不支持振动 */
  }
}

/** 开始循环响铃：反复响铃 + 尽力震动，直到调用 stopAlarmLoop() */
export function startAlarmLoop() {
  if (alarmTimer) return;
  const ring = () => {
    playAlarm(3);
    vibratePattern([400, 200, 400, 200, 600]);
  };
  ring();
  alarmTimer = setInterval(ring, 2600);
}

export function stopAlarmLoop() {
  if (alarmTimer) {
    clearInterval(alarmTimer);
    alarmTimer = null;
  }
  try {
    if (navigator.vibrate) navigator.vibrate(0);
  } catch (e) {
    /* 忽略 */
  }
}

// ---------- 系统通知（iOS 16.4+ 添加到主屏幕的 PWA 可用；页面在前台或刚切回时触发） ----------
export function systemNotify(title, body, tag) {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return false;
    const n = new Notification(title, {
      body: body || '',
      tag: tag || 'sxj-remind',
      icon: './icons/icon-192.png',
    });
    n.onclick = () => {
      try {
        window.focus();
      } catch (e) {
        /* 忽略 */
      }
      try {
        n.close();
      } catch (e) {
        /* 忽略 */
      }
    };
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- .ics 系统日历事件（带 VALARM 闹钟，锁屏/关闭 App 也能提醒） ----------
function icsEscape(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function icsDate(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** 按 RFC 5545 折行：每行不超过 75 个 UTF-8 字节，续行以空格开头 */
function foldIcsLine(line) {
  let enc;
  try {
    enc = new TextEncoder();
  } catch (e) {
    return line;
  }
  if (enc.encode(line).length <= 75) return line;
  let out = '';
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    const limit = out ? 74 : 75; // 续行开头要加一个空格，占 1 字节
    if (bytes + b > limit) {
      out += cur + '\r\n ';
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  return out + cur;
}

/** 生成单个 VEVENT 的行（合并导出多条提醒 / 待办时复用） */
function eventLines(note, title, prefix = '提醒：') {
  const start = new Date(note && note.remindAt);
  if (isNaN(start.getTime())) throw new Error('没有有效的提醒时间');
  const end = new Date(start.getTime() + 15 * 60000);
  const summary = prefix + (title || '随心记');
  const desc = [String((note.aiText || '')).trim(), String((note.content || '')).trim()]
    .filter(Boolean)
    .join('\n\n') || title || '';
  return [
    'BEGIN:VEVENT',
    'UID:' + (note.id || 'note') + '-remind@suixinji',
    'DTSTAMP:' + icsDate(new Date()),
    'DTSTART:' + icsDate(start),
    'DTEND:' + icsDate(end),
    'SUMMARY:' + icsEscape(summary),
    'DESCRIPTION:' + icsEscape(desc),
    'BEGIN:VALARM',
    'TRIGGER:PT0M',
    'ACTION:DISPLAY',
    'DESCRIPTION:' + icsEscape(summary),
    'END:VALARM',
    'END:VEVENT',
  ];
}

function calendarText(eventLineGroups) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SuiXinJi//Reminder//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...eventLineGroups.flat(),
    'END:VCALENDAR',
  ];
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

/**
 * 生成一条带闹钟的系统日历事件（.ics）
 * @param {{id:string, remindAt:string, content?:string, aiText?:string}} note
 * @param {string} title 提醒标题（一般用润色稿或原文首行）
 */
export function buildReminderIcs(note, title) {
  return calendarText([eventLines(note, title)]);
}

/**
 * 把多条提醒合并进一个 .ics：iPhone 上一次导入即可全部写进系统日历
 * @param {Array} notes 待提醒的笔记（需有有效的 remindAt）
 * @param {(note:any)=>string} titleOf 每条提醒的标题
 */
export function buildRemindersIcs(notes, titleOf) {
  const list = (Array.isArray(notes) ? notes : []).filter(
    (n) => n && n.remindAt && !isNaN(new Date(n.remindAt).getTime())
  );
  if (!list.length) throw new Error('没有可导出的提醒');
  return calendarText(list.map((n) => eventLines(n, titleOf ? titleOf(n) : '')));
}

/**
 * 把多条待办合并成一个 .ics（批量待办导出日历）
 * @param {Array<{id?:string, text:string, at:string}>} items at 为 ISO 时间
 */
export function buildTodoIcs(items) {
  const list = (Array.isArray(items) ? items : []).filter(
    (it) => it && String(it.text || '').trim() && it.at && !isNaN(new Date(it.at).getTime())
  );
  if (!list.length) throw new Error('没有可导出的待办');
  return calendarText(
    list.map((it, i) =>
      eventLines(
        { id: 'todo-' + (it.id || i), remindAt: it.at, content: it.text, aiText: '' },
        String(it.text || '').trim(),
        '待办：'
      )
    )
  );
}
