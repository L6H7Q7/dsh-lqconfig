/**
 * dsh-lqconfig —— 代理模块（宿主侧）
 *
 * 官方 mihomo 内核 + 机场订阅，给 DSH 一个「按需启动」的本地代理：
 *   - 订阅由本模块拉取解析，节点写到 proxy-data/providers/zhuiyun.yaml
 *   - 偏好是有序地区数组，如 ["日本","新加坡"]：先在日本里挑延迟最低的，
 *     日本全挂才去新加坡；数组为空时在全部节点里挑最低延迟
 *   - 内核懒启动，只在 ensure 时拉起，stop 时杀掉
 *
 * 文件：
 *   bin/mihomo.exe              官方内核
 *   proxy-data/config.yaml      生成的 mihomo 配置
 *   proxy-data/providers/…      订阅解析后的节点（yaml 块列表）
 *   proxy.json                  链接、开关、偏好、端口
 */
import { promises as fs, existsSync, readFileSync, rmSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, 'bin', 'mihomo.exe');
const DATA = path.join(HERE, 'proxy-data');
const CONFIG = path.join(DATA, 'config.yaml');
const PROVIDER = path.join(DATA, 'providers', 'zhuiyun.yaml');
const PID_FILE = path.join(DATA, 'mihomo.pid');
const GEO_DATA_SRC = path.join(HERE, 'bin', 'geoip.metadb');
const GEO_DATA_DST = path.join(DATA, 'geoip.metadb');
const LAST_PICK = path.join(DATA, 'last-pick.json');
const LAST_RESOLVE = path.join(DATA, 'last-resolve.json');
const SETTINGS = path.join(HERE, 'proxy.json');

const UA = 'clash-verge/v2.5.5';
const GROUP = '代理';

/**
 * 机场兼容块：新增机场只往这里加一项，解析/地区识别共用同一套引擎，
 * 各机场独有的差异（过滤策略）写在各自的 profile 里。
 *   zhuiyun —— 追云机场：yaml 块列表 - name: "新加坡 01【vip1】[A]"（原有行为，保持不变）
 *   kunlun  —— 昆仑云机场：flow 单行 - { name: '🇯🇵KL·日本|东京03', server: ... }
 * 另有虚拟类型 auto（不在本表里）：解析时取各规则结果的并集（节点最全），
 * 选节点时对最快的几个候选真实访问 YouTube 验证可达性，通过才采用；
 * 验证结果记到 last-pick.json（verified），面板据此显示「YouTube 已验证」。
 */
const AIRPORTS = {
  zhuiyun: { label: '追云机场', filter: (entries) => entries },
  kunlun: {
    label: '昆仑云机场',
    // 昆仑云订阅里混着「📡 有异常请重启网络」这类没有地区名的提示节点：
    // 偏好模式下永远选不到，只会污染节点列表，按机场类型滤掉。
    filter: (entries) => entries.filter((entry) => regionOf(entry.name) !== ''),
  },
};
const AUTO_AIRPORT = 'auto';
const AUTO_LABEL = '自动（真实站验证）';

/** 自动模式的真实可达验证：目标站与分级超时 */
const VERIFY_TARGET = 'https://www.youtube.com/generate_204';
/** 测速已经证明很快的节点：5 秒足够，第一次失败隔一会儿再试一次 */
const VERIFY_TIMEOUT_FAST_MS = 5000;
/** 测速没出结果的节点（可能只是抖动）：给足 10 秒兜底，只试一次 */
const VERIFY_TIMEOUT_SLOW_MS = 10000;
/** 每个偏好地区：先验证几个「测速有结果」的节点，全失败后再验证几个「没测出结果」的节点 */
const VERIFY_ALIVE_PER_REGION = 2;
const VERIFY_DEAD_PER_REGION = 2;
/** 失败重试间隔：第一次真实访问失败后隔一会儿再给一次机会 */
const VERIFY_RETRY_DELAY_MS = 1200;
/** 单个地区的验证总预算，只防极端情况死循环；正常远低于此值 */
const REGION_VERIFY_BUDGET_MS = 80000;

