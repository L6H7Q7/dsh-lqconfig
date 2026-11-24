/**
 * dsh-lqconfig —— 个人配置插件（宿主半侧）
 *
 * 个人设置与系统文件打开：
 *   1. 开关 DeepSeek API 通道（llm-deepseek 这一行）——写 profiles/desktop/cordis.patch.yml，带备份
 *   2. AGENTS.md 入口——左下角点击用本机编辑器打开用户全局指令文件前段，直接编辑规则
 *   3. 重启应用（确认后由本进程拉起外部脚本：延时 → 结束进程 → 重新启动）
 *
 *   4. 打开资源管理器和程序——状态只写同目录 state.json，默认关闭，不需重启；
 *      其下的两个扩展名名单（只开文件夹 / 只开程序）同样只写 state.json：
 *      名单外的文件两路都做，命中名单即固定单路（apk 只定位 → 不会拉起模拟器）
 *
 * 路由前缀：/dsh-lqconfig/api/*（同源 HTTP，供设置页「LQ配置」使用）
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as proxy from './proxy.js';
import * as sysproxy from './system-proxy.js';

export const name = 'dsh-lqconfig';
export const inject = ['webServer'];

const ROUTE_PREFIX = '/dsh-lqconfig';
const BLOCK_START = '# >>> dsh-lqconfig: DeepSeek API 通道开关（自动生成，请勿手改）';
const BLOCK_END = '# <<< dsh-lqconfig';
const ROW_ID = 'llm-deepseek';
const ROW_NAME = '@deepseek-ai/dsh-llm-deepseek-api-key';

/** 用户全局指令文件；左下角入口与状态显示都看它（规则直接写在这里，不再由插件注入）。 */
const AGENTS_FILE = path.join(dshHome(), 'AGENTS.md');


function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function patchPath() {
  return path.join(dshHome(), 'profiles', 'desktop', 'cordis.patch.yml');
}

/**
 * 当前代理地址的状态文件 —— 本机脚本/插件读取它拿 lqconfig 代理地址，
 * 避免各处把端口写死。只写一个位置，内容随代理启停与端口变化刷新：
 *   { proxy: 'http://127.0.0.1:<port>' | '', port, running, enabled, updatedAt }
 */
const PROXY_ENDPOINT_FILE = path.join(dshHome(), 'lqconfig-proxy.json');

