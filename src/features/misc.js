/**
 * 杂项：用本机编辑器打开 AGENTS.md、重启应用。
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { AGENTS_FILE, exePath, RESTART_HELPER } from '../lib/paths.js';
import { sendJson, errorText } from '../lib/http.js';

/** 找本机可用的文本编辑器：优先 VS Code，最后退回系统记事本（全部按环境变量推，不写死盘符） */
function findEditor() {
  const local = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    local ? path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe') : '',
    path.join(programFiles, 'Microsoft VS Code', 'Code.exe'),
    path.join(programFilesX86, 'Microsoft VS Code', 'Code.exe'),
    local ? path.join(local, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe') : '',
    local ? path.join(local, 'Programs', 'Notepad++', 'notepad++.exe') : '',
    path.join(programFiles, 'Notepad++', 'notepad++.exe'),
  ];
  for (const exe of candidates) {
    if (exe && existsSync(exe)) return exe;
  }
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'notepad.exe');
}

/** 用本机编辑器打开 AGENTS.md，方便直接编辑全局规则；文件不存在就先建一个空的。 */
export async function openAgentsFile() {
  if (process.platform !== 'win32') throw new Error('当前平台不支持：' + process.platform);
  let created = false;
  if (!existsSync(AGENTS_FILE)) {
    await fs.mkdir(path.dirname(AGENTS_FILE), { recursive: true });
    await fs.writeFile(AGENTS_FILE, '', 'utf8');
    created = true;
  }
  const editor = findEditor();
  try {
    const logFile = path.join(os.tmpdir(), 'dsh-lqconfig-open-agents.log');
    await fs.appendFile(logFile, new Date().toISOString() + ' editor=' + editor + ' created=' + created + '\n', 'utf8');
  } catch { /* 日志失败不影响打开 */ }
  // DSH 宿主带 ELECTRON_RUN_AS_NODE=1，子进程会继承；不清理的话 VS Code 会退化成
  // 「Node 执行脚本」，把 AGENTS.md 当 JS 跑而不是打开编辑器。
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(editor, [AGENTS_FILE], { detached: true, stdio: 'ignore', windowsHide: false, env });
  child.on('error', () => { /* 编辑器启动失败时静默，前端不阻塞 */ });
  child.unref();
  return { path: AGENTS_FILE, editor, created };
}

/** 重启应用：交给独立助手进程，它拉起 EXE 前把 ELECTRON_RUN_AS_NODE 洗掉。 */
export async function restartApp() {
  const exe = exePath();
  if (!exe) throw new Error('找不到 DSH 主程序，可用环境变量 DSH_DESKTOP_EXE 指定完整路径');
  if (!existsSync(exe)) throw new Error('找不到应用可执行文件：' + exe);

  // 旧写法（wscript → cmd → start exe）在宿主里必然把 EXE 起成纯 Node：
  // 宿主自己是 ELECTRON_RUN_AS_NODE=1 跑的，cmd 和 start 全继承这个变量，
  // 新实例没有窗口、立刻退出 —— 表现就是「只关闭不打开」。
  // 手动点 restart-dsh.vbs 正常，是因为它由 explorer 拉起，环境干净。
  const args = [RESTART_HELPER, exe];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: path.dirname(RESTART_HELPER),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.unref();
  return { exe, helper: RESTART_HELPER, pid: child.pid };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/open-agents',
    handle: async (req, res) => {
      try {
        return sendJson(res, 200, { ok: true, ...(await openAgentsFile()) });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorText(error) });
      }
    },
  },
  {
    method: 'POST',
    path: '/api/restart',
    handle: async (req, res) => sendJson(res, 200, { ok: true, ...(await restartApp()) }),
  },
];
