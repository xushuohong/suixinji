// 大模型接口层：OpenAI 兼容格式（/chat/completions、/audio/transcriptions）
// 所有请求由浏览器直连你在「设置」里填写的服务地址，Key 只保存在本机 localStorage
import { getSettings } from './store.js';

const POLISH_SYSTEM = `你是速记整理助手。用户给你一段在会议或外出时随手写的速记草稿，可能零散、不通顺、不完整。请把它整理成通顺、连贯的文字：
1. 补全残缺的语句，理顺逻辑和先后顺序；
2. 修正错别字、语病和标点；
3. 严格保留原意和全部信息点：不得改变意思，不得增加原文没有的事实、人名、数字、结论，不得删减要点；不确定的地方保留原样，不要编造；
4. 不要添加标题、评论、解释或任何前后缀，只输出整理后的正文。`;

// 润色风格（写给提示词的第 5 条要求；默认不加任何偏好）
const POLISH_STYLES = {
  default: { label: '默认', tip: '' },
  short: {
    label: '精简',
    tip: '风格要求（精简）：在保留全部信息点和原意的前提下压缩篇幅，去掉重复、口水话和铺垫，句子更短更干练；不得删减要点。',
  },
  formal: {
    label: '正式',
    tip: '风格要求（正式）：改成书面、正式的表达，适合汇报、邮件或转述给领导；保持第一人称原意，不增加称谓、称呼或材料里没有的信息。',
  },
  oral: {
    label: '保留口语',
    tip: '风格要求（保留口语）：保留原来的口语风格和说话习惯，只去掉「嗯、啊、那个、就是说」等口头禅、补齐标点、修正明显错别字，不要改成书面腔。',
  },
};

/** 供界面展示的润色风格列表 */
export const POLISH_STYLE_LIST = Object.keys(POLISH_STYLES).map((id) => ({ id, label: POLISH_STYLES[id].label }));

function polishSystem(style) {
  const s = POLISH_STYLES[style] || POLISH_STYLES.default;
  return s.tip ? POLISH_SYSTEM + '\n5. ' + s.tip : POLISH_SYSTEM;
}

const MINUTES_SYSTEM = `你是会议纪要整理助手。请仅依据用户提供的速记笔记与录音转写材料，整理成结构化会议纪要，不得编造材料中没有的事实、人名、数字或时间。
严格只输出一个 JSON 对象，不要输出解释文字，不要使用代码块。格式如下：
{"topics":["议题"],"points":["要点"],"todos":["待办事项"],"conclusions":["结论"]}
要求：
- topics：会议讨论的议题，1~6 条；
- points：各议题下的关键信息与讨论要点，合并重复、理顺语序，每条一句完整的话；
- todos：明确的待办事项，材料中有负责人或期限就一并写出，没有就只写事项；
- conclusions：形成的结论或决定，没有明确结论时输出空数组；
- 每一项都是字符串，不要嵌套对象。`;

const MEMORY_SYSTEM = `你是「对话回忆记录」整理助手。用户在和别人交流时会录音并转成文字，也可能自己写了几句速记。请仅依据给定材料，整理成一份方便日后回忆和向别人复述的记录，不得编造材料里没有的事实、人名、数字、时间或承诺。
直接输出 Markdown 正文，不要代码块，不要额外解释。按下面顺序输出各节（没有内容的节写「材料未提及」或按说明省略）：
## 一句话概要
用一句话说清这次交流的主题和结果。
## 复述版（第一人称）
把这次交流写成一段连贯、自然的第一人称复述，像事后讲给朋友听：保留全部信息，不添油加醋，口语化但通顺。
## 聊了什么
- 按话题分条列出讨论的内容。
## 对方说的
- 对方表达的观点、信息、需求或态度。
## 我说的
- 我表达的观点、承诺或询问。
## 关键信息
- 人名、地点、数字、时间、约定等；没有就写「材料未提及」。
## 待办与约定
- 需要跟进的事和约定；没有就写「材料未提及」。
## 回忆线索
- 材料里含糊、可能听错或没说完的地方，提醒我回忆核对；没有可省略。
要求：
- 录音转写可能有错别字、口语重复、没标说话人，请按上下文合理判断，拿不准的地方明确标出，不要下结论；
- 不要自行推算或补充材料里没说的具体日期、星期、金额、数量：材料说「下周」就写「下周」；
- 口语转书面，去掉「嗯、啊、那个、就是说」等口头禅；
- 难以区分「我说」和「对方说」时，按上下文推断，实在无法区分就统一放进「聊了什么」；
- 全文使用简体中文。`;