/** 地区词表：匹配时按长度倒序，保证「印度尼西亚」先于「印度」命中 */
const REGION_WORDS = [
  '日本', '新加坡', '香港', '台湾', '韩国', '美国', '英国', '德国', '法国',
  '荷兰', '加拿大', '澳大利亚', '泰国', '越南', '马来西亚', '印度尼西亚', '菲律宾',
  '印度', '俄罗斯', '土耳其', '阿联酋', '迪拜', '巴西', '阿根廷', '南非',
  '意大利', '西班牙', '瑞士', '瑞典', '波兰', '乌克兰', '柬埔寨', '缅甸', '蒙古',
  '哈萨克斯坦', '澳门',
];
const REGION_MATCH_ORDER = [...REGION_WORDS].sort((a, b) => b.length - a.length);

/** 面板偏好按钮的固定地区清单（顺序即展示顺序） */
const COMMON_REGION_ORDER = [
  '香港', '澳门', '台湾', '新加坡', '日本', '美国', '英国', '韩国', '德国', '荷兰', '土耳其',
];

const DEFAULTS = {
  enabled: false,
  url: '',
  regions: [],
  port: 7910,
  apiPort: 9099,
  secret: 'dsh-lqconfig',
  refreshMinutes: 360,
  airport: AUTO_AIRPORT,
  warmupSeconds: 8,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalize(value) {
  const input = value && typeof value === 'object' ? value : {};
  const regions = Array.isArray(input.regions)
    ? input.regions.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
    : [];
  return {
    enabled: input.enabled === true,
    url: typeof input.url === 'string' ? input.url.trim() : '',
    regions: [...new Set(regions)],
    port: Number.isInteger(input.port) && input.port > 0 ? input.port : DEFAULTS.port,
    apiPort: Number.isInteger(input.apiPort) && input.apiPort > 0 ? input.apiPort : DEFAULTS.apiPort,
    secret: typeof input.secret === 'string' && input.secret ? input.secret : DEFAULTS.secret,
    refreshMinutes: Number.isInteger(input.refreshMinutes) && input.refreshMinutes > 0
      ? input.refreshMinutes : DEFAULTS.refreshMinutes,
    airport: AUTO_AIRPORT,
    warmupSeconds: Number.isInteger(input.warmupSeconds) && input.warmupSeconds >= 0 && input.warmupSeconds <= 600
      ? input.warmupSeconds : DEFAULTS.warmupSeconds,
  };
}

export async function readSettings() {
  try {
    const text = await fs.readFile(SETTINGS, 'utf8');
    return normalize(JSON.parse(text.replace(/^\uFEFF/, '')));
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULTS };
    throw error;
  }
}

export async function writeSettings(patch) {
  const current = await readSettings();
  const next = normalize({ ...current, ...patch });
  if (next.enabled && !next.url) throw new Error('机场链接为空，无法开启代理');
  await fs.mkdir(path.dirname(SETTINGS), { recursive: true });
  await fs.writeFile(SETTINGS, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

/* ---------------- 订阅拉取与解析 ---------------- */

async function fetchSubscription(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('订阅拉取失败：HTTP ' + response.status);
  return await response.text();
}

/** 从 proxies: 之后的 "[" 起做括号配对，返回 JSON 文本（跳过字符串内的括号） */
function extractJsonArray(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return 'null';
  return JSON.stringify(value);
}

function blockFromObject(item) {
  const entries = Object.entries(item);
  const lines = [];
  entries.forEach(([key, value], index) => {
    lines.push((index === 0 ? '  - ' : '    ') + key + ': ' + yamlScalar(value));
  });
  return lines;
}

/** 块里的 name，兼容三种写法：
 *    "  - name: \"新加坡 01【vip1】[A]\""（yaml 块）
 *    "    - { name: '🇯🇵KL·日本|东京03', server: ... }"（flow 单行，昆仑云）
 *    "    - { name: 🇺🇸KL·美国|凤凰城1, ... }"（flow 无引号）
 */
function nameOfBlock(block) {
  const hit = block.find((line) => /name:\s*/.test(line));
  if (!hit) return '';
  const single = hit.match(/name:\s*'([^']*)'/);
  if (single) return single[1].trim();
  const double = hit.match(/name:\s*"([^"]*)"/);
  if (double) return double[1].trim();
  const plain = hit.match(/name:\s*([^,}\n]+)/);
  return plain ? plain[1].trim().replace(/^['"]|['"]$/g, '') : '';
}

/** 返回 [{ name, lines }]，支持行内 JSON 数组和 yaml 块列表两种订阅格式 */
export function parseProxyEntries(text) {
  const marker = text.search(/^proxies:\s*/m);
  if (marker < 0) return [];
  const afterMarker = text.indexOf(':', marker) + 1;
  const rest = text.slice(afterMarker);
  const bracket = rest.indexOf('[');

  if (bracket >= 0 && rest.slice(0, bracket).trim() === '') {
    const json = extractJsonArray(text, afterMarker + bracket);
    if (!json) return [];
    let list;
    try { list = JSON.parse(json); } catch { return []; }
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && typeof item === 'object' && typeof item.name === 'string')
      .map((item) => ({ name: item.name, lines: blockFromObject(item) }));
  }

  // yaml 块列表
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^proxies:\s*$/.test(line.trim()));
  if (start < 0) return [];
  const blocks = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[A-Za-z_]/.test(line)) break;
    if (/^\s*- /.test(line)) {
      if (current) blocks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current);
  return blocks
    .map((block) => block.filter((line) => line.trim() !== ''))
    .filter((block) => block.length > 0)
    .map((block) => ({ name: nameOfBlock(block), lines: block }));
}

