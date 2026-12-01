/**
 * 路径与常量：插件内所有「东西放在哪」都在这里，其余模块只管 import。
 *
 * 站点注意：本文件在 src/lib/ 下，插件根目录是上上层，所以统一用 rootPath() 拼，
 * 不要在别处写 new URL('./xxx', import.meta.url) —— 文件一搬家就指错地方。
 */
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));      // .../src/lib
export const PLUGIN_ROOT = path.dirname(path.dirname(HERE));    // 插件根目录

/** 拼插件根目录下的路径 */
export function rootPath(...parts) {
  return path.join(PLUGIN_ROOT, ...parts);
}

/** DSH 用户目录（~/.dsh），可用 DSH_HOME 覆盖 */
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/** profile 的 cordis 补丁文件（「隐藏 API」开关改的就是它） */
export function patchPath() {
  return path.join(dshHome(), 'profiles', 'desktop', 'cordis.patch.yml');
}

/** 用户全局指令文件；左下角入口与状态显示都看它 */
export const AGENTS_FILE = path.join(dshHome(), 'AGENTS.md');

/** 本插件自己的开关状态（openNative / balanceBadge / forceStop / cookie* …） */
export const nativeStatePath = rootPath('state.json');

/** HTTP 路由前缀（同源，供设置页「LQ配置」使用） */
export const ROUTE_PREFIX = '/dsh-lqconfig';

/**
 * 桌面版主程序：没有任何写死的路径，全从运行环境推。
 *   1. DSH_DESKTOP_EXE 环境变量（可手动指定）
 *   2. 宿主进程自己的 exe（Electron 主进程里就是 DSH 主程序）
 *   3. 从 process.resourcesPath（...\resources）往上一级找
 * 都推不出来就返回空串，调用方据此报错，不会去猜别的机器的安装位置。
 */
export function exePath() {
  if (process.env.DSH_DESKTOP_EXE) return process.env.DSH_DESKTOP_EXE;
  const execPath = process.execPath || '';
  if (/DeepSeek Harness\.exe$/i.test(execPath)) return execPath;
  const resources = process.resourcesPath;
  if (resources) {
    const candidate = path.join(path.dirname(resources), 'DeepSeek Harness.exe');
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

/** 桌面版更新源配置文件：主进程只在它存在时才认为「有更新源」；推不出主程序时返回空串 */
export function appUpdateYmlPath() {
  const exe = exePath();
  return exe ? path.join(path.dirname(exe), 'resources', 'app-update.yml') : '';
}

/** 屏蔽期间文件存放在插件目录，原样保留；关闭开关即放回原处 */
export function parkedUpdateYmlPath() {
  return rootPath('update-blocked', 'app-update.yml');
}

export const balanceScriptPath = rootPath('scripts', 'balance.ps1');
export const focusScriptPath = rootPath('scripts', 'focus-explorer.ps1');
export const COOKIE_CLEANUP_REPORT = rootPath('cookie-cleanup.json');
export const COOKIE_CLEANUP_HELPER = rootPath('cleanup-cookies.py');
export const RESTART_HELPER = rootPath('restart-helper.mjs');