const TODOS_SYSTEM = `你是待办抽取助手。用户给你一段笔记（速记原文或润色后的文字），请把其中明确需要去办的事抽成待办清单。
严格只输出一个 JSON 数组，不要输出解释文字，不要使用代码块。格式如下：
[{"text":"待办内容","due":"YYYY-MM-DDTHH:mm"}]
要求：
- 只抽取材料里真实存在、需要去做的动作；没有明确待办时输出 []；
- text 不超过 40 个字，保留材料里写明的人名、对象、地点，不得编造材料里没有的人名、数字或承诺；
- due：只有材料明确提到时间时才填写，按用户给的当前时间换算成 24 小时制的本地时间 YYYY-MM-DDTHH:mm；
- 只提到日期没提到时刻时按当天 09:00；说「周五前」「月底前」这类期限时按那一天 09:00；
- 只给「下周」「过几天」「尽快」这类模糊说法，或完全没提时间时，due 填 ""，不要自己推算日期；
- 最多 8 条。`;

function trimBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

function chatUrl(baseUrl) {
  const b = trimBase(baseUrl);
  if (!b) throw new Error('未填写文本模型的 Base URL，请到「设置」填写');
  return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions';
}

function asrUrl(baseUrl) {
  const b = trimBase(baseUrl);
  if (!b) throw new Error('未填写语音转写的 Base URL，请到「设置」填写');
  return /\/audio\/transcriptions$/.test(b) ? b : b + '/audio/transcriptions';
}

const RETRY_DELAY_MS = 1500;

/** 这些状态码属于服务端临时问题，值得自动重试一次（Key 无效、地址错等不重试） */
function retriableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function httpError(status, msg) {
  if (status === 401) return new Error('接口返回 401：API Key 无效或未填写（' + msg + '）');
  if (status === 404) return new Error('接口返回 404：地址或模型名不正确，请检查 Base URL 与模型名（' + msg + '）');
  if (status === 429) return new Error('接口返回 429：请求过于频繁或额度不足（' + msg + '）');
  return new Error('接口返回 ' + status + '：' + msg);
}

/**
 * 请求 JSON 接口：遇到网络错误、超时、429、5xx 时自动等 1.5 秒重试一次；
 * 401（Key 无效）、404（地址/模型错）等确定性错误不重试，直接抛出。
 */
async function requestJson(url, options = {}, timeoutMs = 90000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    // 重试时最多再等 60 秒，避免“首请求超时 + 重试又超时”把等待拉得过长
    const wait = attempt > 0 ? Math.min(timeoutMs, 60000) : timeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), wait);
    let res = null;
    let err = null;
    try {
      res = await fetch(url, { ...options, signal: ctrl.signal });
    } catch (e) {
      err = e;
    } finally {
      clearTimeout(timer);
    }
    if (err) {
      const aborted = !!(err && err.name === 'AbortError');
      lastErr = aborted
        ? new Error('请求超时，请检查网络后重试')
        : new Error('网络请求失败：请检查网络，或该服务不允许浏览器直连（跨域 CORS）。可改用支持浏览器直连的服务商，或按「部署说明」搭一个转发代理。');
      if (attempt === 0) continue;
      throw lastErr;
    }

    const raw = await res.text();
    if (!res.ok) {
      let msg = raw;
      try {
        const j = JSON.parse(raw);
        msg = (j.error && (j.error.message || j.error)) || j.message || raw;
      } catch (e) {
        /* 非 JSON 错误体，保留原文 */
      }
      msg = String(msg).slice(0, 200);
      if (retriableStatus(res.status) && attempt === 0) {
        lastErr = httpError(res.status, msg);
        continue;
      }
      throw httpError(res.status, msg);
    }
    try {
      return JSON.parse(raw);
    } catch (e) {
      throw new Error('接口返回的内容不是 JSON：' + raw.slice(0, 160));
    }
  }
  throw lastErr || new Error('请求失败，请重试');
}

function textConfig() {
  const c = getSettings().text;
  if (!String(c.apiKey || '').trim()) throw new Error('请先到「设置」填写文本模型的 API Key');
  if (!String(c.model || '').trim()) throw new Error('请先到「设置」填写文本模型名称');
  return { baseUrl: c.baseUrl, apiKey: String(c.apiKey).trim(), model: String(c.model).trim() };
}

function asrConfig() {
  const s = getSettings();
  const reuse = !!(s.asr && s.asr.reuseText);
  const c = reuse ? s.text : s.asr;
  if (!String(c.apiKey || '').trim()) {
    throw new Error(
      reuse
        ? '已勾选“转写沿用文本模型配置”，但文本模型的 API Key 为空，请到「设置」填写'
        : '请先到「设置」填写语音转写的 API Key'
    );
  }
  if (!String(c.model || '').trim()) throw new Error('请先到「设置」填写语音转写模型名称');
  return { baseUrl: c.baseUrl, apiKey: String(c.apiKey).trim(), model: String(c.model).trim() };
}