/** 流量/到期这类信息条目不是节点 */
export function isInfoNode(name) {
  if (!name) return true;
  if (/[:：]/.test(name)) return true;
  return /(剩余|到期|流量|套餐|重置|官网|防失联|客服|公告|邀请|购买)/.test(name);
}

/**
 * 地区名：优先按地区词表从整个名字里找（同时兼容
 *   追云「日本02【vip1】[A]」与昆仑云「🇯🇵KL·日本|东京03」），
 * 找不到才退回旧逻辑（去【】[]、取首段汉字）。
 */
export function regionOf(name) {
  const text = String(name || '');
  for (const word of REGION_MATCH_ORDER) {
    if (text.includes(word)) return word;
  }
  const cleaned = text
    .replace(/【[^】]*】/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .trim();
  const head = cleaned.split(/\s+/)[0] || cleaned;
  return head.replace(/\d+$/, '').replace(/[^\u4e00-\u9fa5A-Za-z]/g, '');
}

/** 面板偏好候选：固定常用地区清单，不依赖订阅内容（机场有就用，没有就跳过） */
export function commonRegions() {
  return [...COMMON_REGION_ORDER];
}

/** 面板「机场类型」下拉的数据源：机场解析规则已统一，只保留「自动」一项 */
export function airportList() {
  return [{ id: AUTO_AIRPORT, label: AUTO_LABEL }];
}

/** 套用某条机场规则的过滤策略 */
function applyAirportFilter(id, entries) {
  const profile = AIRPORTS[id];
  return profile ? profile.filter(entries) : entries;
}

/**
 * 解析订阅文本并套用机场规则，返回 { entries, resolved }。
 *   - 指定机场：只套该机场的过滤，resolved 就是它自己；
 *   - 自动：对每条规则都解析一遍取并集（漏掉的提示节点由选节点阶段剔除），
 *     真正决定「能不能用」的是选节点时的真实网站验证，resolved 固定为 'auto'。
 */
export function resolveEntries(text, airport) {
  const base = parseProxyEntries(text).filter((entry) => !isInfoNode(entry.name));
  if (airport !== AUTO_AIRPORT) {
    return { entries: applyAirportFilter(airport, base), resolved: AIRPORTS[airport] ? airport : null };
  }
  const seen = new Set();
  const entries = [];
  for (const id of Object.keys(AIRPORTS)) {
    for (const entry of applyAirportFilter(id, base)) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      entries.push(entry);
    }
  }
  return { entries, resolved: AUTO_AIRPORT };
}

/** 上次解析命中的机场（自动模式显示用；指定机场时返回 null） */
async function readResolvedAirport(airport) {
  if (airport !== AUTO_AIRPORT) return null;
  try {
    const data = JSON.parse((await fs.readFile(LAST_RESOLVE, 'utf8')).replace(/^\uFEFF/, ''));
    if (data && data.airport === airport && (data.resolved === AUTO_AIRPORT || AIRPORTS[data.resolved])) {
      return data.resolved;
    }
  } catch { /* 还没有记录 */ }
  return null;
}

async function writeResolvedAirport(airport, resolved) {
  try {
    await fs.mkdir(DATA, { recursive: true });
    await fs.writeFile(LAST_RESOLVE, JSON.stringify({ airport, resolved, at: Date.now() }) + '\n', 'utf8');
  } catch { /* 只是显示用，失败不影响代理 */ }
}

