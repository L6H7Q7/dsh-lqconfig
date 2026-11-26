/**
 * 公共库 —— 会话库的读取、解压、缓存
 *
 * 被 locate.mjs（定位脚本）和 build-index.mjs（生成索引）共用。
 * 只读 ~/.dsh/sessions，绝不改写。
 */

import { zstdDecompressSync } from 'node:zlib';
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
export const SESS_ROOT = join(DSH_HOME, 'sessions');
export const CACHE_FILE = join(HERE, 'cache.json');
const CACHE_VERSION = 3;

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 系统注入的噪音，不算"人说的话" */
const NOISE = [
  /^<system-reminder>/i,
  /^Current runtime context/i,
  /^Time sampled while preparing/i,
  /^<available_skills>/i,
  /^<browser-mcp/i,
  /^\[SCHEDULE REMINDER BATCH\]/i,
  /^This is an automatically generated checkpoint/i,
  /^<task-notification>/i,
  /^\s*$/,
];

/** 解压「多帧拼接的 zstd」。Node 的一次性解压只认第一帧，所以自己扫帧头。 */
export function decodeAllFrames(buf) {
  const parts = [];
  let start = buf.indexOf(MAGIC);
  while (start !== -1) {
    let next = buf.indexOf(MAGIC, start + 4);
    let ok = false;
    while (next !== -1) {
      try {
        parts.push(zstdDecompressSync(buf.subarray(start, next)));
        ok = true;
        break;
      } catch {
        next = buf.indexOf(MAGIC, next + 4);
      }
    }
    if (!ok) {
      try {
        parts.push(zstdDecompressSync(buf.subarray(start)));
      } catch {
        /* 尾部残缺，跳过 */
      }
      break;
    }
    start = next;
  }
  return Buffer.concat(parts);
}

export function userText(o) {
  const d = o.data || {};
  if (typeof d.content === 'string') return d.content;
  if (Array.isArray(d.content)) return d.content.map((x) => x.text || '').join(' ');
  if (typeof d.text === 'string') return d.text;
  const m = d.message || {};
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((x) => x.text || '').join(' ');
  return '';
}

/** 只取正式回复，排除 reasoning（思考过程） */
export function assistantText(o) {
  const msg = (o.data || {}).message || {};
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .filter((x) => x && x.type !== 'reasoning')
    .map((x) => x.text || '')
    .join('');
}

export function toolInfo(o) {
  const d = o.data || {};
  const call = d.call || {};
  const name = d.name || d.tool || d.toolName || call.name || ((d.message || {}).name || '');
  const args = d.arguments || d.args || d.input || call.arguments || {};
  return { name, args };
}

export function isNoise(text) {
  return NOISE.some((r) => r.test(text));
}

/** 扫一个会话文件，抽出「标题 + 你说的话 + 体积指标」 */
function scanFile(file, ws) {
  const st = statSync(file);
  let raw;
  try {
    raw = decodeAllFrames(readFileSync(file));
  } catch {
    return null;
  }
  let title = '';
  let created = 0;
  let cwd = '';
  const userMsgs = [];
  const myMsgs = [];
  let myChars = 0;
  let tools = 0;

  for (const line of raw.toString('utf8').split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'session') {
      created = o.createdAt || 0;
      cwd = o.cwd || '';
    }
    if (o.type === 'session/title' && o.data && o.data.title) title = o.data.title;
    if (o.type === 'assistant/message') {
      const t = assistantText(o).replace(/\s+/g, ' ').trim();
      myChars += t.length;
      // 我的回复也进缓存：否则用户记得的"我让它干的活"搜不到（那词往往只在我说的话里）
      if (t && myMsgs.length < 300) myMsgs.push(t.slice(0, 3000));
    }
    if (o.type === 'tool/call') tools++;
    if (o.type !== 'user/message') continue;
    if (o.data && o.data.isSynthetic) continue;
    const s = userText(o).replace(/\s+/g, ' ').trim();
    if (!s || isNoise(s)) continue;
    if (userMsgs.length < 400) userMsgs.push(s);
  }

  return {
    file,
    ws,
    id: file.split(/[\\/]/).slice(-2)[0],
    title: title || '(无标题)',
    created,
    cwd,
    n: userMsgs.length,
    myChars,
    tools,
    userMsgs,
    myMsgs,
    mtime: st.mtimeMs,
    size: st.size,
  };
}

export function sessionFiles() {
  const out = [];
  if (!existsSync(SESS_ROOT)) return out;
  for (const ws of readdirSync(SESS_ROOT)) {
    const wsDir = join(SESS_ROOT, ws);
    let st;
    try {
      st = statSync(wsDir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    for (const sd of readdirSync(wsDir)) {
      const dir = join(wsDir, sd);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const f = join(dir, 'session.v4.jsonl.zstd');
      if (existsSync(f)) out.push({ file: f, ws });
    }
  }
  return out;
}

/** 读全部会话（带缓存，文件没变就不重新解压） */
export function loadAll(useCache = true) {
  let cache = { version: CACHE_VERSION, entries: {} };
  if (useCache && existsSync(CACHE_FILE)) {
    try {
      const c = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
      if (c.version === CACHE_VERSION) cache = c;
    } catch {
      /* 缓存坏了重建 */
    }
  }
  const list = [];
  let rebuilt = 0;
  for (const { file, ws } of sessionFiles()) {
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    const hit = cache.entries[file];
    if (useCache && hit && hit.mtime === st.mtimeMs && hit.size === st.size) {
      list.push(hit.s);
      continue;
    }
    const s = scanFile(file, ws);
    if (!s) continue;
    cache.entries[file] = { mtime: st.mtimeMs, size: st.size, s };
    list.push(s);
    rebuilt++;
  }
  if (rebuilt > 0) {
    try {
      mkdirSync(HERE, { recursive: true });
      writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf8');
    } catch {
      /* 写不进不影响使用 */
    }
  }
  return list;
}

/** 读取某个会话的完整事件流（供导出原文用） */
export function readEvents(file) {
  const raw = decodeAllFrames(readFileSync(file));
  const events = [];
  for (const l of raw.toString('utf8').split('\n')) {
    if (!l) continue;
    try {
      events.push(JSON.parse(l));
    } catch {
      /* 跳过坏行 */
    }
  }
  return events;
}

/* ---------- 输出美化：中文按两格算 ---------- */
export function vwidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    w += /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  }
  return w;
}
export function padEnd(s, n) {
  s = String(s);
  return s + ' '.repeat(Math.max(0, n - vwidth(s)));
}
export function fmtDate(ts) {
  if (!ts) return '????-??-??';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
export function shortId(s) {
  return String(s).replace(/^session-/, '');
}
