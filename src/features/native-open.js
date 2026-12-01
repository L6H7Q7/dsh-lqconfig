/**
 * 打开资源管理器和程序（原生打开）+ 扩展名名单。
 *
 * 名单外一律「两路都做」（默认程序 + 资源管理器），名单命中即固定单路：
 *   folderOnlyExts  —— 只打开文件夹并选中，绝不调用默认程序（apk → 不会启动模拟器）
 *   programOnlyExts —— 只调用默认程序，不再弹资源管理器（exe/bat 等执行型）
 * 两个名单互斥：同一个扩展名不允许同时出现在两边，写入时校验。
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolvePowerShell, WINDOWS_POWERSHELL } from '../lib/powershell.js';
import { pathToFileURL } from 'node:url';
import { nativeStatePath, focusScriptPath } from '../lib/paths.js';
import { readStateFile, writeStateFile } from '../lib/state.js';
import { sendJson, readBody, errorText } from '../lib/http.js';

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
  await writeStateFile({ folderOnlyExts: next.folderOnlyExts, programOnlyExts: next.programOnlyExts });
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
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('系统打开设置格式无效：state.json 必须是对象');
  }
  // state.json 里这个键可能还没被写过（其它开关先写了自己的键），缺省按「关」处理
  if (value.openNative === undefined) return { openNative: false };
  if (typeof value.openNative !== 'boolean') {
    throw new Error('系统打开设置格式无效：state.json 的 openNative 必须是布尔值');
  }
  return { openNative: value.openNative };
}

export async function writeNativeSettings(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  await writeStateFile({ openNative: enabled });
  return { openNative: enabled };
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
    const executable = resolvePowerShell();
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
const FOCUS_TIMEOUT_MS = 4000;

async function focusExistingExplorer(target, mode, select) {
  // 这个脚本要加载 UIAutomationClient/UIAutomationTypes（.NET Framework 的 WPF 程序集），
  // 只有系统自带的 5.1 一定带；PowerShell 7 上可能找不到，所以固定用 5.1。
  const executable = WINDOWS_POWERSHELL;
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

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  return {
    ...(await readNativeSettings()),
    ...(await readExtLists()),
  };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/native-setting',
    handle: async (req, res) => {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        return sendJson(res, 415, { ok: false, error: '此接口需要 application/json' });
      }
      const body = await readBody(req);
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
          return sendJson(res, 400, { ok: false, error: errorText(error) });
        }
      }
      return sendJson(res, 200, { ok: true, ...result, ...(await summarize()) });
    },
  },
  {
    method: 'POST',
    path: '/api/native-open',
    handle: async (req, res) => {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        return sendJson(res, 415, { ok: false, error: '此接口需要 application/json' });
      }
      const body = await readBody(req);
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
    },
  },
];