export async function syncProxyEndpoint() {
  let record;
  try {
    const status = await proxy.status();
    record = {
      proxy: status && status.running ? String(status.proxy || '') : '',
      port: status ? status.port : null,
      running: Boolean(status && status.running),
      enabled: Boolean(status && status.enabled),
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    record = {
      proxy: '',
      port: null,
      running: false,
      enabled: false,
      error: String(error && error.message ? error.message : error),
      updatedAt: new Date().toISOString(),
    };
  }
  try {
    await fs.mkdir(path.dirname(PROXY_ENDPOINT_FILE), { recursive: true });
    await fs.writeFile(PROXY_ENDPOINT_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch { /* 只是给本机脚本用的辅助文件，写失败不影响代理功能 */ }
  return record;
}

const YT_DELAY_TARGET = 'https://www.youtube.com/generate_204';
const YT_DELAY_CACHE_MS = 3000;
let ytDelayCache = { at: 0, data: null };

/** 测当前节点访问 YouTube 的真实耗时（毫秒）；带 3 秒缓存，force 时重新测 */
async function measureYtDelay(force) {
  if (!force && ytDelayCache.data && Date.now() - ytDelayCache.at < YT_DELAY_CACHE_MS) {
    return ytDelayCache.data;
  }
  const settings = await proxy.readSettings();
  const status = await proxy.status();
  if (!status.running) {
    const data = { running: false, ok: false, delay: null, at: Date.now() };
    ytDelayCache = { at: Date.now(), data };
    return data;
  }
  const started = Date.now();
  let code = 0;
  try { code = await proxy.probeThroughProxy(settings.port, YT_DELAY_TARGET, 8000); } catch { code = 0; }
  const elapsed = Date.now() - started;
  const ok = code >= 200 && code < 400;
  const data = { running: true, ok, delay: ok ? elapsed : null, at: Date.now() };
  ytDelayCache = { at: Date.now(), data };
  return data;
}

/**
 * 最近一次「内核在跑 + 境外真能连上」的体检快照，只由宿主侧定时器写入。
 * 状态接口原样返回给左下角徽标：ok === null 表示还没测过（沿用旧判断），
 * ok === false 才判「连不通」，避免启动瞬间误闪黄灯。
 */
let proxyHealth = { at: 0, running: false, ok: null, delay: null };
const HEALTH_TICK_MS = 30 * 1000;
const HEALTH_FIRST_DELAY_MS = 15 * 1000;

/*
 * 自动故障转移
 * ---------------------------------------------------------------
 * 旧版体检只把结果画到界面上（红点），没有任何人去做「换节点」这个动作，
 * 节点挂掉后整条代理会一直断着，直到用户自己发现并手动重测。
 * 这里补上动作：
 *   - 连不通，或延迟超过 FAILOVER_SLOW_MS；
 *   - 异常连续持续 FAILOVER_HOLD_MS（约 1 分钟）才动手，躲开偶发抖动；
 *   - 恢复严格限制在用户勾选的偏好地区内，不跨到没勾选的地区；
 *   - 成功进短冷却，失败进长退避，避免每 30 秒狂切一次把网络搞乱。
 */
const FAILOVER_SLOW_MS = 2000;
const FAILOVER_HOLD_MS = 60 * 1000;
const FAILOVER_COOLDOWN_MS = 3 * 60 * 1000;
const FAILOVER_BACKOFF_MS = 10 * 60 * 1000;

const failoverState = {
  since: 0,
  busy: false,
  cooldownUntil: 0,
  attempts: 0,
  lastAt: 0,
  lastResult: null,
  lastReason: null,
  lastFrom: null,
  lastTo: null,
  lastError: null,
};

/** 给状态接口的快照：界面据此显示「正在恢复 / 上次自动换过节点」 */
function failoverSnapshot() {
  return {
    slowMs: FAILOVER_SLOW_MS,
    holdSeconds: Math.round(FAILOVER_HOLD_MS / 1000),
    since: failoverState.since || null,
    busy: failoverState.busy,
    cooldownUntil: failoverState.cooldownUntil || null,
    attempts: failoverState.attempts,
    lastAt: failoverState.lastAt || null,
    lastResult: failoverState.lastResult,
    lastReason: failoverState.lastReason,
    lastFrom: failoverState.lastFrom,
    lastTo: failoverState.lastTo,
    lastError: failoverState.lastError,
  };
}

function logFailover(level, message) {
  try {
    const logger = pluginContext && pluginContext.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message);
  } catch { /* 日志失败不影响恢复本身 */ }
}

/** 体检结果是否算「坏」：连不通，或慢于阈值。内核没跑不算（那是内核生命周期问题） */
function isBadHealth(data) {
  if (!data || data.running !== true) return false;
  if (data.ok !== true) return true;
  return typeof data.delay === 'number' && data.delay > FAILOVER_SLOW_MS;
}

/** 每次体检后判定：异常持续够久才恢复，恢复期间 busy 锁住防止重复进入 */
async function evaluateFailover(data) {
  if (failoverState.busy) return;
  let settings;
  try { settings = await proxy.readSettings(); } catch { return; }
  if (!settings.enabled || !settings.url) { failoverState.since = 0; return; }

  if (!isBadHealth(data)) {
    failoverState.since = 0;
    if (Date.now() >= failoverState.cooldownUntil) failoverState.attempts = 0;
    return;
  }

  const now = Date.now();
  if (!failoverState.since) failoverState.since = now;
  if (now - failoverState.since < FAILOVER_HOLD_MS) return;
  if (now < failoverState.cooldownUntil) return;

  // 「慢」常常是瞬时尖峰（首包慢、TLS 握手慢）：动手前再测一次，
  // 只要恢复了就清零，不白折腾一轮全组测速。
  if (data.ok === true) {
    const again = await measureYtDelay(true);
    if (!isBadHealth(again)) {
      proxyHealth = {
        at: again.at || Date.now(),
        running: Boolean(again.running),
        ok: Boolean(again.ok),
        delay: again.delay,
      };
      failoverState.since = 0;
      return;
    }
  }

  await runFailover(data.ok === true ? 'slow' : 'disconnected');
}

/** 真正执行恢复：一级换节点，二级重拉订阅；都失败就进 10 分钟退避 */
async function runFailover(reason) {
  if (failoverState.busy) return;
  failoverState.busy = true;
  failoverState.lastReason = reason;
  failoverState.lastError = null;
  // 「慢」：候选节点的真实访问耗时也要在阈值内，日本不达标才会轮到偏好里的下一个（新加坡）
  const strict = reason === 'slow'
    ? { strictRegions: true, maxElapsedMs: FAILOVER_SLOW_MS }
    : { strictRegions: true };

  let from = null;
  try { from = (await proxy.status()).current; } catch { from = null; }
  failoverState.lastFrom = from;

  let result = null;
  let outcome = 'failed';
  try {
    // 一级：重新测全组，按偏好地区换到可用节点（不重启内核，最快）
    result = await proxy.pickAndSwitch(null, strict);
    let after = await measureYtDelay(true);
    if (!isBadHealth(after)) {
      // 换回了同一个节点，说明偏好地区里已经没有更优选择，别当成「切换成功」骗自己
      outcome = (from && result && result.node === from) ? 'kept' : 'switched';
    } else if (reason === 'disconnected') {
      // 二级：断线且换了节点仍不通，可能是订阅里的节点信息本身过期，强制重拉订阅再选
      logFailover('warn', '[dsh-lqconfig] 自动恢复：换节点后仍不通，尝试重拉订阅');
      result = await proxy.ensure(true, strict);
      await syncProxyEndpoint();
      after = await measureYtDelay(true);
      outcome = isBadHealth(after) ? 'failed' : 'resubscribed';
    } else {
      // 「慢」不做重拉订阅这种重动作：偏好地区内没有更快的，就先忍着
      outcome = 'failed';
      failoverState.lastError = '偏好地区内没有更快的节点';
    }
  } catch (error) {
    outcome = 'failed';
    failoverState.lastError = String(error && error.message ? error.message : error);
  } finally {
    failoverState.busy = false;
    failoverState.lastAt = Date.now();
    failoverState.lastResult = outcome;
    failoverState.lastTo = result && result.node ? result.node : null;
    failoverState.since = 0;
    if (outcome === 'failed') {
      failoverState.attempts += 1;
      failoverState.cooldownUntil = Date.now() + FAILOVER_BACKOFF_MS;
      logFailover('warn', '[dsh-lqconfig] 自动恢复失败（第 ' + failoverState.attempts + ' 次），' +
        Math.round(FAILOVER_BACKOFF_MS / 60000) + ' 分钟后重试：' +
        (failoverState.lastError || '偏好地区没有可用节点'));
    } else if (outcome === 'kept') {
      // 偏好地区内当前节点已是最优，切了也是它：不当作成功，拉长冷却少折腾
      failoverState.attempts = 0;
      failoverState.cooldownUntil = Date.now() + FAILOVER_BACKOFF_MS;
      logFailover('info', '[dsh-lqconfig] 偏好地区内当前已是最优节点（' + (from || '?') + '），本轮不切换');
    } else {
      failoverState.attempts = 0;
      failoverState.cooldownUntil = Date.now() + FAILOVER_COOLDOWN_MS;
      logFailover('info', '[dsh-lqconfig] 自动恢复成功：' + (from || '?') + ' → ' +
        (failoverState.lastTo || '?') + '（' +
        (outcome === 'resubscribed' ? '重拉订阅后切换' : '切换节点') + '）');
    }
  }
}

let healthProbing = false;
async function probeHealth() {
  // 上一次体检还没测完（切节点时探测会变慢）就直接跳过这一轮，避免堆叠
  if (healthProbing) return proxyHealth;
  healthProbing = true;
  try {
    const data = await measureYtDelay(true);
    proxyHealth = {
      at: data.at || Date.now(),
      running: Boolean(data.running),
      ok: Boolean(data.ok),
      delay: data.delay,
    };
    await evaluateFailover(data);
  } catch { /* 体检失败保留上一次结果，不打断任何调用方 */ } finally {
    healthProbing = false;
  }
  return proxyHealth;
}

/**
 * 桌面版更新源配置文件：主进程只在它存在时才认为「有更新源」。
 * 整份移走 = 自动检查更新静默失败，不弹提示、不下载、不安装。
 */
function appUpdateYmlPath() {
  return path.join(path.dirname(exePath()), 'resources', 'app-update.yml');
}

/** 屏蔽期间文件存放在插件目录，原样保留；关闭开关即放回原处。 */
function parkedUpdateYmlPath() {
  return fileURLToPath(new URL('./update-blocked/app-update.yml', import.meta.url));
}

function exePath() {
  return process.env.DSH_DESKTOP_EXE || 'D:\\AI\\Agent\\DeepSeek Harness\\DeepSeek Harness.exe';
}

function disabledBlock() {
  return [
    BLOCK_START,
    '- id: ' + ROW_ID,
    "  name: '" + ROW_NAME + "'",
    '  disabled: true',
    BLOCK_END,
    '',
  ].join('\n');
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + ms;
}

/** 备份保留份数：只留最近 2 份，更旧的自动删除（只认 .bak-lqconfig- 前缀，不动手工备份） */
const BACKUP_KEEP = 2;

/**
 * 清理同一个源文件的旧备份。备份名是「文件名.bak-lqconfig-yyyyMMdd-HHmmssSSS」，
 * 时间戳字典序即时间序，留最近 BACKUP_KEEP 份，其余删除。失败不影响主流程。
 */
async function pruneBackups(file) {
  try {
    const dir = path.dirname(file);
    const prefix = path.basename(file) + '.bak-lqconfig-';
    const names = (await fs.readdir(dir))
      .filter((name) => name.startsWith(prefix))
      .sort();
    const stale = names.slice(0, Math.max(0, names.length - BACKUP_KEEP));
    for (const name of stale) {
      await fs.rm(path.join(dir, name), { force: true });
    }
  } catch { /* 清理失败不影响写入/开关本身 */ }
}

// Native opening belongs to this plugin; it does not alter the profile patch.
const nativeStatePath = fileURLToPath(new URL('./state.json', import.meta.url));

/** apply() 时的宿主上下文：强制终止与运行时长接口按需取用 Host 服务（不在 apply 里硬依赖）。 */
let pluginContext = null;

function hostService(name) {
  if (!pluginContext) return undefined;
  try {
    const service = pluginContext.get(name);
    return service || undefined;
  } catch {
    return undefined;
  }
}

/*
 * 扩展名名单：名单外一律「两路都做」（默认程序 + 资源管理器），名单命中即固定单路。
 *   folderOnlyExts  —— 只打开文件夹并选中，绝不调用默认程序（apk → 不会启动模拟器）
 *   programOnlyExts —— 只调用默认程序，不再弹资源管理器（exe/bat 等执行型）
 * 两个名单互斥：同一个扩展名不允许同时出现在两边，写入时校验。
 * 缺键或旧版没写过时回落内置默认：apk 进文件夹名单，执行型进程序名单。
 */
const EXT_LIST_MAX = 32;
const EXT_NAME_RE = /^[a-z0-9][a-z0-9.]{0,15}$/u;
const DEFAULT_FOLDER_ONLY_EXTS = ['apk'];
const DEFAULT_PROGRAM_ONLY_EXTS = ['exe', 'com', 'bat', 'cmd', 'vbs', 'vbe', 'ps1', 'msi', 'lnk', 'scr'];
const NATIVE_OPERATIONS_DEFAULT = ['program', 'explorer'];

/** 宽松清洗（读用）：小写、去前导点、丢弃非法项、去重、截断。 */
function sanitizeExtList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const ext = item.trim().toLowerCase().replace(/^\.+/u, '');
    if (!ext || !EXT_NAME_RE.test(ext) || seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
    if (out.length >= EXT_LIST_MAX) break;
  }
  return out;
}

/** 严格校验（写用）：有任何一项不合法就整体拒绝，不静默丢用户输入。 */
function validateExtList(value, label) {
  if (!Array.isArray(value)) throw new Error(label + '必须是数组');
  if (value.length > EXT_LIST_MAX) throw new Error(label + '最多 ' + EXT_LIST_MAX + ' 项');
  const seen = new Set();
  return value.map((item) => {
    if (typeof item !== 'string') throw new Error(label + '只能包含字符串');
    const ext = item.trim().toLowerCase().replace(/^\.+/u, '');
    if (!ext) throw new Error(label + '里有空项');
    if (!EXT_NAME_RE.test(ext)) throw new Error(label + '里的「' + item + '」不是合法扩展名（只能字母、数字、点）');
    if (seen.has(ext)) throw new Error(label + '里的「' + ext + '」重复');
    seen.add(ext);
    return ext;
  });
}

export async function readExtLists() {
  const value = await readStateFile();
  return {
    folderOnlyExts: value.folderOnlyExts === undefined ? [...DEFAULT_FOLDER_ONLY_EXTS] : sanitizeExtList(value.folderOnlyExts),
    programOnlyExts: value.programOnlyExts === undefined ? [...DEFAULT_PROGRAM_ONLY_EXTS] : sanitizeExtList(value.programOnlyExts),
  };
}

/** 名单写入：互斥校验 + 合并写回，不碰 state.json 其余键。 */
export async function writeExtLists(patch) {
  const current = await readExtLists();
  const next = { ...current };
  if (patch.folderOnlyExts !== undefined) next.folderOnlyExts = validateExtList(patch.folderOnlyExts, '只开文件夹名单');
  if (patch.programOnlyExts !== undefined) next.programOnlyExts = validateExtList(patch.programOnlyExts, '只开程序名单');
  const overlap = next.folderOnlyExts.filter(ext => next.programOnlyExts.includes(ext));
  if (overlap.length) {
    throw new Error('这些扩展名同时出现在两个名单里：' + overlap.join('、') + '；一个扩展名只能选一边');
  }
  const state = await readStateFile();
  state.folderOnlyExts = next.folderOnlyExts;
  state.programOnlyExts = next.programOnlyExts;
  await fs.writeFile(nativeStatePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return next;
}

/** 目标文件的扩展名（不含点，小写）；无扩展名返回空串。 */
export function extensionOf(target) {
  const base = path.win32.basename(String(target));
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** 名单 → 这次请求要走哪几路；名单外两路都走。目录恒为单路（见 openNativePath）。 */
export function operationsForTarget(target, lists) {
  const ext = extensionOf(target);
  if (ext && lists.folderOnlyExts.includes(ext)) return ['explorer'];
  if (ext && lists.programOnlyExts.includes(ext)) return ['program'];
  return [...NATIVE_OPERATIONS_DEFAULT];
}

export async function readNativeSettings() {
  let text;
  try { text = await fs.readFile(nativeStatePath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { openNative: false };
    throw error;
  }
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.openNative !== 'boolean') {
    throw new Error('系统打开设置格式无效：state.json 的 openNative 必须是布尔值');
  }
  return { openNative: value.openNative };
}

export async function writeNativeSettings(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  const current = await readStateFile();
  current.openNative = enabled;
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return { openNative: enabled };
}

// 原始 state.json 内容（合并写入用，避免两个开关互相清除对方的键）
async function readStateFile() {
  try {
    const text = await fs.readFile(nativeStatePath, 'utf8');
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// 左下角余额徽标开关：默认开启；state.json 里缺键时也视为开启
export async function readBalanceBadge() {
  const value = await readStateFile();
  return typeof value.balanceBadge === 'boolean' ? value.balanceBadge : true;
}

export async function writeBalanceBadge(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  const current = await readStateFile();
  current.balanceBadge = enabled;
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return { balanceBadge: enabled };
}

// 余额轮询间隔（分钟）：1–60；缺键或非法值回落 1 分钟
export async function readBalanceInterval() {
  const value = await readStateFile();
  const minutes = Number(value.balanceIntervalMinutes);
  return Number.isFinite(minutes) && minutes >= 1 && minutes <= 60 ? Math.round(minutes) : 1;
}

// 会话强制终止开关：默认开启；state.json 里缺键时也视为开启
export async function readForceStopEnabled() {
  const value = await readStateFile();
  return typeof value.forceStop === 'boolean' ? value.forceStop : true;
}

export async function writeForceStopEnabled(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  const current = await readStateFile();
  current.forceStop = enabled;
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return { forceStop: enabled };
}

// 屏蔽版本更新开关：默认关闭；state.json 里缺键时视为关闭
export async function readBlockUpdate() {
  const value = await readStateFile();
  return typeof value.blockUpdate === 'boolean' ? value.blockUpdate : false;
}

export async function writeBlockUpdate(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  const current = await readStateFile();
  current.blockUpdate = enabled;
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return { blockUpdate: enabled };
}

/**
 * 按开关状态同步更新配置文件的位置；幂等，重复调用无副作用。
 * 开启：resources/app-update.yml → 插件目录 update-blocked/app-update.yml
 * 关闭：原样放回 resources/。
 * 两个目录在不同磁盘，rename 会报 EXDEV，所以用 copy + unlink，失败时不删源文件。
 */
export async function syncUpdateBlock(enabled) {
  const live = appUpdateYmlPath();
  const parked = parkedUpdateYmlPath();
  const liveExists = existsSync(live);
  const parkedExists = existsSync(parked);
  if (enabled) {
    if (!liveExists && parkedExists) return { blockUpdate: true, moved: false, live, parked };
    if (!liveExists && !parkedExists) throw new Error('找不到更新配置文件：' + live);
    await fs.mkdir(path.dirname(parked), { recursive: true });
    await fs.copyFile(live, parked);
    await fs.unlink(live);
    return { blockUpdate: true, moved: true, live, parked };
  }
  if (!parkedExists) return { blockUpdate: false, moved: false, live, parked };
  await fs.mkdir(path.dirname(live), { recursive: true });
  await fs.copyFile(parked, live);
  await fs.unlink(parked);
  return { blockUpdate: false, moved: true, live, parked };
}

export async function writeBalanceInterval(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value < 1 || value > 60) {
    throw new Error('间隔必须是 1–60 之间的分钟数');
  }
  const rounded = Math.round(value);
  const current = await readStateFile();
  current.balanceIntervalMinutes = rounded;
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return { balanceIntervalMinutes: rounded };
}

// 余额取数：调本插件自带的 scripts/balance.ps1 -Json（与手工排查同源）。
// pwsh 只用 PATH 名，不硬编码 WindowsApps 下带版本号的绝对路径。
const balanceScriptPath = fileURLToPath(new URL('./scripts/balance.ps1', import.meta.url));
const BALANCE_CACHE_MS = 20_000;   // 20 秒内并发去重，降低平台请求频率
const BALANCE_TIMEOUT_MS = 20_000;
let balanceCache = { at: 0, data: null };

export async function readBalance() {
  const now = Date.now();
  if (balanceCache.data && now - balanceCache.at < BALANCE_CACHE_MS) return balanceCache.data;

  const result = await new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', balanceScriptPath, '-Json'], {
        windowsHide: true,
      });
    } catch (error) {
      return done({ ok: false, error: '无法启动 pwsh：' + error.message });
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 尽力而为 */ }
      done({ ok: false, error: '余额脚本超时（' + Math.round(BALANCE_TIMEOUT_MS / 1000) + ' 秒）' });
    }, BALANCE_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ ok: false, error: '无法启动 pwsh：' + error.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const line = stdout.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean).pop() || '';
      try {
        const data = JSON.parse(line);
        if (data && data.ok) balanceCache = { at: Date.now(), data };
        done(data);
      } catch {
        const hint = stderr.trim().split(/\r?\n/u).filter(Boolean).pop() || '余额脚本输出无法解析';
        done({ ok: false, error: hint.slice(0, 300), raw: line.slice(0, 200) });
      }
    });
  });

  return result;
}

