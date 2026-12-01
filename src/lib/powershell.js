/**
 * PowerShell 适配层：Windows PowerShell 5.1 与 PowerShell 7（pwsh）都能用。
 *
 * 规则：
 *  - 找解释器：装了 7 就用 7，没有就用系统自带的 5.1；可以用环境变量
 *    DSH_LQCONFIG_POWERSHELL 指定（写 "pwsh"、绝对路径，或 "auto"）。
 *  - 跑脚本文件：统一带 -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass
 *    （5.1 默认执行策略是 Restricted，不带 Bypass 会被拒绝执行；7 也认这个参数）。
 *  - 跑命令：走 -EncodedCommand（UTF-16LE base64），中文和引号不用转义，
 *    执行策略也不管这条路径。
 *  - 脚本本身要两边都能跑：文件存成 UTF-8 **带 BOM**（5.1 靠 BOM 才能正确读中文），
 *    不要用 7 专有语法（?? / ?. / -NoProxy / 三元运算符），必要时按
 *    $PSVersionTable.PSVersion.Major 分支。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const systemRoot = process.env.SystemRoot || 'C:\\Windows';

/** 系统自带的 5.1，路径固定，Windows 上一定有 */
export const WINDOWS_POWERSHELL = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const BASE_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive'];

/** PowerShell 7 的常见安装位置 + PATH 里的 pwsh.exe */
function pwshCandidates() {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    path.join(programFiles, 'PowerShell', '6', 'pwsh.exe'),
    path.join(programFilesX86, 'PowerShell', '7', 'pwsh.exe'),
    localAppData ? path.join(localAppData, 'Programs', 'PowerShell', '7', 'pwsh.exe') : '',
    localAppData ? path.join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe') : '',
  ];
  for (const dir of String(process.env.PATH || '').split(';')) {
    if (dir) candidates.push(path.join(dir.trim().replace(/^"|"$/g, ''), 'pwsh.exe'));
  }
  return candidates.filter(Boolean);
}

let cachedShell = null;

/** 解析要用的 PowerShell：环境变量 > PowerShell 7 > 系统自带 5.1 */
export function resolvePowerShell() {
  if (cachedShell) return cachedShell;
  const override = process.env.DSH_LQCONFIG_POWERSHELL;
  if (override && override !== 'auto') { cachedShell = override; return cachedShell; }
  for (const candidate of pwshCandidates()) {
    if (existsSync(candidate)) { cachedShell = candidate; return cachedShell; }
  }
  cachedShell = WINDOWS_POWERSHELL;
  return cachedShell;
}

/** 脚本文件 + 参数 → 完整命令行参数（带执行策略放宽） */
export function scriptArgs(scriptPath, args = []) {
  return [...BASE_ARGS, '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args];
}

/**
 * 起一个 PowerShell 跑脚本文件或命令，收集输出。
 * @returns {Promise<{ok:boolean, code:number|null, stdout:string, stderr:string, timedOut?:boolean, shell:string}>}
 */
export function runPowerShell(options = {}) {
  const { file, command, args = [], timeoutMs = 20000, env = {}, cwd } = options;
  const shell = resolvePowerShell();
  const fullArgs = file
    ? scriptArgs(file, args)
    : [...BASE_ARGS, '-EncodedCommand', Buffer.from(String(command || ''), 'utf16le').toString('base64')];
  const childEnv = { ...process.env, ...env };
  // 宿主是 ELECTRON_RUN_AS_NODE=1 起的，孩子进程继承后 GUI 程序会退化成 Node
  delete childEnv.ELECTRON_RUN_AS_NODE;

  return new Promise((resolve) => {
    let child;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({ shell, ...value });
    };
    try {
      child = spawn(shell, fullArgs, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
        cwd,
      });
    } catch (error) {
      finish({ ok: false, code: null, stdout: '', stderr: '', error: String(error && error.message ? error.message : error) });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* 尽力而为 */ }
      finish({ ok: false, code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-65536); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-65536); });
    child.on('error', (error) => {
      finish({ ok: false, code: null, stdout, stderr, error: String(error && error.message ? error.message : error) });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, code, stdout, stderr });
    });
  });
}

/** 诊断用：当前选中的 PowerShell 路径与版本 */
export async function getPowerShellInfo() {
  const shell = resolvePowerShell();
  const result = await runPowerShell({
    command: '[Console]::Out.Write($PSVersionTable.PSVersion.ToString())',
    timeoutMs: 5000,
  });
  return {
    path: shell,
    version: result.ok ? result.stdout.trim() : '',
    error: result.ok ? '' : (result.error || result.stderr.trim().split(/\r?\n/u).filter(Boolean).pop() || '无法获取版本'),
  };
}
