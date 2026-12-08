/**
 * Python 工具：给模型补一个 `python` 执行通道，可运行时开关。
 *
 * 为什么归到 LQ 配置里
 * ──────────────────
 * 桌面版 DSH 自带工具里没有 python（`@deepseek-ai` 下 300 多个包一个都没有），
 * Windows 上唯一的执行通道是 `pwsh`。这个功能直接 spawn 一个 CPython，把「执行代码」
 * 从 shell 手里拿出来：代码走 `code`（内联）或 `file`（先 write 成 .py 再跑）；
 * 需要 git / pnpm / 构建时用 `subprocess` 调外部程序即可。
 *
 * 开关语义
 * ────────
 * 开 = 向工具注册表注册 `python`，模型下一步就能看到并调用；
 * 关 = 调用 register() 返回的 disposer 注销，工具从工具表里消失。
 * 两者都即时生效，不需要重启（开关值随手写进 state.json，重启后按它恢复）。
 *
 * 边界
 * ────
 * · 由宿主进程直接 spawn，**不经过 dsh 的 sandbox executor**：文件访问不受
 *   workspace 沙箱约束。danger-full-access 下没有差别，切到 workspace-write 要留意。
 * · 每次调用一个新进程（约 80–150 ms 启动），全局变量不跨调用保留。
 * · 不适合交互式程序（REPL / vim / top），那类活该用 PTY 终端。
 */
import { spawn } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { readBool, writeBool } from '../lib/state.js';
import { sendJson, readBody, errorText } from '../lib/http.js';
import { hostService, log } from '../lib/host.js';
import { AGENTS_FILE } from '../lib/paths.js';

/** state.json 里的键名 */
const STATE_KEY = 'pythonTool';

/** 单次调用允许的最大超时（秒） */
const MAX_TIMEOUT_SEC = 600;
/** 缺省超时（秒） */
const DEFAULT_TIMEOUT_SEC = 120;
/** stdout / stderr 各自的保留上限（字符），超出只留尾部，和官方 shell 工具一致 */
const MAX_OUTPUT_CHARS = 100_000;

/** python 工具注册的 disposer；null = 未挂载 */
let disposer = null;

/** pwsh 拦截锁（tools.guard() 的 disposer）；null = 未拦截 */
let pwshGuard = null;

/** 注入后拿到的 tools 服务；null = 还没就绪 */
let toolsRef = null;

/**
 * 开关打开时被拦掉的工具名。
 * 只列 pwsh：Windows 上它是唯一的 shell（tool-bash 在 win32 默认禁用）。
 */
const BLOCKED_TOOL_NAMES = new Set(['pwsh']);

/** 拦截文案：必须可行动，模型下一步才知道改用什么 */
function pwshDenialReason(toolName) {
  return `本会话已切到 python 通道：\`${toolName}\` 被 LQ配置 的开关停用（工具守卫拒绝本次调用，不会执行）。`
    + '请改用 `python` 工具：代码走 `code` 参数，脚本先 `write` 成 .py 再用 `file` 参数；'
    + '需要 git / pnpm / 构建等外部命令时，在 python 里用 `subprocess.run([...], capture_output=True, text=True)`。'
    + '要恢复 pwsh：设置 → LQ配置 → 把「Python 通道」开关关掉（即时生效，不用重启）。';
}

/* ────────────────────────── AGENTS.md 注入 ────────────────────────── */

/** 注入块的开始标记（用于幂等替换与关闭时精确删除） */
const NOTES_BEGIN = '<!-- lqconfig:python-channel:begin（本段由 LQ配置 自动维护，关掉开关会整段删除）-->';
/** 注入块的结束标记 */
const NOTES_END = '<!-- lqconfig:python-channel:end -->';

/** 注入正文：写给模型看的，措辞必须能直接执行 */
const NOTES_BODY = `## 执行通道：pwsh 已关闭，请用 python 工具

本机通过 LQ配置 的「Python 通道」开关关掉了 shell：\`pwsh\` 的调用会被工具守卫**直接拒绝**。被拒一次就不要再试，改走下面的路子。

- **跑代码 / 计算 / 数据处理**：用 \`python\` 工具。短代码走 \`code\`，长脚本先 \`write\` 成 .py 再走 \`file\`（可带 \`args\`）。
- **跑外部命令**（git、pnpm、node、构建、pip）：在 python 里用 \`subprocess.run([...], capture_output=True, text=True)\`，例如 \`subprocess.run(["git","status"], capture_output=True, text=True).stdout\`。
- **读写文件**：优先 \`read\` / \`write\` / \`edit\` / \`glob\` / \`grep\`，不需要 shell。
- **运行时边界**：PYTHONUTF8=1，中文不乱码；单次默认 120 秒上限（\`timeout\` 可调，最大 600）；每次调用都是新进程，全局变量不跨调用保留。

`;