export function validateNativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || /[\x00-\x1f\x7f"<>|*?]/u.test(value)) {
    throw new Error('路径为空或包含 Windows 路径不允许的字符');
  }
  const drive = /^[A-Za-z]:[\\/]/u.test(value);
  const unc = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/u.test(value);
  if (!drive && !unc) throw new Error('仅接受 Windows 盘符绝对路径或 UNC 路径');
  if (/^(?:\\\\|\/\/)\.[\\/]/u.test(value)) throw new Error('不接受设备路径');
  if (/#L\d+(?:-L?\d+)?$/iu.test(value)) throw new Error('带行号的链接仅在 Sidebar 中打开');
  return value;
}

// Fixed source only: the target is data in the child environment, never code.
const NATIVE_OPEN_POWERSHELL = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  'try {',
  "  $target = [Environment]::GetEnvironmentVariable('DSH_LQ_NATIVE_OPEN_PATH', 'Process')",
  "  if ([string]::IsNullOrEmpty($target)) { throw 'Missing native path' }",
  '  $info = New-Object System.Diagnostics.ProcessStartInfo',
  '  $info.FileName = $target',
  '  $info.UseShellExecute = $true',
  "  $info.Verb = 'open'",
  '  [void][System.Diagnostics.Process]::Start($info)',
  "  [Console]::Out.Write('{\"submitted\":true,\"displayed\":null}')",
  '  exit 0',
  '} catch {',
  '  $problem = $_.Exception',
  '  while ($null -ne $problem.InnerException) { $problem = $problem.InnerException }',
  '  $nativeCode = $null',
  '  if ($problem -is [System.ComponentModel.Win32Exception]) { $nativeCode = $problem.NativeErrorCode }',
  '  $failure = @{ submitted = $false; displayed = $null; code = $nativeCode; error = $problem.Message }',
  '  [Console]::Out.Write(($failure | ConvertTo-Json -Compress))',
  '  exit 1',
  '}',
].join('\n');
const nativeEncodedCommand = Buffer.from(NATIVE_OPEN_POWERSHELL, 'utf16le').toString('base64');