async function chat(messages, { temperature = 0.3, timeoutMs = 90000 } = {}) {
  const c = textConfig();
  const data = await requestJson(
    chatUrl(c.baseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + c.apiKey,
      },
      body: JSON.stringify({ model: c.model, messages, temperature, stream: false }),
    },
    timeoutMs
  );
  const content =
    data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content || !String(content).trim()) throw new Error('模型没有返回内容，请重试');
  return String(content).trim();
}

/** 本地时间 YYYY-MM-DD HH:mm */
export function formatTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * AI 补齐润色：只整理用户选中的这条笔记的原始草稿，不传 AI 稿，避免反复改写
 * @param {string} content 原始草稿
 * @param {'default'|'short'|'formal'|'oral'} [style] 润色风格（默认只理顺，不改变语气）
 * @returns {Promise<string>} 优化后的正文
 */
export async function polishDraft(content, style = 'default') {
  const text = String(content || '').trim();
  if (!text) throw new Error('这条笔记没有文字内容，无法润色');
  const out = await chat(
    [
      { role: 'system', content: polishSystem(style) },
      { role: 'user', content: '速记草稿：\n' + text },
    ],
    { temperature: 0.25, timeoutMs: 90000 }
  );
  // 个别模型会习惯性加“整理如下：”之类前缀，尽量只保留正文
  return out.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
}

function pickField(obj, keys) {
  for (const k of keys) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, k)) return obj[k];
  }
  return undefined;
}

function toStringArray(v) {
  if (Array.isArray(v)) {
    return v
      .map((x) => {
        if (typeof x === 'string') return x;
        if (x && typeof x === 'object') return x.text || x.content || x.title || x.item || JSON.stringify(x);
        return x === null || x === undefined ? '' : String(x);
      })
      .map((s) => String(s).trim())
      .filter(Boolean);
  }
  if (typeof v === 'string' && v.trim()) {
    return v
      .split(/\n+/)
      .map((s) => s.replace(/^[-*•\d.、)\s]+/, '').trim())
      .filter(Boolean);
  }
  return [];
}

function parseJsonLoose(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const v = JSON.parse(t);
    if (v && typeof v === 'object') return v;
  } catch (e) {
    /* 继续尝试截取 */
  }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const v = JSON.parse(t.slice(start, end + 1));
      if (v && typeof v === 'object') return v;
    } catch (e) {
      /* 解析失败 */
    }
  }
  return null;
}

/** 把一条笔记整理成给模型看的材料文本（原始草稿 + 各段录音转写） */
function noteMaterial(note, index) {
  const lines = [];
  lines.push(`【材料 ${index}｜${note.tag || '笔记'}｜${formatTime(note.createdAt)}】`);
  lines.push('原始速记：');
  lines.push(String(note.content || '').trim() || '（无文字）');
  const recs = Array.isArray(note.recordings) ? note.recordings : [];
  recs.forEach((r, i) => {
    const t = String((r && r.transcript) || '').trim();
    if (t) {
      lines.push(`录音${i + 1}转写：`);
      lines.push(t);
    }
  });
  return lines.join('\n');
}

/**
 * 生成会议纪要
 * @param {Array} notes 选中的笔记（含原始草稿、录音转写）
 * @param {{time:string, attendees:string}} meta 时间与参会人
 * @returns {Promise<{topics:string[], points:string[], todos:string[], conclusions:string[], partial:boolean}>}
 */
export async function generateMinutes(notes, meta) {
  const list = (notes || []).filter(Boolean);
  if (!list.length) throw new Error('请至少勾选一条笔记');
  const material = list.map((n, i) => noteMaterial(n, i + 1)).join('\n\n');
  const topicsHint = meta && Array.isArray(meta.topics) && meta.topics.length
    ? `\n预设议题：\n${meta.topics.map((t, i) => `${i + 1}. ${t}`).join('\n')}`
    : '';
  const userMsg =
    `会议时间：${meta && meta.time ? meta.time : '（未填写）'}\n` +
    `参会人：${meta && meta.attendees ? meta.attendees : '（未填写）'}${topicsHint}\n\n` +
    `速记与录音转写材料：\n\n${material}`;

  const out = await chat(
    [
      { role: 'system', content: MINUTES_SYSTEM },
      { role: 'user', content: userMsg },
    ],
    { temperature: 0.2, timeoutMs: 120000 }
  );

  const obj = parseJsonLoose(out);
  if (!obj) {
    // 模型没有按 JSON 返回：退化为按行整理成“要点”，至少不丢内容
    const lines = out
      .split(/\n+/)
      .map((s) => s.replace(/^[-*•\d.、)\s]+/, '').replace(/\*\*/g, '').trim())
      .filter(Boolean);
    return { topics: [], points: lines.length ? lines : [out], todos: [], conclusions: [], partial: true };
  }

  return {
    topics: toStringArray(pickField(obj, ['topics', '议题'])),
    points: toStringArray(pickField(obj, ['points', '要点'])),
    todos: toStringArray(pickField(obj, ['todos', '待办事项', '待办'])),
    conclusions: toStringArray(pickField(obj, ['conclusions', '结论'])),
    partial: false,
  };
}