async function writeProvider(entries) {
  await fs.mkdir(path.dirname(PROVIDER), { recursive: true });
  const body = ['proxies:', ...entries.map((entry) => entry.lines.join('\n'))].join('\n') + '\n';
  await fs.writeFile(PROVIDER, body, 'utf8');
}

async function readProvider() {
  if (!existsSync(PROVIDER)) return [];
  const text = await fs.readFile(PROVIDER, 'utf8');
  return parseProxyEntries(text).filter((entry) => !isInfoNode(entry.name));
}

export async function refreshProvider(settings, force) {
  if (!settings.url) throw new Error('机场链接为空');
  if (!force && existsSync(PROVIDER)) {
    const stat = await fs.stat(PROVIDER);
    const ageMinutes = (Date.now() - stat.mtimeMs) / 60000;
    if (ageMinutes < settings.refreshMinutes) {
      const cached = await readProvider();
      if (cached.length > 0) {
        return { refreshed: false, entries: cached, resolved: await readResolvedAirport(settings.airport) };
      }
    }
  }
  const text = await fetchSubscription(settings.url);
  const { entries, resolved } = resolveEntries(text, settings.airport);
  if (entries.length === 0) {
    const tried = settings.airport === AUTO_AIRPORT
      ? '；自动模式已尝试全部机场规则'
      : '';
    throw new Error('订阅里没解析出节点，链接可能失效（机场类型可能选错了，可在面板切换后重试）' + tried);
  }
  await writeProvider(entries);
  await writeResolvedAirport(settings.airport, resolved);
  return { refreshed: true, entries, resolved };
}

/* ---------------- 内核配置与进程 ---------------- */

function configYaml(settings) {
  return [
    'mixed-port: ' + settings.port,
    'allow-lan: false',
    "bind-address: '*'",
    'mode: rule',
    'log-level: warning',
    'ipv6: false',
    'unified-delay: true',
    'tcp-concurrent: true',
    'external-controller: 127.0.0.1:' + settings.apiPort,
    'secret: ' + settings.secret,
    // 节点域名由机场频繁轮换，系统 DNS（路由器）常缓存到已下线的旧 IP；
    // 内核自带 DoH 解析，绕开系统 DNS，避免「隧道建好但 TLS 必失败」。
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: fake-ip',
    '  fake-ip-range: 198.18.0.1/16',
    '  fake-ip-filter:',
    '    - "+.lan"',
    '    - "+.local"',
    '  default-nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '  nameserver:',
    '    - https://dns.alidns.com/dns-query',
    '    - https://doh.pub/dns-query',
    '    - 223.5.5.5',
    'proxy-providers:',
    '  zhuiyun:',
    '    type: file',
    '    path: ./providers/zhuiyun.yaml',
    '    health-check:',
    '      enable: true',
    '      url: https://www.youtube.com/generate_204',
    '      interval: 300',
    'proxy-groups:',
    "  - name: '" + GROUP + "'",
    '    type: select',
    '    use: [zhuiyun]',
    'rules:',
    ...(existsSync(GEO_DATA_SRC) ? ['  - GEOIP,CN,DIRECT'] : []),
    '  - MATCH,' + GROUP,
    '',
  ].join('\n');
}

async function portOpen(port) {
  return await new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(600);
    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
    socket.on('timeout', () => finish(false));
  });
}

async function api(settings, route, init) {
  return fetch('http://127.0.0.1:' + settings.apiPort + route, {
    ...init,
    headers: { authorization: 'Bearer ' + settings.secret, ...((init && init.headers) || {}) },
  });
}

/** PID 文件里的号可能已被系统复用；确认这个 PID 确实是 mihomo.exe 才动手 */
function isMihomoPid(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 2000,
    });
    return /mihomo\.exe/i.test(out);
  } catch {
    return false;
  }
}

async function killByPidFile() {
  try {
    const pid = Number((await fs.readFile(PID_FILE, 'utf8')).trim());
    if (Number.isInteger(pid) && pid > 0 && isMihomoPid(pid)) {
      try { process.kill(pid); } catch { /* 已退出 */ }
    }
  } catch { /* 无 PID 文件 */ }
  await fs.rm(PID_FILE, { force: true });
}