function launchNativePath(target) {
  return new Promise((resolve, reject) => {
    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let stdout = '', stderr = '', settled = false;
    const env = { ...process.env, DSH_LQ_NATIVE_OPEN_PATH: target };
    // The DSH host runs Electron as Node; inheriting this makes VS Code exit without showing a window.
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', nativeEncodedCommand], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      const error = new Error('系统打开请求超时，结果无法确认；请先查看目标程序，避免重复打开');
      error.code = 'native-timeout';
      error.submitted = null;
      finish(error);
    }, 3000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-16384); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16384); });
    child.on('error', error => { error.submitted = false; finish(error); });
    child.on('close', (exitCode, signal) => {
      if (settled) return;
      let result;
      try { result = JSON.parse(stdout.trim()); } catch {}
      if (exitCode === 0 && result?.submitted === true) {
        finish(null, { submitted: true, displayed: null });
        return;
      }
      const association = result?.code === 1155;
      const error = new Error(association
        ? '该文件类型尚无默认应用，请先在 Windows 中选择打开方式'
        : result?.error || stderr.trim() || '系统打开进程未返回可确认的结果');
      error.code = association ? 'association-required' : result?.code ?? 'native-open-failed';
      error.nativeCode = result?.code ?? null;
      error.exitCode = exitCode;
      error.signal = signal;
      error.stderr = stderr.trim();
      error.submitted = result?.submitted === false ? false : null;
      finish(error);
    });
  });
}

function explorerTarget(windowsPath) {
  // Match dsh-native-command: preserve URI escaping and disambiguate the
  // comma/equals characters used by Explorer's own argument grammar.
  return pathToFileURL(windowsPath, { windows: true }).href
    .replace(/(?:%[89A-F][0-9A-F])+/gi, escaped => decodeURIComponent(escaped))
    .replaceAll(',', '%2C').replaceAll('=', '%3D');
}

function revealNativeLocation(target, directory, select) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
  const requestPath = select ? target : directory;
  const uri = explorerTarget(requestPath);
  const args = select ? ['/select,', uri] : [uri];
  return new Promise((resolve, reject) => {
    let child, timer, settled = false, spawned = false, stderr = '';
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        error.requestPath = requestPath;
        error.submitted = spawned;
        error.status ||= spawned ? 'unconfirmed' : null;
        error.stderr = stderr.trim();
        reject(error);
      } else resolve(result);
    };
    // Each parallel operation gets its own 3-second acknowledgement budget.
    // Completion does not prove Explorer-window visibility.
    timer = setTimeout(() => {
      const error = new Error(spawned
        ? '定位进程未在 3 秒内返回委托结果；窗口是否出现未知，未终止资源管理器'
        : '定位进程未在 3 秒内确认启动；结果未知');
      error.code = spawned ? 'reveal-confirm-timeout' : 'reveal-start-timeout';
      error.status = 'unconfirmed';
      error.exitCode = null;
      // Stop retaining this waiter and its pipes, not the GUI process.
      child?.unref();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      finish(error);
    }, 3000);
    try {
      child = spawn(executable, args, {
        shell: false, windowsHide: false, detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) { finish(error); return; }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.resume();
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16384); });
    child.once('spawn', () => { spawned = true; });
    child.once('error', error => { finish(error); });
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      if (exitCode === 0 || exitCode === 1) {
        finish(null, {
          status: 'delegated', submitted: true,
          path: requestPath, displayed: null,
          exitCode: exitCode, stderr: stderr.trim(),
        });
        return;
      }
      const error = new Error('定位进程未完成委托' + (stderr.trim() ? '：' + stderr.trim() : ''));
      error.code = 'reveal-exit-failed';
      error.exitCode = exitCode;
      error.signal = signal;
      // A completed non-handoff exit is a known failure, not an unknown wait.
      error.status = 'failed';
      finish(error);
    });
  });
}

// 复用已打开的资源管理器窗口：先查是否已有窗口正显示该路径（目录比同路径，
// 文件比父目录），命中就恢复并置顶，不再新开；未命中才交给 explorer.exe。
// 查询失败、超时或脚本缺失一律按未命中处理，最差退回原来的新开行为。
const focusScriptPath = fileURLToPath(new URL('./scripts/focus-explorer.ps1', import.meta.url));
const FOCUS_TIMEOUT_MS = 4000;

async function focusExistingExplorer(target, mode, select) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', focusScriptPath, '-Target', target, '-Mode', mode];
  if (select) args.push('-Select');
  const env = { ...process.env };
  // 同 launchNativePath：继承它会让孩子进程里的 GUI 程序退化成 Node。
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve) => {
    let child, stdout = '', settled = false;
    const finish = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 尽力而为 */ }
      finish({ focused: false, reason: 'focus-timeout' });
    }, FOCUS_TIMEOUT_MS);
    try {
      child = spawn(executable, args, {
        windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env,
      });
    } catch (error) { finish({ focused: false, reason: error.message }); return; }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-16384); });
    child.stderr.on('data', () => { /* 只用于兜底诊断，不解析 */ });
    child.on('error', error => finish({ focused: false, reason: error.message }));
    child.on('close', (exitCode) => {
      // 脚本只输出一行 JSON；前面可能混入 PowerShell 的告警，取最后一行。
      const line = stdout.split(/\r?\n/u).map(item => item.trim()).filter(Boolean).pop() || '';
      let data;
      try { data = JSON.parse(line); } catch { finish({ focused: false, reason: 'focus-unparsable' }); return; }
      if (data?.ok === true && data.found === true) {
        finish({
          focused: true,
          hwnd: data.hwnd ?? null,
          window: data.window ?? target,
          foreground: data.foreground === true,
          selected: data.selected === true,
          scrolled: data.scrolled === true,
        });
        return;
      }
      if (data?.ok === true) { finish({ focused: false, reason: 'missing' }); return; }
      finish({ focused: false, reason: data?.error || 'focus-exit-' + exitCode });
    });
  });
}

async function openExplorerForPath(target, stat, statError) {
  const missing = statError?.code === 'ENOENT' || statError?.code === 'ENOTDIR';
  if (stat?.isDirectory()) {
    const existing = await focusExistingExplorer(target, 'directory', false);
    if (existing.focused) return { status: 'focused', submitted: false, displayed: true, reused: true, ...existing };
    return { ...(await revealNativeLocation(target, target, false)), reused: false };
  }
  const parent = path.win32.dirname(target);
  const parentStat = await fs.stat(parent);
  if (!parentStat.isDirectory()) {
    const error = new Error('父路径不是目录：' + parent);
    error.code = 'ENOTDIR';
    throw error;
  }
  // This is the independent Explorer intent, not recovery from an app failure.
  const existing = await focusExistingExplorer(target, 'file', !missing);
  if (existing.focused) return { status: 'focused', submitted: false, displayed: true, reused: true, ...existing };
  return { ...(await revealNativeLocation(target, parent, !missing)), reused: false };
}

function nativeOperationError(error) {
  return {
    code: error.code || 'native-open-failed',
    nativeCode: error.nativeCode ?? null,
    message: error.message || String(error),
    exitCode: error.exitCode ?? null,
    stderr: error.stderr || '',
  };
}

