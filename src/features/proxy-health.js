/**
 * 代理体检 + 自动故障转移 + 代理地址状态文件。
 *
 * 旧版体检只把结果画到界面上（红点），没有任何人去做「换节点」这个动作，
 * 节点挂掉后整条代理会一直断着，直到用户自己发现并手动重测。
 * 这里补上动作：
 *   - 连不通，或延迟超过 FAILOVER_SLOW_MS；
 *   - 异常连续持续 FAILOVER_HOLD_MS（约 1 分钟）才动手，躲开偶发抖动；
 *   - 恢复严格限制在用户勾选的偏好地区内，不跨到没勾选的地区；
 *   - 成功进短冷却，失败进长退避，避免每 30 秒狂切一次把网络搞乱。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as proxy from '../../proxy.js';
import { PROXY_ENDPOINT_FILE } from '../lib/paths.js';
import { log } from '../lib/host.js';

const YT_DELAY_TARGET = 'https://www.youtube.com/generate_204';
const YT_DELAY_CACHE_MS = 3000;
let ytDelayCache = { at: 0, data: null };

/** 测当前节点访问 YouTube 的真实耗时（毫秒）；带 3 秒缓存，force 时重新测 */
export async function measureYtDelay(force) {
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
export let proxyHealth = { at: 0, running: false, ok: null, delay: null };
export const HEALTH_TICK_MS = 30 * 1000;
export const HEALTH_FIRST_DELAY_MS = 15 * 1000;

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
export function failoverSnapshot() {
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
  log(level, message);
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
export async function probeHealth() {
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
 * 当前代理地址的状态文件 —— 本机脚本/插件读取它拿 lqconfig 代理地址，
 * 避免各处把端口写死。只写一个位置，内容随代理启停与端口变化刷新。
 */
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
