/**
 * 本地认证 Cookie：应用关闭后清理。
 *
 * 为什么不在运行时清：应用运行时 Network\Cookies 被 Chromium 独占锁定；host 插件又跑在
 * ELECTRON_RUN_AS_NODE 的独立进程里，拿不到 Electron 的 session API（已实测失败）。
 * 做法：启动时拉起一个脱离父进程的 python 清理器，stdin 接在 host 的管道上；host 退出
 * （含被强杀）时管道关闭，清理器再动手，此时数据库已解锁。
 * 背景：dsh-auth-* 的名字绑了 host:port、桌面版每次启动端口随机、浏览器又不按端口隔离
 * Cookie，于是每启动一次多一条，攒到约 70 条会顶破 Node 的 16 KB 请求头上限。
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { nativeStatePath, COOKIE_CLEANUP_REPORT, COOKIE_CLEANUP_HELPER } from '../lib/paths.js';
import { readStateFile } from '../lib/state.js';
import { sendJson, readBody } from '../lib/http.js';

export async function readCookieCleanupSettings() {
  const value = await readStateFile();
  const rawKeep = Number.isFinite(value.cookieKeep) ? Math.trunc(value.cookieKeep) : 2;
  const rawMin = Number.isFinite(value.cookieCleanMin) ? Math.trunc(value.cookieCleanMin) : 30;
  return {
    enabled: value.cookieAutoClean !== false,
    keep: Math.max(1, Math.min(10, rawKeep)),
    min: Math.max(1, Math.min(1000, rawMin)),
  };
}

export async function readCookieCleanupReport() {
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

export async function writeCookieCleanupSettings(patch) {
  const current = await readStateFile();
  if (typeof patch.enabled === 'boolean') current.cookieAutoClean = patch.enabled;
  if (Number.isFinite(patch.keep)) current.cookieKeep = Math.max(1, Math.min(10, Math.trunc(patch.keep)));
  if (Number.isFinite(patch.min)) current.cookieCleanMin = Math.max(1, Math.min(1000, Math.trunc(patch.min)));
  await fs.writeFile(nativeStatePath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return readCookieCleanupSettings();
}

let cookieWatcher = null;

/** 停掉守护进程（开关关闭或插件卸载时调用）。 */
export function stopCookieCleanupWatcher() {
  if (!cookieWatcher) return false;
  try { cookieWatcher.kill(); } catch { /* 尽力而为 */ }
  cookieWatcher = null;
  return true;
}

/** 按开关状态拉起或停掉守护进程：开=在跑，关=不跑。 */
export function ensureCookieCleanupWatcher(enabled) {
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

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  const settings = await readCookieCleanupSettings();
  return {
    cookieAutoClean: settings.enabled,
    cookieKeep: settings.keep,
    cookieCleanMin: settings.min,
    cookieCleanup: await readCookieCleanupReport(),
  };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/cookie-clean',
    handle: async (req, res) => {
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
    },
  },
];