export async function openNativePath(value, requested) {
  const target = validateNativePath(value);
  let stat, statError;
  try {
    stat = await fs.stat(target);
    if (!stat.isFile() && !stat.isDirectory()) {
      statError = Object.assign(new Error('仅支持普通文件或目录'), { code: 'not-regular-path', submitted: false });
    }
  } catch (cause) {
    statError = new Error(cause.code === 'ENOENT' || cause.code === 'ENOTDIR'
      ? '路径不存在：' + target : '无法访问路径：' + cause.message);
    statError.code = cause.code || 'path-unavailable';
    statError.submitted = false;
  }
  // 目录永远只有「打开文件夹」一路（过去两路都会开窗口）；文件按扩展名名单决定，名单外两路都走。
  const lists = await readExtLists();
  const fixed = stat && stat.isDirectory() ? ['explorer'] : operationsForTarget(target, lists);
  // requested 只在重试时作为「已知失败的那一路」传来，必须是 fixed 的子集，名单限制不可被绕过。
  let effective = fixed;
  if (Array.isArray(requested) && requested.length) {
    const subset = requested.filter(operation => fixed.includes(operation));
    if (subset.length) effective = subset;
  }
  // Start both intentions now. Neither launch waits for the other to fail.
  // Explicit retries can request only the operation that did not complete.
  const [program, explorer] = await Promise.allSettled([
    effective.includes('program')
      ? (statError ? Promise.reject(statError) : launchNativePath(target))
      : Promise.resolve(null),
    effective.includes('explorer')
      ? openExplorerForPath(target, stat, statError)
      : Promise.resolve(null),
  ]);
  const report = { program: null, explorer: null };
  if (effective.includes('program')) {
    report.program = program.status === 'fulfilled'
      ? { ok: true, ...program.value }
      : { ok: false, submitted: Object.prototype.hasOwnProperty.call(program.reason, 'submitted') ? program.reason.submitted : false,
        displayed: null, error: nativeOperationError(program.reason) };
  }
  if (effective.includes('explorer')) {
    report.explorer = explorer.status === 'fulfilled'
      ? { ok: true, ...explorer.value }
      : { ok: false, status: explorer.reason.status || 'failed', submitted: explorer.reason.submitted ?? false,
        path: explorer.reason.requestPath || target, displayed: null, error: nativeOperationError(explorer.reason) };
  }
  const ok = [report.program, report.explorer].filter(Boolean).every(result => result.ok);
  return { ok, ...report, ...(ok ? {} : { error: { code: 'open-operations-incomplete', message: '部分打开请求未完成' } }) };
}


/* ---------------- 当前 Turn 运行时长 + 强制终止（Host 侧） ---------------- */

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

const turnClockCache = new Map();
const TURN_CLOCK_CACHE_MS = 3000;
/** 同一轮内 turn 起点是常量：30 秒才校验一次，其余时间复用上次结果。 */
const TURN_START_REFRESH_MS = 30000;

/** 事件记录有两种形态：{type:'event',event:{...}} 或事件本体，两种都认。 */
function lastTurnStart(records) {
  if (!Array.isArray(records)) return 0;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const entry = records[index];
    const event = entry && entry.event ? entry.event : entry;
    if (!event || event.type !== 'turn/start') continue;
    const time = Number(event.time);
    if (Number.isFinite(time) && time > 0) return time;
  }
  return 0;
}

/** 读本会话最近一页事件，取「本轮 turn 的真实起点」。 */
async function readTurnStartedAt(controller, sessionId) {
  const page = await controller.events({
    address: { kind: 'session', sessionId },
    maxMessages: 1,
    turnWindow: { minMessages: 1, minTurns: 1 },
  }, new AbortController().signal);
  return lastTurnStart(page && page.records);
}

/** 读当前会话的「是否在运行 + 本 turn 起点」：列表定运行态，事件定起点，结果缓存 3 秒。 */
export async function readTurnClock(sessionId) {
  const now = Date.now();
  const cached = turnClockCache.get(sessionId);
  if (cached && now - cached.at < TURN_CLOCK_CACHE_MS) {
    return { ...cached.value, cached: true, serverNow: now };
  }

  const report = { running: false, startedAt: 0, source: 'none' };
  const controller = hostService('sessionController');
  if (!controller) {
    report.source = 'unavailable';
    turnClockCache.set(sessionId, { at: now, value: report, inspectedAt: 0 });
    return { ...report, cached: false, serverNow: now };
  }

  try {
    const signal = new AbortController().signal;
    const listed = await controller.list({}, signal);
    const items = listed && Array.isArray(listed.items) ? listed.items : [];
    const summary = items.find((item) => item && item.sessionId === sessionId);
    report.running = Boolean(summary && summary.running === true);
    report.source = 'list';
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  }

  let startedAt = 0;
  let anchor = 0;
  let inspectedAt = cached ? Number(cached.inspectedAt) || 0 : 0;

  if (report.running) {
    // 只有上一次也是运行中，才沿用旧起点；否则视为新一轮，重新开始。
    const sameRun = Boolean(cached && cached.value && cached.value.running === true);
    startedAt = sameRun ? Number(cached.value.startedAt) || 0 : 0;
    anchor = sameRun ? Number(cached.value.anchor) || 0 : 0;
    if (!anchor) anchor = now;

    if (!startedAt || now - inspectedAt >= TURN_START_REFRESH_MS) {
      try {
        const fromEvents = await readTurnStartedAt(controller, sessionId);
        if (fromEvents) {
          startedAt = fromEvents;
          report.source = 'events';
        }
      } catch (error) {
        report.error = error instanceof Error ? error.message : String(error);
      }
      // 成功或失败都算检查过：失败时不再每 3 秒重试，起点交给下面的锚点。
      inspectedAt = now;
    }

    // 事件读不到时用锚点（本轮第一次观测到运行的时刻），保证只增不减、不跳表。
    if (!startedAt) {
      startedAt = anchor;
      if (report.source !== 'events') report.source = 'observed';
    }
    report.startedAt = startedAt;
    report.anchor = anchor;
  }

  turnClockCache.set(sessionId, { at: now, value: report, inspectedAt });
  return { ...report, cached: false, serverNow: now };
}

/** 终端服务可能只挂在 Agent 作用域（预设内提供）：先取根，再按 Agent 取作用域。 */
function resolveTerminals(agent) {
  const root = hostService('terminals');
  if (root) return { terminals: root, source: 'root' };
  if (!agent) return { terminals: undefined, source: '' };
  const presets = hostService('agentPresets');
  if (presets && typeof presets.serviceFor === 'function') {
    try {
      const scoped = presets.serviceFor(agent, 'terminals');
      if (scoped) return { terminals: scoped, source: 'agent-scope' };
    } catch { /* 作用域不提供 terminals */ }
  }
  return { terminals: undefined, source: '' };
}

/**
 * 强制终止：先发官方中止信号，再把可能拖着不放的三层一起收掉——
 * 后台任务（jobs.kill）、终端进程（terminals.kill）、子代理（subagents.interrupt）。
 * 每层独立 try/catch：服务缺失或某层拒绝只记录，不影响其余步骤。
 */
export async function forceStopSession(sessionId) {
  const steps = [];
  const pushStep = (name, detail, ok) => { steps.push({ name, ok: ok === true, detail }); };

  const controller = hostService('sessionController');
  if (!controller) {
    pushStep('cancel', 'sessionController 不可用', false);
  } else {
    try {
      const value = controller.cancel({ sessionId });
      const accepted = Boolean(value && value.accepted === true);
      pushStep('cancel', accepted ? '已发出中止信号' : '中止请求未被接受', accepted);
    } catch (error) {
      pushStep('cancel', error instanceof Error ? error.message : String(error), false);
    }
  }

  const jobs = hostService('jobs');
  if (!jobs) {
    pushStep('jobs', 'jobs 服务不可用', false);
  } else {
    try {
      const views = jobs.list(sessionId) || [];
      let requested = 0;
      for (const view of views) {
        const id = view && (view.id ?? view.jobId);
        if (!id) continue;
        try {
          if (jobs.kill(id, sessionId, 'force-stop') === 'requested') requested += 1;
        } catch { /* 单个任务失败不影响其余 */ }
      }
      pushStep('jobs', '后台任务 ' + views.length + ' 个，已请求终止 ' + requested + ' 个', true);
    } catch (error) {
      pushStep('jobs', error instanceof Error ? error.message : String(error), false);
    }
  }

  const agents = hostService('agents');
  const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;

  if (!agent) {
    pushStep('terminals', '该会话没有常驻 Agent，跳过', true);
  } else {
    const resolved = resolveTerminals(agent);
    if (resolved.terminals) {
      try {
        const sessions = resolved.terminals.list(agent) || [];
        let killed = 0;
        for (const item of sessions) {
          const id = item && (item.id ?? item.terminalId ?? item.sessionId);
          if (!id) continue;
          try {
            await resolved.terminals.kill(agent, id, 'force-stop');
            killed += 1;
          } catch { /* 单个终端失败不影响其余 */ }
        }
        pushStep('terminals', '终端 ' + sessions.length + ' 个，已终止 ' + killed + ' 个（来源 ' + resolved.source + '）', true);
      } catch (error) {
        pushStep('terminals', error instanceof Error ? error.message : String(error), false);
      }
    } else {
      // 最后兜底：Web 终端控制器（侧边栏终端），不是模型 shell，但能关掉界面上的终端会话
      const controller = hostService('terminalController');
      if (!controller || typeof controller.list !== 'function' || typeof controller.close !== 'function') {
        pushStep('terminals', 'terminals 服务不可用（根、Agent 作用域、控制器都没有）', false);
      } else {
        try {
          const list = controller.list(sessionId) || [];
          let closed = 0;
          for (const item of list) {
            const id = item && (item.id ?? item.terminalId);
            if (!id) continue;
            try { await controller.close(agent, id); closed += 1; } catch { /* 单个失败忽略 */ }
          }
          pushStep('terminals', '终端控制器关闭 ' + closed + '/' + list.length + ' 个（来源 terminalController）', true);
        } catch (error) {
          pushStep('terminals', error instanceof Error ? error.message : String(error), false);
        }
      }
    }
  }

  const subagents = hostService('subagents');
  if (!subagents) {
    pushStep('subagents', 'subagents 服务不可用', false);
  } else {
    try {
      const children = (await subagents.listChildren(sessionId)) || [];
      let interrupted = 0;
      for (const child of children) {
        const id = child && child.id;
        if (!id) continue;
        try {
          subagents.interrupt(id, { kind: 'user', parentSessionId: sessionId });
          interrupted += 1;
        } catch { /* 单个子代理失败不影响其余 */ }
      }
      pushStep('subagents', '子代理 ' + children.length + ' 个，已中断 ' + interrupted + ' 个', true);
    } catch (error) {
      pushStep('subagents', error instanceof Error ? error.message : String(error), false);
    }
  }

  turnClockCache.delete(sessionId);
  return { steps };
}

