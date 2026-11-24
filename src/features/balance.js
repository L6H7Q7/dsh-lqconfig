/**
 * 余额显示：调本插件自带的 scripts/balance.ps1 -Json，带 20 秒缓存。
 */
import { spawn } from 'node:child_process';
import { balanceScriptPath } from '../lib/paths.js';
import { readStateFile, writeStateFile } from '../lib/state.js';
import { sendJson, readBody, errorText } from '../lib/http.js';

const BALANCE_CACHE_MS = 20_000;   // 20 秒内并发去重，降低平台请求频率
const BALANCE_TIMEOUT_MS = 20_000;
let balanceCache = { at: 0, data: null };

/** 左下角余额徽标开关：默认开启；state.json 里缺键时也视为开启 */
export async function readBalanceBadge() {
  const value = await readStateFile();
  return typeof value.balanceBadge === 'boolean' ? value.balanceBadge : true;
}

export async function writeBalanceBadge(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  await writeStateFile({ balanceBadge: enabled });
  return { balanceBadge: enabled };
}

/** 余额轮询间隔（分钟）：1–60；缺键或非法值回落 1 分钟 */
export async function readBalanceInterval() {
  const value = await readStateFile();
  const minutes = Number(value.balanceIntervalMinutes);
  return Number.isFinite(minutes) && minutes >= 1 && minutes <= 60 ? Math.round(minutes) : 1;
}

export async function writeBalanceInterval(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value < 1 || value > 60) {
    throw new Error('间隔必须是 1–60 之间的分钟数');
  }
  const rounded = Math.round(value);
  await writeStateFile({ balanceIntervalMinutes: rounded });
  return { balanceIntervalMinutes: rounded };
}

/** 余额取数：pwsh 只用 PATH 名，不硬编码 WindowsApps 下带版本号的绝对路径 */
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

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  return {
    balanceBadge: await readBalanceBadge(),
    balanceIntervalMinutes: await readBalanceInterval(),
  };
}

export const routes = [
  {
    method: 'GET',
    path: '/api/balance',
    handle: async (req, res) => sendJson(res, 200, await readBalance()),
  },
  {
    method: 'POST',
    path: '/api/balance-enabled',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
      }
      return sendJson(res, 200, { ok: true, ...(await writeBalanceBadge(body.enabled)) });
    },
  },
  {
    method: 'POST',
    path: '/api/balance-interval',
    handle: async (req, res) => {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, { ok: true, ...(await writeBalanceInterval(body.minutes)) });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorText(error) });
      }
    },
  },
];