/** 同步版停止：插件 dispose 时用——异步 Promise 来不及等进程退出 */
export function stopSync() {
  try {
    const pid = Number(readFileSync(PID_FILE, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0 && isMihomoPid(pid)) {
      try { process.kill(pid); } catch { /* 已退出 */ }
    }
  } catch { /* 无 PID 文件 */ }
  try { rmSync(PID_FILE, { force: true }); } catch { /* 忽略 */ }
}

export async function stop() {
  const settings = await readSettings();
  await killByPidFile();
  for (let i = 0; i < 20; i += 1) {
    if (!(await portOpen(settings.port)) && !(await portOpen(settings.apiPort))) return { running: false };
    await sleep(150);
  }
  return { running: await portOpen(settings.port) };
}

/** 上次 ensure 选中的节点（跨进程可读，供状态界面显示） */
async function readLastPick() {
  try {
    const text = await fs.readFile(LAST_PICK, 'utf8');
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (data && typeof data.at === 'number' && data.node) return data;
  } catch { /* 还没有记录 */ }
  return null;
}

async function writeLastPick(pick) {
  try {
    await fs.mkdir(DATA, { recursive: true });
    await fs.writeFile(LAST_PICK, JSON.stringify(pick) + '\n', 'utf8');
  } catch { /* 只是显示用，失败不影响代理 */ }
}

export async function status() {
  const settings = await readSettings();
  const running = (await portOpen(settings.port)) && (await portOpen(settings.apiPort));
  let current = null;
  let version = null;
  let delay = null;
  let startedAt = null;
  if (running) {
    try { startedAt = (await fs.stat(PID_FILE)).mtimeMs; } catch { startedAt = null; }
    try {
      const data = await (await api(settings, '/proxies')).json();
      current = data.proxies && data.proxies[GROUP] ? data.proxies[GROUP].now : null;
      const info = await (await api(settings, '/version')).json();
      version = info.version || null;
    } catch { /* 内核启动中或正在退出 */ }
    if (current) {
      try {
        const hit = (await providerNodes(settings)).find((node) => node.name === current);
        if (hit && typeof hit.delay === 'number' && hit.delay > 0) delay = hit.delay;
      } catch { delay = null; }
    }
  }
  let providerUpdatedAt = null;
  try { providerUpdatedAt = (await fs.stat(PROVIDER)).mtimeMs; } catch { providerUpdatedAt = null; }
  return {
    enabled: settings.enabled,
    running,
    port: settings.port,
    proxy: 'http://127.0.0.1:' + settings.port,
    regions: settings.regions,
    airport: settings.airport,
    airportResolved: await readResolvedAirport(settings.airport),
    refreshMinutes: settings.refreshMinutes,
    hasUrl: Boolean(settings.url),
    current,
    version,
    delay,
    startedAt,
    providerUpdatedAt,
    lastPick: await readLastPick(),
  };
}

/* ---------------- 启动与选节点 ---------------- */

export async function listRegions(settingsOverride) {
  const settings = settingsOverride || await readSettings();
  if (!settings.url) throw new Error('机场链接为空');
  const { entries } = await refreshProvider(settings, false);
  const counts = new Map();
  for (const entry of entries) {
    const region = regionOf(entry.name);
    if (!region) continue;
    counts.set(region, (counts.get(region) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
}

/** 健康检查与选节点验证统一瞄准 YouTube：只有 YouTube 可达的节点才算可用 */
const DELAY_TARGET = 'https://www.youtube.com/generate_204';

/** provider 内节点不在 /proxies 字典里，只能从 /providers/proxies 读 alive 与 history 延迟 */
async function providerNodes(settings) {
  const data = await (await api(settings, '/providers/proxies/zhuiyun')).json();
  return (data.proxies || [])
    .map((item) => ({
      name: item.name,
      alive: item.alive === true,
      delay: Array.isArray(item.history) && item.history.length ? item.history[0].delay : null,
    }))
    .filter((item) => !isInfoNode(item.name));
}

/**
 * 让内核把整组节点重新测一遍（一次并发测全部，接口不支持只测某几个）。
 * 实测这个接口的 timeout 参数不生效、固定约 10 秒，所以不传；结果用来排序。
 */
async function triggerHealthCheck(settings) {
  try {
    await api(settings, '/providers/proxies/zhuiyun/healthcheck?url=' + encodeURIComponent(DELAY_TARGET));
  } catch { /* 单点失败不影响后续读取 */ }
}

/** 把分组切到指定节点并记录，返回给调用方的简洁结果；extra 并入 last-pick（如验证标记） */
async function switchGroup(settings, best, region, extra) {
  const response = await api(settings, '/proxies/' + encodeURIComponent(GROUP), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: best.name }),
  });
  if (!response.ok) throw new Error('切换节点失败：HTTP ' + response.status);
  const picked = { region: region || '全部', node: best.name, delay: best.delay, at: Date.now(), ...(extra || {}) };
  await writeLastPick(picked);
  return { region: picked.region, node: picked.node, delay: picked.delay, ...(extra || {}) };
}

/**
 * 通过本地代理访问目标 URL（CONNECT 隧道 + TLS），返回 HTTP 状态码；隧道/请求失败返回 0。
 * 用于「自动」模式：不只看延迟，还真实验证节点能不能访问目标站。
 */
export function probeThroughProxy(port, targetUrl, timeoutMs) {
  return new Promise((resolve) => {
    const u = new URL(targetUrl);
    const targetPort = u.port || 443;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const timer = setTimeout(() => finish(0), timeoutMs);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'CONNECT',
      path: u.hostname + ':' + targetPort,
      timeout: timeoutMs,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        socket.destroy();
        finish(0);
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: u.hostname, rejectUnauthorized: false }, () => {
        tlsSocket.write([
          'GET ' + (u.pathname || '/') + (u.search || '') + ' HTTP/1.1',
          'Host: ' + u.hostname,
          'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Accept: */*',
          'Connection: close',
          '',
          '',
        ].join('\r\n'));
      });
      let head = '';
      tlsSocket.on('data', (chunk) => {
        head += chunk.toString('latin1');
        const hit = head.match(/^HTTP\/1\.[01] (\d{3})/);
        if (hit) {
          clearTimeout(timer);
          tlsSocket.destroy();
          finish(Number(hit[1]));
        }
      });
      tlsSocket.on('error', () => { clearTimeout(timer); finish(0); });
      tlsSocket.on('close', () => { clearTimeout(timer); finish(0); });
    });
    req.on('error', () => { clearTimeout(timer); finish(0); });
    req.on('timeout', () => { clearTimeout(timer); req.destroy(); finish(0); });
    req.end();
  });
}