export async function readState() {
  const file = patchPath();
  const cookieSettings = await readCookieCleanupSettings();
  const exists = existsSync(file);
  const text = exists ? await fs.readFile(file, 'utf8') : '';
  return {
    enabled: !text.includes(BLOCK_START),
    agentsExists: existsSync(AGENTS_FILE),
    agentsPath: AGENTS_FILE,
    ...(await readNativeSettings()),
    ...(await readExtLists()),
    balanceBadge: await readBalanceBadge(),
    balanceIntervalMinutes: await readBalanceInterval(),
    forceStop: await readForceStopEnabled(),
    blockUpdate: await readBlockUpdate(),
    updateYmlPath: appUpdateYmlPath(),
    updateYmlExists: existsSync(appUpdateYmlPath()),
    cookieAutoClean: cookieSettings.enabled,
    cookieKeep: cookieSettings.keep,
    cookieCleanMin: cookieSettings.min,
    cookieCleanup: await readCookieCleanupReport(),
    exists,
    patchPath: file,
    exe: exePath(),
  };
}

export async function writeEnabled(enabled) {
  const file = patchPath();
  if (!existsSync(file)) throw new Error('找不到 profile patch：' + file);

  const text = await fs.readFile(file, 'utf8');
  const hasBlock = text.includes(BLOCK_START);
  let next = text;

  if (enabled) {
    const start = text.indexOf(BLOCK_START);
    if (start >= 0) {
      const end = text.indexOf(BLOCK_END, start);
      const cut = end >= 0 ? end + BLOCK_END.length : text.length;
      const before = text.slice(0, start).replace(/\s+$/, '\n');
      const after = text.slice(cut).replace(/^\s+/, '');
      next = before + after;
    }
  } else if (!hasBlock) {
    next = text.replace(/\s*$/, '\n\n') + disabledBlock();
  }

  if (next === text) return { changed: false, backup: null };

  const bak = file + '.bak-lqconfig-' + stamp();
  await fs.copyFile(file, bak);
  await pruneBackups(file);
  await fs.writeFile(file, next, 'utf8');
  return { changed: true, backup: bak };
}







/** 找本机可用的文本编辑器：优先 VS Code，最后退回系统记事本。 */
function findEditor() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    'C:\\Program Files\\Microsoft VS Code\\Code.exe',
    path.join(local, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
    path.join(local, 'Programs', 'Notepad++', 'notepad++.exe'),
    'C:\\Program Files\\Notepad++\\notepad++.exe',
  ];
  for (const exe of candidates) {
    if (exe && existsSync(exe)) return exe;
  }
  return 'C:\\Windows\\notepad.exe';
}

/** 用本机编辑器打开 AGENTS.md，方便直接编辑全局规则。 */
export async function openAgentsFile() {
  if (!existsSync(AGENTS_FILE)) throw new Error('AGENTS.md 不存在：' + AGENTS_FILE);
  if (process.platform !== 'win32') throw new Error('当前平台不支持：' + process.platform);
  const editor = findEditor();
  try {
    const logFile = path.join(os.tmpdir(), 'dsh-lqconfig-open-agents.log');
    await fs.appendFile(logFile, new Date().toISOString() + ' editor=' + editor + '\n', 'utf8');
  } catch { /* 日志失败不影响打开 */ }
  // DSH 宿主带 ELECTRON_RUN_AS_NODE=1，子进程会继承；不清理的话 VS Code 会退化成
  // 「Node 执行脚本」，把 AGENTS.md 当 JS 跑而不是打开编辑器。
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(editor, [AGENTS_FILE], { detached: true, stdio: 'ignore', windowsHide: false, env });
  child.on('error', () => { /* 编辑器启动失败时静默，前端不阻塞 */ });
  child.unref();
  return { path: AGENTS_FILE, editor };
}