function weekdayCn(d) {
  return '日一二三四五六'[d.getDay()];
}

/** 从模型输出里取待办数组（容忍代码块、前后说明文字、外层对象） */
function parseTodoArray(out) {
  let t = String(out || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  let v = null;
  try {
    v = JSON.parse(t);
  } catch (e) {
    const s = t.indexOf('[');
    const e2 = t.lastIndexOf(']');
    if (s !== -1 && e2 > s) {
      try {
        v = JSON.parse(t.slice(s, e2 + 1));
      } catch (err) {
        /* 解析失败 */
      }
    }
  }
  if (!v) return null;
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') {
    const arr = pickField(v, ['todos', 'items', 'list', '待办']);
    if (Array.isArray(arr)) return arr;
  }
  return null;
}

/**
 * 从一段文字里抽取待办（文本模型）
 * @param {string} text 润色稿或原始草稿
 * @returns {Promise<Array<{text:string, due:string}>>} due 为 YYYY-MM-DDTHH:mm 或 ''
 */
export async function extractTodos(text) {
  const src = String(text || '').trim();
  if (!src) throw new Error('这段内容没有文字，无法提取待办');
  const now = new Date();
  const out = await chat(
    [
      { role: 'system', content: TODOS_SYSTEM },
      { role: 'user', content: `当前时间：${formatTime(now)}（星期${weekdayCn(now)}）\n\n笔记内容：\n${src}` },
    ],
    { temperature: 0.1, timeoutMs: 90000 }
  );
  const arr = parseTodoArray(out);
  if (!arr) return [];
  const res = [];
  for (const it of arr) {
    let text = '';
    let due = '';
    if (typeof it === 'string') text = it;
    else if (it && typeof it === 'object') {
      text = String(it.text || it.todo || it.content || it.title || it.item || '').trim();
      due = String(it.due || it.time || it.remindAt || '').trim();
    }
    if (!text) continue;
    res.push({ text: text.slice(0, 80), due });
    if (res.length >= 8) break;
  }
  return res;
}

/**
 * 对话回忆整理：把一条笔记的原始草稿 + 各段录音转写，整理成结构化的回忆记录
 * @param {{content?:string, recordings?:Array, createdAt?:string, tag?:string}} note
 * @returns {Promise<string>} Markdown 正文
 */
export async function organizeMemory(note) {
  const n = note || {};
  const lines = [];
  lines.push(`记录时间：${formatTime(n.createdAt || new Date())}`);
  lines.push('');
  const content = String(n.content || '').trim();
  lines.push('【我随手写的速记】');
  lines.push(content || '（无）');
  const recs = Array.isArray(n.recordings) ? n.recordings : [];
  let idx = 0;
  recs.forEach((r) => {
    const t = String((r && r.transcript) || '').trim();
    if (!t) return;
    idx += 1;
    lines.push('');
    lines.push(`【录音转写 ${idx}】`);
    lines.push(t);
  });
  if (!content && idx === 0) throw new Error('这条笔记既没有文字，也没有录音转写，无法整理');
  const out = await chat(
    [
      { role: 'system', content: MEMORY_SYSTEM },
      { role: 'user', content: lines.join('\n') },
    ],
    { temperature: 0.2, timeoutMs: 150000 }
  );
  return out.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
}

/** 语音输入前预检：转写配置是否已填写（未填会抛出中文提示，避免白说一段话） */
export function assertAsrReady() {
  asrConfig();
}

/**
 * 语音转文字：上传音频到 OpenAI 兼容的 /audio/transcriptions
 * @param {Blob} blob 音频数据
 * @param {string} filename 带扩展名的文件名，如 audio.m4a
 * @returns {Promise<string>}
 */
export async function transcribeAudio(blob, filename) {
  const c = asrConfig();
  const fd = new FormData();
  fd.append('file', blob, filename || 'audio.m4a');
  fd.append('model', c.model);
  const data = await requestJson(
    asrUrl(c.baseUrl),
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + c.apiKey },
      body: fd,
    },
    180000
  );

  let text = '';
  if (typeof data === 'string') text = data;
  else if (data && typeof data.text === 'string') text = data.text;
  else if (data && data.data && typeof data.data.text === 'string') text = data.data.text;
  else if (data && Array.isArray(data.segments)) {
    text = data.segments.map((s) => (s && s.text) || '').join('');
  }
  text = text.trim();
  if (!text) throw new Error('转写接口没有返回文本，请检查转写模型是否支持语音识别');
  return text;
}