/** 自动模式：当前节点完整访问一次目标站，返回 { ok, elapsed }（毫秒，含 CONNECT+TLS+请求） */
async function verifyThroughProxy(settings, timeoutMs = VERIFY_TIMEOUT_FAST_MS) {
  const started = Date.now();
  const code = await probeThroughProxy(settings.port, VERIFY_TARGET, timeoutMs);
  return { ok: code >= 200 && code < 400, elapsed: Date.now() - started };
}

/** 按延迟升序排；没测出延迟的排到最后（不代表不可用） */
function rankByDelay(pool) {
  return [...pool].sort((a, b) => {
    const aDelay = typeof a.delay === 'number' && a.delay > 0 ? a.delay : Number.MAX_SAFE_INTEGER;
    const bDelay = typeof b.delay === 'number' && b.delay > 0 ? b.delay : Number.MAX_SAFE_INTEGER;
    return aDelay - bDelay;
  });
}

/** 等内核把 provider 节点列出来；内核刚启动时可能还读不到 */
async function waitForProviderNodes(settings) {
  let nodes = [];
  for (let attempt = 0; attempt < 3 && nodes.length === 0; attempt += 1) {
    if (attempt > 0) await sleep(1200);
    try { nodes = await providerNodes(settings); } catch { nodes = []; }
  }
  return nodes;
}

/**
 * 把候选切过去真实访问一次目标站。失败时（retry 为 true）隔一会儿再给一次机会，
 * 减少瞬时抖动误判；对「测速都没出结果」的节点只试一次，避免死等。
 */
async function verifyCandidate(settings, candidate, region, timeoutMs, retry) {
  await switchGroup(settings, candidate, region, { verified: false });
  const first = await verifyThroughProxy(settings, timeoutMs);
  if (first.ok || retry !== true) return first;
  await sleep(VERIFY_RETRY_DELAY_MS);
  await switchGroup(settings, candidate, region, { verified: false });
  return await verifyThroughProxy(settings, timeoutMs);
}