async function restartApp() {
  const exe = exePath();
  if (!existsSync(exe)) throw new Error('找不到应用可执行文件：' + exe);

  // 旧写法（wscript → cmd → start exe）在宿主里必然把 EXE 起成纯 Node：
  // 宿主自己是 ELECTRON_RUN_AS_NODE=1 跑的，cmd 和 start 全继承这个变量，
  // 新实例没有窗口、立刻退出 —— 表现就是「只关闭不打开」。
  // 手动点 restart-dsh.vbs 正常，是因为它由 explorer 拉起，环境干净。
  // 现在交给独立助手进程：它自己以 Node 模式跑，拉起 EXE 前把变量洗掉。
  const helper = fileURLToPath(new URL('./restart-helper.mjs', import.meta.url));
  const args = [helper, exe];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: path.dirname(helper),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.unref();
  return { exe, helper, pid: child.pid };
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

let exitHookInstalled = false;

/** 启动后多久预热代理（毫秒）。延迟避开 DSH 启动高峰，失败不影响启动。 */
const WARMUP_DELAY_MS = 8000;


// —— 本地认证 Cookie：应用关闭后清理 ——
// 为什么不在运行时清：应用运行时 Network\Cookies 被 Chromium 独占锁定；host 插件又跑在
// ELECTRON_RUN_AS_NODE 的独立进程里，拿不到 Electron 的 session API（已实测失败）。
// 做法：启动时拉起一个脱离父进程的 python 清理器，stdin 接在 host 的管道上；host 退出
// （含被强杀）时管道关闭，清理器再动手，此时数据库已解锁。
// 背景：dsh-auth-* 的名字绑了 host:port、桌面版每次启动端口随机、浏览器又不按端口隔离
// Cookie，于是每启动一次多一条，攒到约 70 条会顶破 Node 的 16 KB 请求头上限。

const COOKIE_CLEANUP_REPORT = fileURLToPath(new URL('./cookie-cleanup.json', import.meta.url));
const COOKIE_CLEANUP_HELPER = fileURLToPath(new URL('./cleanup-cookies.py', import.meta.url));

async function readCookieCleanupSettings() {
  const value = await readStateFile();
  const rawKeep = Number.isFinite(value.cookieKeep) ? Math.trunc(value.cookieKeep) : 2;
  const rawMin = Number.isFinite(value.cookieCleanMin) ? Math.trunc(value.cookieCleanMin) : 30;
  return {
    enabled: value.cookieAutoClean !== false,
    keep: Math.max(1, Math.min(10, rawKeep)),
    min: Math.max(1, Math.min(1000, rawMin)),
  };
}

async function readCookieCleanupReport() {
  try {
    const text = await fs.readFile(COOKIE_CLEANUP_REPORT, 'utf8');
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function resolveRuntimePython() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const bundled = path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe');
  if (existsSync(bundled)) return bundled;
  return 'python.exe';
}

async function writeCookieCleanupSettings(patch) {
  const current = await readStateFile();
  if (typeof patch.enabled === 'boolean') current.cookieAutoClean = patch.enabled;
  if (Number.isFinite(patch.keep)) current.cookieKeep = Math.max(1, Math.min(10, Math.trunc(patch.keep)));
  if (Number.isFinite(patch.min)) current.cookieCleanMin = Math.max(1, Math.min(1000, Math.trunc(patch.min)));
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return readCookieCleanupSettings();
}

let cookieWatcher = null;

/** 停掉守护进程（开关关闭或插件卸载时调用）。 */
function stopCookieCleanupWatcher() {
  if (!cookieWatcher) return false;
  try { cookieWatcher.kill(); } catch { /* 尽力而为 */ }
  cookieWatcher = null;
  return true;
}

/** 按开关状态拉起或停掉守护进程：开=在跑，关=不跑。 */
function ensureCookieCleanupWatcher(enabled) {
  if (!enabled) return stopCookieCleanupWatcher();
  if (cookieWatcher) return false;
  try {
    const child = spawn(
      resolveRuntimePython(),
      [COOKIE_CLEANUP_HELPER, '--state', nativeStatePath, '--report', COOKIE_CLEANUP_REPORT],
      { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
    );
    child.on('error', () => {});
    child.on('exit', () => { if (cookieWatcher === child) cookieWatcher = null; });
    child.unref();
    cookieWatcher = child;
    return true;
  } catch {
    return false;
  }
}

export function apply(ctx) {
  pluginContext = ctx;
  ctx.effect(() => () => { if (pluginContext === ctx) pluginContext = null; }, 'dsh-lqconfig: host context');
  // 插件卸载时停掉内核并还原系统代理，避免遗留孤儿进程 / 指向死端口的代理配置
  ctx.effect(() => () => {
    proxy.stopSync();
    sysproxy.disableSystemProxySync();
  }, 'dsh-lqconfig: proxy cleanup');


  // 开关打开时，启动后自动预热内核；延迟秒数走设置项 warmupSeconds（默认 8 秒），不阻塞 apply
  let warmupTimer = null;
  let warmupDisposed = false;
  void proxy.readSettings()
    .then((settings) => {
      const sec = Number(settings.warmupSeconds);
      return Number.isFinite(sec) ? Math.max(0, Math.min(600, sec)) * 1000 : WARMUP_DELAY_MS;
    })
    .catch(() => WARMUP_DELAY_MS)
    .then((delayMs) => {
      if (warmupDisposed) return;
      warmupTimer = setTimeout(() => {
        warmupTimer = null;
        void proxy.readSettings()
          .then(async (settings) => {
            if (!settings.enabled || !settings.url) { await syncProxyEndpoint(); return undefined; }
            const started = await proxy.ensure();
            await syncProxyEndpoint();
            // 内核起来后：打开系统代理开关 + 拉起看门狗（看门狗只负责「内核消失时还原」）
            try {
              await sysproxy.enableSystemProxy(settings.port);
              await sysproxy.startWatchdog();
            } catch (error) {
              try { ctx.logger?.warn?.('[dsh-lqconfig] 系统代理开启失败：' + (error && error.message ? error.message : error)); } catch { /* 忽略 */ }
            }
            return started;
          })
          .catch((error) => {
            void syncProxyEndpoint().catch(() => {});
            try { ctx.logger?.warn?.('[dsh-lqconfig] 代理预热失败：' + (error && error.message ? error.message : error)); } catch { /* 忽略 */ }
          });
      }, delayMs);
    });
  ctx.effect(() => () => {
    warmupDisposed = true;
    if (warmupTimer !== null) { clearTimeout(warmupTimer); warmupTimer = null; }
  }, 'dsh-lqconfig: proxy warmup');

  // 状态文件心跳：改端口、定时刷新、异常重启内核等任何路径漏写，都在 30 秒内自动纠正，
  // 保证 proxy-url.ps1 读到的永远是当前真实地址（端口以下发文件为准）。
  const endpointTimer = setInterval(() => { void syncProxyEndpoint().catch(() => {}); }, 30 * 1000);
  ctx.effect(() => () => clearInterval(endpointTimer), 'dsh-lqconfig: proxy endpoint heartbeat');

  // 代理体检：首次 15 秒后测一次，之后每 60 秒一次；结果给状态接口与左下角徽标用
  let healthDisposed = false;
  let healthFirstTimer = setTimeout(() => {
    healthFirstTimer = null;
    void probeHealth();
  }, HEALTH_FIRST_DELAY_MS);
  const healthTimer = setInterval(() => { if (!healthDisposed) void probeHealth(); }, HEALTH_TICK_MS);
  ctx.effect(() => () => {
    healthDisposed = true;
    if (healthFirstTimer !== null) { clearTimeout(healthFirstTimer); healthFirstTimer = null; }
    clearInterval(healthTimer);
  }, 'dsh-lqconfig: proxy health probe');

  // 定时刷新订阅：每 10 分钟检查一次，只有超过 refreshMinutes 才真正刷新并重启内核
  // （看门狗有 8 秒宽限期，内核重启不会被误判成「死掉」）
  const REFRESH_TICK_MS = 10 * 60 * 1000;
  const refreshTimer = setInterval(() => {
    void proxy.refreshIfExpired()
      .then((result) => {
        if (result && result.refreshed) {
          try { ctx.logger?.info?.('[dsh-lqconfig] 订阅已自动刷新：' + result.node); } catch { /* 忽略 */ }
        }
      })
      .catch((error) => {
        try { ctx.logger?.warn?.('[dsh-lqconfig] 自动刷新失败：' + (error && error.message ? error.message : error)); } catch { /* 忽略 */ }
      });
  }, REFRESH_TICK_MS);
  ctx.effect(() => () => clearInterval(refreshTimer), 'dsh-lqconfig: provider auto-refresh');

  // 拉起“关闭后清理”守护进程；state.json 里 cookieAutoClean=false 可关闭
  ctx.effect(() => {
    let disposed = false;
    void readCookieCleanupSettings()
      .then((settings) => {
        if (disposed) return;
        ensureCookieCleanupWatcher(settings.enabled);
      })
      .catch(() => {});
    return () => { disposed = true; stopCookieCleanupWatcher(); };
  }, 'dsh-lqconfig: cookie cleanup watcher');

  // 按 state.json 校正更新配置文件的位置：重装/升级应用后自动恢复屏蔽状态
  ctx.effect(() => {
    let disposed = false;
    void readBlockUpdate()
      .then((enabled) => (disposed ? undefined : syncUpdateBlock(enabled)))
      .catch((error) => {
        try { ctx.logger?.warn?.('[dsh-lqconfig] 屏蔽版本更新同步失败：' + (error && error.message ? error.message : error)); } catch { /* 忽略 */ }
      });
    return () => { disposed = true; };
  }, 'dsh-lqconfig: update block sync');
  // 关窗口/退应用时即使插件 Dispose 没跑到，Node 退出也会同步收尾
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      try { proxy.stopSync(); } catch { /* 尽力而为 */ }
      try { sysproxy.disableSystemProxySync(); } catch { /* 尽力而为 */ }
    });
  }
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const route = url.pathname.replace(ROUTE_PREFIX, '') || '/';
          try {
            if (req.method === 'GET' && route === '/api/state') {
              return sendJson(res, 200, { ok: true, ...(await readState()) });
            }
            if (req.method === 'GET' && route === '/api/balance') {
              return sendJson(res, 200, await readBalance());
            }
            if (req.method === 'POST' && route === '/api/balance-enabled') {
              const body = await readBody(req);
              if (typeof body.enabled !== 'boolean') {
                return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
              }
              return sendJson(res, 200, { ok: true, ...(await writeBalanceBadge(body.enabled)) });
            }
            if (req.method === 'POST' && route === '/api/balance-interval') {
              const body = await readBody(req);
              try {
                return sendJson(res, 200, { ok: true, ...(await writeBalanceInterval(body.minutes)) });
              } catch (error) {
                return sendJson(res, 400, {
                  ok: false,
                  error: String(error && error.message ? error.message : error),
                });
              }
            }
            if (req.method === 'POST' && route === '/api/set') {
              const body = await readBody(req);
              if (typeof body.enabled !== 'boolean') {
                return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
              }
              const result = await writeEnabled(body.enabled);
              return sendJson(res, 200, { ok: true, ...result, ...(await readState()) });
            }
            if (req.method === 'POST' && route === '/api/open-agents') {
              try {
                return sendJson(res, 200, { ok: true, ...(await openAgentsFile()) });
              } catch (error) {
                return sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) });
              }
            }
            if (req.method === 'POST' && (route === '/api/native-setting' || route === '/api/native-open')) {
              if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
                return sendJson(res, 415, { ok: false, error: '此接口需要 application/json' });
              }
              const body = await readBody(req);
              if (route === '/api/native-setting') {
                const hasEnabled = typeof body.enabled === 'boolean';
                const hasLists = body.folderOnlyExts !== undefined || body.programOnlyExts !== undefined;
                if (body.enabled !== undefined && !hasEnabled) return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
                if (!hasEnabled && !hasLists) return sendJson(res, 400, { ok: false, error: '需要 enabled 或扩展名名单' });
                const result = {};
                if (hasEnabled) Object.assign(result, await writeNativeSettings(body.enabled));
                if (hasLists) {
                  try {
                    Object.assign(result, await writeExtLists({
                      folderOnlyExts: body.folderOnlyExts,
                      programOnlyExts: body.programOnlyExts,
                    }));
                  } catch (error) {
                    return sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) });
                  }
                }
                return sendJson(res, 200, { ok: true, ...result, ...(await readNativeSettings()), ...(await readExtLists()) });
              }
              const nativeSettings = await readNativeSettings();
              if (!nativeSettings.openNative) {
                return sendJson(res, 409, { ok: false, code: 'native-disabled', submitted: false, displayed: null, error: '系统打开开关已关闭' });
              }
              try { validateNativePath(body.path); }
              catch (error) { return sendJson(res, 400, { ok: false, submitted: false, displayed: null, error: error.message }); }
              const operations = body.operations;
              if (operations !== undefined && (!Array.isArray(operations) || operations.length === 0 || operations.length > 2 ||
                  new Set(operations).size !== operations.length || operations.some(value => value !== 'program' && value !== 'explorer'))) {
                return sendJson(res, 400, { ok: false, error: 'operations 仅接受 program、explorer' });
              }
              const result = await openNativePath(body.path, operations);
              return sendJson(res, result.ok ? 200 : 500, result);
            }
            if (route.startsWith('/api/proxy/')) {
              const action = route.slice('/api/proxy/'.length);
              if (req.method === 'GET' && action === 'state') {
                const settings = await proxy.readSettings();
                let host = '';
                try { host = settings.url ? new URL(settings.url).host : ''; } catch { host = ''; }
                return sendJson(res, 200, {
                  ok: true,
                  ...(await proxy.status()),
                  health: proxyHealth,
                  failover: failoverSnapshot(),
                  systemProxy: sysproxy.getCachedSystemProxy(),
                  warmupSeconds: settings.warmupSeconds,
                  airports: proxy.airportList(),
                  commonRegions: proxy.commonRegions(),
                  hasUrl: Boolean(settings.url),
                  host,
                  url: settings.url ? host + '（已保存）' : '',
                  endpointFile: PROXY_ENDPOINT_FILE,
                });
              }
              if (req.method === 'GET' && action === 'regions') {
                return sendJson(res, 200, {
                  ok: true,
                  regions: await proxy.listRegions(),
                  common: proxy.commonRegions(),
                });
              }
              if (req.method === 'GET' && action === 'nodes') {
                const settings = await proxy.readSettings();
                const { entries } = await proxy.refreshProvider(settings, false);
                return sendJson(res, 200, {
                  ok: true,
                  nodes: entries.map((entry) => ({ name: entry.name, region: proxy.regionOf(entry.name) })),
                });
              }
              if (req.method === 'GET' && action === 'yt-delay') {
                const force = url.searchParams.get('force') === '1';
                return sendJson(res, 200, { ok: true, ...(await measureYtDelay(force)) });
              }
              if (req.method === 'POST' && action === 'set') {
                const body = await readBody(req);
                const patch = {};
                if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
                if (typeof body.url === 'string') patch.url = body.url;
                if (Array.isArray(body.regions)) patch.regions = body.regions;
                if (typeof body.port === 'number') patch.port = body.port;
                if (typeof body.refreshMinutes === 'number') patch.refreshMinutes = body.refreshMinutes;
                if (typeof body.warmupSeconds === 'number') patch.warmupSeconds = body.warmupSeconds;
                if (typeof body.airport === 'string') {
                  if (!proxy.airportList().some((item) => item.id === body.airport)) {
                    return sendJson(res, 400, { ok: false, error: '机场类型无效' });
                  }
                  patch.airport = body.airport;
                }
                const before = await proxy.readSettings();
                const wasRunning = (await proxy.status()).running;
                const settings = await proxy.writeSettings(patch);
                if (settings.enabled === false) await proxy.stop();
                // 端口变了内核不会自己搬家：原来在跑就按新端口重启一次，并刷新状态文件，
                // 避免「设置已保存、界面显示未运行、脚本读到空地址」的假故障。
                let portRestarted = false;
                if (settings.enabled !== false && settings.url && before.port !== settings.port && wasRunning) {
                  try { await proxy.ensure(); portRestarted = true; } catch (error) {
                    try { ctx.logger?.warn?.('[dsh-lqconfig] 端口变更后重启内核失败：' + (error && error.message ? error.message : error)); } catch { /* 忽略 */ }
                  }
                }
                await syncProxyEndpoint();
                if (portRestarted) void probeHealth();
                return sendJson(res, 200, { ok: true, portRestarted, ...(await proxy.status()) });
              }
              if (req.method === 'POST' && action === 'ensure') {
                const body = await readBody(req);
                const ensured = await proxy.ensure(body && body.force === true);
                await syncProxyEndpoint();
                void probeHealth();
                return sendJson(res, 200, { ok: true, ...ensured });
              }
              if (req.method === 'POST' && action === 'stop') {
                const stopped = await proxy.stop();
                await syncProxyEndpoint();
                void probeHealth();
                return sendJson(res, 200, { ok: true, ...stopped });
              }
              if (req.method === 'GET' && action === 'system-proxy') {
                return sendJson(res, 200, { ok: true, ...(await sysproxy.systemProxyStatus()) });
              }
              if (req.method === 'POST' && action === 'system-proxy') {
                const body = await readBody(req);
                if (body && body.enabled === true) {
                  await sysproxy.enableSystemProxy();
                } else {
                  await sysproxy.disableSystemProxy();
                }
                return sendJson(res, 200, { ok: true, ...(await sysproxy.systemProxyStatus()) });
              }
              return sendJson(res, 404, { ok: false, error: 'not found' });
            }
            if (req.method === 'GET' && route === '/api/diag') {
              const names = ['sessionController', 'jobs', 'terminals', 'agents', 'subagents', 'agentPresets', 'terminalController', 'approval'];
              const services = {};
              for (const name of names) services[name] = Boolean(hostService(name));
              const sessionId = url.searchParams.get('sessionId') || '';
              let scope = null;
              if (isSessionId(sessionId)) {
                const agents = hostService('agents');
                const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
                scope = { agent: Boolean(agent), terminalsSource: agent ? resolveTerminals(agent).source : '' };
              }
              return sendJson(res, 200, { ok: true, services, scope });
            }
            if (req.method === 'GET' && route === '/api/turn-clock') {
              const sessionId = url.searchParams.get('sessionId') || '';
              if (!isSessionId(sessionId)) return sendJson(res, 400, { ok: false, error: 'sessionId 无效' });
              return sendJson(res, 200, { ok: true, ...(await readTurnClock(sessionId)) });
            }
            if (req.method === 'POST' && route === '/api/force-stop') {
              const body = await readBody(req);
              if (!isSessionId(body.sessionId)) return sendJson(res, 400, { ok: false, error: 'sessionId 无效' });
              const result = await forceStopSession(body.sessionId);
              return sendJson(res, 200, { ok: true, sessionId: body.sessionId, ...result });
            }
            if (req.method === 'POST' && route === '/api/force-stop-setting') {
              const body = await readBody(req);
              if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
              return sendJson(res, 200, { ok: true, ...(await writeForceStopEnabled(body.enabled)), ...(await readState()) });
            }
            if (req.method === 'POST' && route === '/api/update-block') {
              const body = await readBody(req);
              if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
              try {
                const saved = await writeBlockUpdate(body.enabled);
                const applied = await syncUpdateBlock(body.enabled);
                return sendJson(res, 200, { ok: true, ...saved, ...applied, ...(await readState()) });
              } catch (error) {
                return sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) });
              }
            }
            if (req.method === 'POST' && route === '/api/cookie-clean') {
              const body = await readBody(req);
              const patch = {};
              if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
              const keep = Number(body.keep);
              if (Number.isFinite(keep)) patch.keep = keep;
              const min = Number(body.min);
              if (Number.isFinite(min)) patch.min = min;
              const saved = await writeCookieCleanupSettings(patch);
              // 开关变化即时生效：开→拉起，关→结束
              ensureCookieCleanupWatcher(saved.enabled);
              return sendJson(res, 200, {
                ok: true,
                cookieAutoClean: saved.enabled,
                cookieKeep: saved.keep,
                cookieCleanMin: saved.min,
                cookieCleanup: await readCookieCleanupReport(),
              });
            }
            if (req.method === 'POST' && route === '/api/restart') {
              return sendJson(res, 200, { ok: true, ...(await restartApp()) });
            }
            return sendJson(res, 404, { ok: false, error: 'not found' });
          } catch (error) {
            return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
    'dsh-lqconfig: routes',
  );
}