/**
 * 读 AGENTS.md 原文；文件不存在时返回空串。
 * @returns {Promise<string>} 文件内容。
 */
async function readAgentsFile() {
  try {
    return await fsp.readFile(AGENTS_FILE, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

/** AGENTS.md 里当前有没有我们注入的块 */
export async function hasAgentNotes() {
  const text = await readAgentsFile().catch(() => '');
  return text.includes(NOTES_BEGIN);
}

/**
 * 注入 / 移除 AGENTS.md 里的「用 python 别用 pwsh」说明。
 *
 * 只在两个标记之间动内容，标记之外的用户原文逐字保留；重复调用幂等。
 * 注入走的是工作区指令文件（agent-instructions），下一轮就会作为 baseline 增量
 * 送到模型面前，不需要重启。
 *
 * @param {boolean} enabled - true 注入，false 移除。
 * @returns {Promise<{agentNotes: boolean, changed: boolean}>} 结果状态。
 */
export async function syncAgentNotes(enabled) {
  const text = await readAgentsFile();
  const begin = text.indexOf(NOTES_BEGIN);
  const end = text.indexOf(NOTES_END);
  const hasBlock = begin >= 0 && end > begin;

  let next = text;
  if (enabled) {
    const block = `${NOTES_BEGIN}\n${NOTES_BODY}${NOTES_END}`;
    if (hasBlock) {
      next = text.slice(0, begin) + block + text.slice(end + NOTES_END.length);
    } else {
      // 插到文件最前面：醒目，而且移除时是纯前缀删除，不会碰到原文的尾部空白/换行风格
      next = `${block}\n\n${text}`;
    }
  } else if (hasBlock) {
    const tailStart = end + NOTES_END.length;
    const tail = text.slice(tailStart);
    // 精确吃掉注入时加的那两个换行（CRLF 也算），保证原文逐字还原
    const consumed = tail.startsWith('\r\n\r\n') ? 4 : tail.startsWith('\n\n') ? 2 : 0;
    next = text.slice(0, begin) + tail.slice(consumed);
  } else {
    return { agentNotes: false, changed: false };
  }

  if (next === text) return { agentNotes: enabled, changed: false };
  await fsp.writeFile(AGENTS_FILE, next, 'utf8');
  log('info', `[lqconfig] AGENTS.md ${enabled ? '已注入' : '已移除'} python 通道说明`);
  return { agentNotes: enabled, changed: true };
}

/** 解析 dsh home：优先进程环境，退回 `~/.dsh` */
function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME;
  return fromEnv && fromEnv.trim().length > 0 ? fromEnv : path.join(homedir(), '.dsh');
}

/**
 * 找一个可用的 Python 解释器。
 * 顺序：`DSH_PYTHON` → dsh 运行时自带 CPython → PATH 上的 python。
 * @returns {string} 解释器路径或命令名。
 */
export function resolvePython() {
  const fromEnv = typeof process.env.DSH_PYTHON === 'string' ? process.env.DSH_PYTHON.trim() : '';
  if (fromEnv.length > 0) return fromEnv;

  const candidates = [
    path.join(resolveDshHome(), 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(resolveDshHome(), 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * 把 `args` 参数拆成命令行参数数组。
 * 支持 JSON 数组字符串（`'["a","b c"]'`）与空白分隔；带空格的参数用 JSON 形式。
 * @param {unknown} raw - 模型给的原始值。
 * @returns {string[]} 参数数组。
 */
function parseArgs(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    } catch {
      /* 不是合法 JSON → 退回空白分隔 */
    }
  }
  return trimmed.split(/\s+/u).filter((item) => item.length > 0);
}

/**
 * 只留尾部并标注截断，避免一条命令把上下文冲爆。
 * @param {string} text - 原始输出。
 * @returns {string} 有界输出。
 */
function clipTail(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `…[truncated ${String(text.length - MAX_OUTPUT_CHARS)} chars]\n${text.slice(-MAX_OUTPUT_CHARS)}`;
}

/**
 * 生成工具定义。每次挂载现造一份，避免被别处改动后复用脏对象。
 * @param {string} pythonPath - 解释器路径。
 * @returns {object} `ctx.tools.register()` 接受的定义。
 */
function toolDefinition(pythonPath) {
  return {
    name: 'python',
    description:
      'Execute Python 3 code on this machine and return its stdout/stderr/exit code. '
      + 'Pass inline source in `code` (preferred for short snippets), or write a .py file first and pass its path in `file` with optional `args`. '
      + 'Each call starts a fresh interpreter (`code`) or runs the file directly (`file`); globals do not persist between calls. '
      + 'Full standard library is available, including `subprocess` — so `subprocess.run(["git", ...], capture_output=True, text=True)` is the supported way to drive external programs (git, pnpm, node, ffmpeg) without a shell. '
      + 'stdout and stderr are captured separately and forced to UTF-8 (PYTHONUTF8=1, PYTHONIOENCODING=utf-8); output is truncated to its tail when very long. '
      + 'Avoid interactive programs (REPLs, vim, top) — they cannot run here. '
      + 'Paths use native Windows form (`C:\\...`); use `workdir` instead of `os.chdir` when the run should start elsewhere.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: {
          type: 'string',
          description: 'Inline Python source to execute with `-c`. Use this for short scripts (<= 8 KiB). Mutually exclusive with `file`.',
        },
        file: {
          type: 'string',
          description: 'Path to a .py file to run. Mutually exclusive with `code`; combine with `args` to pass argv.',
        },
        args: {
          type: 'string',
          description: 'Arguments for `file`, either a JSON array string like \'["--flag","value with spaces"]\' or whitespace-separated tokens.',
        },
        workdir: {
          type: 'string',
          description: 'Working directory for the process. Defaults to the session working directory.',
        },
        timeout: {
          type: 'number',
          description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}). The process is killed on expiry and the partial output is still returned.`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['stdout', 'stderr', 'exitCode', 'timedOut', 'durationMs', 'interpreter'],
        properties: {
          stdout: { type: 'string', description: 'Captured standard output (UTF-8, tail-truncated when huge).' },
          stderr: { type: 'string', description: 'Captured standard error (UTF-8, tail-truncated when huge).' },
          exitCode: { type: 'number', description: 'Process exit code; -1 when killed by timeout or signal.' },
          timedOut: { type: 'boolean', description: 'Whether the timeout killed the process.' },
          durationMs: { type: 'number', description: 'Wall-clock duration in milliseconds.' },
          interpreter: { type: 'string', description: 'Interpreter that was spawned.' },
        },
      },
      render(_args, value) {
        const parts = [];
        const status = value.timedOut
          ? `timed out after ${String(value.durationMs)}ms`
          : `exit ${String(value.exitCode)}`;
        parts.push(`[python ${status} · ${value.interpreter}]`);
        if (value.stdout.length > 0) parts.push(value.stdout.replace(/\n$/u, ''));
        if (value.stderr.length > 0) parts.push(`--- stderr ---\n${value.stderr.replace(/\n$/u, '')}`);
        if (value.stdout.length === 0 && value.stderr.length === 0) parts.push('(no output)');
        return [{ type: 'text', text: parts.join('\n') }];
      },
    },
    async execute(args, exec) {
      const code = typeof args?.code === 'string' ? args.code : '';
      const file = typeof args?.file === 'string' ? args.file : '';
      if (code.trim().length === 0 && file.trim().length === 0) {
        throw new Error('python: pass either `code` (inline source) or `file` (path to a .py file)');
      }
      if (code.trim().length > 0 && file.trim().length > 0) {
        throw new Error('python: `code` and `file` are mutually exclusive');
      }

      let workdir = typeof args?.workdir === 'string' && args.workdir.trim().length > 0 ? args.workdir : '';
      if (workdir.length === 0) {
        try {
          const workingDirectory = hostService('workingDirectory');
          workdir = exec.agent !== undefined && workingDirectory !== undefined
            ? await workingDirectory.ensure(exec.agent, exec.signal)
            : process.cwd();
        } catch {
          workdir = process.cwd();
        }
      }

      const requested = typeof args?.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0
        ? args.timeout
        : DEFAULT_TIMEOUT_SEC;
      const timeoutMs = Math.min(requested, MAX_TIMEOUT_SEC) * 1000;

      const argv = code.trim().length > 0
        ? ['-c', code]
        : [path.resolve(workdir, file), ...parseArgs(args?.args)];

      const startedAt = Date.now();
      return await new Promise((resolve, reject) => {
        let child;
        try {
          child = spawn(pythonPath, argv, {
            cwd: workdir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              PYTHONUTF8: '1',
              PYTHONIOENCODING: 'utf-8',
              PYTHONUNBUFFERED: '1',
            },
          });
        } catch (error) {
          reject(new Error(`python: cannot spawn ${pythonPath}: ${errorText(error)}`));
          return;
        }

        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;

        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => { stdout = clipTail(stdout + chunk); });
        child.stderr?.on('data', (chunk) => { stderr = clipTail(stderr + chunk); });

        const timer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch { /* 尽力而为 */ }
        }, timeoutMs);

        const onAbort = () => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch { /* 尽力而为 */ }
        };
        exec?.signal?.addEventListener?.('abort', onAbort, { once: true });

        const cleanup = () => {
          clearTimeout(timer);
          exec?.signal?.removeEventListener?.('abort', onAbort);
        };

        child.on('error', (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`python: cannot run ${pythonPath}: ${errorText(error)}`));
        });

        child.on('close', (exitCode) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            stdout,
            stderr,
            exitCode: typeof exitCode === 'number' ? exitCode : -1,
            timedOut,
            durationMs: Date.now() - startedAt,
            interpreter: pythonPath,
          });
        });
      });
    },
  };
}

/** 开关值：state.json 缺键视为开启（保持「装上就有得用」的默认体感） */
export function readPythonTool() {
  return readBool(STATE_KEY, true);
}

/** 工具当前是否真的挂在注册表上 */
export function isPythonToolMounted() {
  return disposer !== null;
}

/**
 * 挂载 `python` 工具；重复调用不会重复注册。
 * @returns {boolean} 挂载后是否处于已挂载状态。
 */
export function mountPythonTool() {
  if (disposer !== null) return true;
  const tools = toolsRef ?? hostService('tools');
  if (!tools || typeof tools.register !== 'function') {
    log('warn', '[lqconfig] python 工具挂载延迟：tools 服务还没就绪（就绪后会自动重试）');
    return false;
  }
  const pythonPath = resolvePython();
  try {
    disposer = tools.register(toolDefinition(pythonPath));
  } catch (error) {
    // 同名工具已被别的插件占用 / 服务不可用：记日志但不拖垮整个 LQ 配置
    log('warn', '[lqconfig] python 工具注册失败：' + errorText(error));
    return false;
  }
  log('info', `[lqconfig] python 工具已挂载（解释器 ${pythonPath}）`);
  return true;
}

/**
 * 注销 `python` 工具；重复调用无副作用。
 * @returns {boolean} 注销后是否处于未挂载状态。
 */
export function unmountPythonTool() {
  if (disposer === null) return true;
  try {
    disposer();
  } catch (error) {
    log('warn', '[lqconfig] python 工具注销异常：' + errorText(error));
  }
  disposer = null;
  log('info', '[lqconfig] python 工具已注销');
  return true;
}

/**
 * 装上 pwsh 拦截锁：开关打开期间，任何对 pwsh 的调用都会被工具守卫直接拒绝。
 *
 * 为什么用 guard 而不是把 profile 里的 `tool-pwsh` 行 disabled：
 * 行被 disabled 后工具从注册表消失，**历史会话恢复会失败**
 * （`RemoteError: tool-pwsh (@deepseek-ai/dsh-tool-pwsh): waiting for shell`），
 * 表现就是「禁用后发不出消息」。guard 只拒绝新调用，工具本身仍在册，
 * 老会话照常恢复，而且开关一拨立刻可逆、不用重启。
 *
 * @returns {boolean} 拦截锁是否就位。
 */
export function installPwshGuard() {
  if (pwshGuard !== null) return true;
  const tools = toolsRef ?? hostService('tools');
  if (!tools || typeof tools.guard !== 'function') {
    log('warn', '[lqconfig] pwsh 拦截锁暂缓：tools 服务还没就绪（就绪后会自动重试）');
    return false;
  }
  try {
    pwshGuard = tools.guard((exec) => {
      const toolName = typeof exec?.name === 'string' ? exec.name : '';
      return BLOCKED_TOOL_NAMES.has(toolName) ? pwshDenialReason(toolName) : undefined;
    });
  } catch (error) {
    log('warn', '[lqconfig] pwsh 拦截锁安装失败：' + errorText(error));
    return false;
  }
  log('info', '[lqconfig] pwsh 拦截锁已装上（模型仍看得见 pwsh，但调用会被拒）');
  return true;
}

/**
 * 摘掉 pwsh 拦截锁：pwsh 立刻恢复可用。
 * @returns {boolean} 摘除后是否处于未拦截状态。
 */
export function removePwshGuard() {
  if (pwshGuard === null) return true;
  try {
    pwshGuard();
  } catch (error) {
    log('warn', '[lqconfig] pwsh 拦截锁拆除异常：' + errorText(error));
  }
  pwshGuard = null;
  log('info', '[lqconfig] pwsh 拦截锁已拆除');
  return true;
}

/** 当前是否处于「拦 pwsh、走 python」的通道 */
export function isPwshBlocked() {
  return pwshGuard !== null;
}

/**
 * 按开关切换执行通道（幂等）。
 *
 *   enabled = true  → python 通道：注册 `python` 工具 + 拦掉 pwsh + AGENTS.md 注入说明
 *   enabled = false → pwsh 通道：拆拦截 + 注销 python + 移除说明
 *
 * 三个动作都即时生效，不需要重启，也不影响历史会话恢复。
 *
 * @param {boolean} enabled - 目标状态。
 * @returns {Promise<{pythonTool: boolean, pwshBlocked: boolean, agentNotes: boolean}>} 切换后的状态。
 */
export async function syncPythonTool(enabled) {
  if (enabled) {
    mountPythonTool();
    installPwshGuard();
  } else {
    removePwshGuard();
    unmountPythonTool();
  }
  let agentNotes = false;
  try {
    agentNotes = (await syncAgentNotes(enabled)).agentNotes;
  } catch (error) {
    // AGENTS.md 写不进去（只读 / 被占用）不该让开关失败，工具层已经切好了
    log('warn', '[lqconfig] AGENTS.md 同步失败：' + errorText(error));
    agentNotes = await hasAgentNotes().catch(() => false);
  }
  return { pythonTool: isPythonToolMounted(), pwshBlocked: isPwshBlocked(), agentNotes };
}

/**
 * 插件启动时按 state.json 恢复；返回卸载钩子给 ctx.effect。
 *
 * 用 `ctx.inject(['tools'], …)` 而不是一次性 `ctx.get('tools')`：tools 服务可能比
 * 本插件晚就绪，注入回调会在它到位时再跑一次，避免「启动时机不对就永久挂不上」。
 * AGENTS.md 的注入与工具服务无关，单独同步，避免服务缺席时注释缺席。
 *
 * @param {object} ctx - 插件上下文。
 * @returns {() => void} 卸载函数。
 */
export function initPythonTool(ctx) {
  let cancelled = false;
  let loaded = false;
  let wanted = false;

  /** 开关状态 / 工具服务任一到位后对齐全套状态（幂等） */
  const reconcile = () => {
    if (cancelled || !loaded) return;
    if (toolsRef === null) return;
    if (wanted) {
      mountPythonTool();
      installPwshGuard();
    } else {
      removePwshGuard();
      unmountPythonTool();
    }
  };

  /** AGENTS.md 单独同步：不依赖 tools 服务 */
  const syncNotes = () => {
    if (cancelled || !loaded) return;
    void syncAgentNotes(wanted).catch((error) => {
      log('warn', '[lqconfig] AGENTS.md 同步失败：' + errorText(error));
    });
  };

  try {
    ctx.inject(['tools'], (toolsCtx) => {
      toolsRef = toolsCtx.tools;
      reconcile();
      return () => {
        // 工具服务下线（宿主重启/热重载）：把我们的句柄一并作废，等待下次注入
        removePwshGuard();
        disposer = null;
        toolsRef = null;
      };
    });
  } catch (error) {
    log('warn', '[lqconfig] python 工具注入失败：' + errorText(error));
  }

  void readPythonTool()
    .then((enabled) => {
      if (cancelled) return;
      wanted = enabled;
      loaded = true;
      reconcile();
      syncNotes();
    })
    .catch((error) => { log('warn', '[lqconfig] python 工具恢复失败：' + errorText(error)); });

  return () => {
    cancelled = true;
    removePwshGuard();
    unmountPythonTool();
    toolsRef = null;
    // 插件被卸载时，AGENTS.md 里那句「请用 python」必须跟着撤掉，否则模型会照着假状态行事
    void syncAgentNotes(false).catch(() => {});
  };
}

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  return {
    pythonTool: isPythonToolMounted(),
    pwshBlocked: isPwshBlocked(),
    pythonToolEnabled: await readPythonTool(),
    pythonInterpreter: resolvePython(),
    pythonToolsReady: toolsRef !== null,
    agentNotes: await hasAgentNotes().catch(() => false),
  };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/python-tool',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
      }
      try {
        await writeBool(STATE_KEY, body.enabled);
        const applied = await syncPythonTool(body.enabled);
        return sendJson(res, 200, { ok: true, ...applied, ...(await summarize()) });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: errorText(error) });
      }
    },
  },
];