export async function pickAndSwitch(settingsOverride, options) {
  const settings = settingsOverride || await readSettings();
  const order = settings.regions.length > 0 ? settings.regions : [null];
  // 自动故障转移用：只允许在用户勾选的偏好地区里换，不跨到未勾选的地区
  const strictRegions = Boolean(options && options.strictRegions);
  // 慢速恢复用：真实访问耗时超过该值也算不合格，这样「日本慢」才会轮到「新加坡」
  const maxElapsedMs = options && Number.isFinite(options.maxElapsedMs) ? options.maxElapsedMs : null;
  const qualifies = (probe) => probe.ok && (maxElapsedMs === null || probe.elapsed <= maxElapsedMs);

  let nodes = await waitForProviderNodes(settings);
  if (nodes.length === 0) throw new Error('没有可用节点');

  // 每次都重新测一遍全组（内核一次并发测全部，固定约 10 秒），保证用的是当前时刻的延迟，
  // 不依赖后台每 5 分钟才更新一次的旧数据。
  await triggerHealthCheck(settings);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await sleep(900);
    nodes = await providerNodes(settings);
    if (nodes.some((node) => node.alive && typeof node.delay === 'number' && node.delay > 0)) break;
  }
  if (nodes.length === 0) throw new Error('没有可用节点');

  const poolOf = (region) => (region ? nodes.filter((node) => regionOf(node.name) === region) : nodes);

  // 指定机场时不做真实可达验证，直接取该地区延迟最低的节点
  if (settings.airport !== AUTO_AIRPORT) {
    for (const region of order) {
      const pool = poolOf(region);
      if (pool.length === 0) continue;
      return await switchGroup(settings, rankByDelay(pool)[0], region);
    }
  }

  // 自动模式：按偏好地区顺序。先验证「测速有结果」的活节点（5 秒超时，失败重试一次）；
  // 活节点全部失败后，才用长超时兜底验证「没测出结果」的节点（10 秒，只试一次），
  // 防止瞬时抖动把能用的地区误判成不可用。某地区真访问全部失败，才轮到下一个地区。
  for (const region of order) {
    const pool = poolOf(region);
    if (pool.length === 0) continue;

    const ranked = rankByDelay(pool);
    const alive = ranked.filter((node) => node.alive && typeof node.delay === 'number' && node.delay > 0);
    const dead = ranked.filter((node) => !alive.includes(node));

    let best = null;
    const deadline = Date.now() + REGION_VERIFY_BUDGET_MS;

    for (const candidate of alive.slice(0, VERIFY_ALIVE_PER_REGION)) {
      if (Date.now() > deadline) break;
      const probe = await verifyCandidate(settings, candidate, region, VERIFY_TIMEOUT_FAST_MS, true);
      if (qualifies(probe) && (!best || probe.elapsed < best.elapsed)) best = { candidate, elapsed: probe.elapsed };
    }
    // 活节点一个都没通过，才用长超时兜底没测出结果的节点
    if (!best) {
      for (const candidate of dead.slice(0, VERIFY_DEAD_PER_REGION)) {
        if (Date.now() > deadline) break;
        const probe = await verifyCandidate(settings, candidate, region, VERIFY_TIMEOUT_SLOW_MS, false);
        if (qualifies(probe) && (!best || probe.elapsed < best.elapsed)) best = { candidate, elapsed: probe.elapsed };
      }
    }
    if (best) {
      const picked = await switchGroup(settings, best.candidate, region, {
        verified: true, verifyTarget: VERIFY_TARGET, verifyMs: best.elapsed,
      });
      return { ...picked, verified: true, verifyTarget: VERIFY_TARGET, verifyMs: best.elapsed };
    }
  }

  // 所有偏好地区都没通过真实访问。
  // 严格模式（自动故障转移）只认偏好地区：宁可不换也不跨地区，交给调用方去冷却重试。
  if (strictRegions) {
    const names = order.filter(Boolean);
    const scope = names.length > 0 ? '偏好地区（' + names.join('、') + '）' : '所有地区';
    throw new Error(maxElapsedMs !== null
      ? scope + '没有 ' + maxElapsedMs + 'ms 内的节点'
      : scope + '当前没有可用节点');
  }

  // 非严格模式（手动启动 / ensure）：退回延迟最低的节点，保证代理仍能工作
  const fallbackPool = order.map(poolOf).find((pool) => pool.length > 0) || nodes;
  const fallback = await switchGroup(settings, rankByDelay(fallbackPool)[0], order[0] || null, {
    verified: false, verifyFallback: true, verifyTarget: VERIFY_TARGET,
  });
  return { ...fallback, verified: false, verifyFallback: true, verifyTarget: VERIFY_TARGET };
}

/** 把仓库里的 GeoIP 数据同步到内核工作目录（-d），GEOIP 规则才能生效 */
async function ensureGeoData() {
  try {
    if (!existsSync(GEO_DATA_SRC)) return false;
    let need = true;
    try {
      const srcStat = await fs.stat(GEO_DATA_SRC);
      const dstStat = await fs.stat(GEO_DATA_DST);
      need = dstStat.size !== srcStat.size;
    } catch { need = true; }
    if (need) {
      await fs.mkdir(DATA, { recursive: true });
      await fs.copyFile(GEO_DATA_SRC, GEO_DATA_DST);
    }
    return true;
  } catch {
    return false;
  }
}

/** force=true 时跳过 mtime 判断、立刻重拉订阅（面板「测试延迟并刷新节点」用）；默认惰性刷新。 */
/** 拉起内核：先杀旧进程再启动，确保 config.yaml（含 dns 段）真正被加载 */
async function startKernel(settings) {
  await killByPidFile();
  await ensureGeoData();
  for (let i = 0; i < 25; i += 1) {
    if (!(await portOpen(settings.port)) && !(await portOpen(settings.apiPort))) break;
    await sleep(120);
  }
  const child = spawn(BIN, ['-d', DATA, '-f', CONFIG], {
    cwd: HERE,
    windowsHide: true,
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  await fs.writeFile(PID_FILE, String(child.pid), 'utf8');
  let ready = false;
  for (let i = 0; i < 50; i += 1) {
    if (await portOpen(settings.apiPort)) { ready = true; break; }
    await sleep(200);
  }
  if (!ready) throw new Error('内核未在 10 秒内就绪');
}

/** 订阅文件已经多少分钟没更新了（不存在时返回 Infinity） */
export async function providerAgeMinutes() {
  try {
    const stat = await fs.stat(PROVIDER);
    return (Date.now() - stat.mtimeMs) / 60000;
  } catch {
    return Infinity;
  }
}

/** 定时刷新用：只有订阅过期才刷新并重启内核，否则什么都不做 */
export async function refreshIfExpired() {
  const settings = await readSettings();
  if (!settings.enabled || !settings.url) return { skipped: 'disabled' };
  const age = await providerAgeMinutes();
  if (age < settings.refreshMinutes) return { skipped: 'fresh', ageMinutes: Math.round(age) };
  const ensured = await ensure(true);
  return { refreshed: true, ...ensured };
}

export async function ensure(force = false, options) {
  const settings = await readSettings();
  if (!settings.enabled) throw new Error('代理开关未开启');
  if (!settings.url) throw new Error('机场链接为空');
  if (!existsSync(BIN)) throw new Error('找不到内核：' + BIN);

  const { refreshed, entries } = await refreshProvider(settings, force === true);
  await fs.mkdir(DATA, { recursive: true });
  await fs.mkdir(path.dirname(PROVIDER), { recursive: true });
  await fs.writeFile(CONFIG, configYaml(settings), 'utf8');

  const already = (await portOpen(settings.port)) && (await portOpen(settings.apiPort));
  // provider 文件被重写后内核不会自动重读，必须重启才能加载新节点；首次启动则直接拉起
  if (!already || refreshed) await startKernel(settings);

  let picked;
  try {
    picked = await pickAndSwitch(settings, options);
  } catch (first) {
    // 自愈：节点全挂多半是订阅端口/域名变化，或系统 DNS 缓存了下线 IP。
    // 强制重拉订阅 + 用新配置（含 DoH）重启内核，再挑一次；仍失败才抛原错误。
    await refreshProvider(settings, true);
    await fs.writeFile(CONFIG, configYaml(settings), 'utf8');
    await startKernel(settings);
    try {
      picked = await pickAndSwitch(settings, options);
    } catch {
      throw first;
    }
  }
  return { proxy: 'http://127.0.0.1:' + settings.port, refreshed, nodes: entries.length, ...picked };
}
