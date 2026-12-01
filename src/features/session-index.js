/**
 * 记忆开关 —— 会话索引自动重建
 *
 * DSH 启动后延迟几秒，跑一次 `memory\build-index.mjs`，把历史对话整理成
 * 能搜的索引（会话索引.html / .md）。做法是：延迟干活、不阻塞 apply、失败只记日志。
 *
 * 为什么挂在这里而不是 Windows 计划任务：
 *   计划任务只能在登录时触发，而有些机器开机频率很低，索引会过期好几天；
 *   而 DSH 一起来，就说明用户要用它了，这时候刷一次最合适。
 *
 * state.json 里的开关（全部可选）：
 *   sessionIndexAuto    true        是否自动重建
 *   sessionIndexDelay   15          启动后延迟几秒
 *   sessionIndexScript  <插件>/memory/build-index.mjs   脚本路径
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { rootPath } from '../lib/paths.js';
import { readStateFile, writeStateFile } from '../lib/state.js';
import { sendJson, readBody, errorText } from '../lib/http.js';
import { log } from '../lib/host.js';

/** 索引工具目录：脚本、缓存、生成物、运行日志都在插件内的 memory\ 下 */
export const MEMORY_DIR = rootPath('memory');
const DEFAULT_SCRIPT = path.join(MEMORY_DIR, 'build-index.mjs');
const LOG_FILE = path.join(MEMORY_DIR, 'refresh-index.log');
const DEFAULT_DELAY_SECONDS = 15;
const DEFAULT_ENABLED = true;
/** 首次重建要全量解压（约 4 秒），给足余量 */
const RUN_TIMEOUT_MS = 120 * 1000;

/** 读设置：缺键/写坏都退回默认值，不抛 */
export async function readSessionIndexSettings() {
  const state = await readStateFile().catch(() => ({}));
  const rawDelay = Number(state.sessionIndexDelay);
  const rawScript = typeof state.sessionIndexScript === 'string' ? state.sessionIndexScript.trim() : '';
  return {
    enabled: typeof state.sessionIndexAuto === 'boolean' ? state.sessionIndexAuto : DEFAULT_ENABLED,
    delaySeconds: Number.isFinite(rawDelay) ? Math.max(0, Math.min(600, rawDelay)) : DEFAULT_DELAY_SECONDS,
    script: rawScript || DEFAULT_SCRIPT,
  };
}

/** 读运行日志的最后几行，给设置页显示 */
export async function readLogTail(count = 6) {
  try {
    const text = await fs.readFile(LOG_FILE, 'utf8');
    return text.trim().split('\n').filter(Boolean).slice(-count);
  } catch {
    return [];
  }
}

/**
 * 挑一个能跑 .mjs 的 node：
 * 1) 系统装的 node —— 最省事，行为可预期
 * 2) 都没有就借 Electron 自己的 node 模式（ELECTRON_RUN_AS_NODE=1）
 * 注意：本插件跑在 Electron 主进程里，process.execPath 指向的是 DSH 主程序，
 * 直接拿它当 node 用会变成「又启动一个 DSH」，所以必须先试系统 node。
 */
async function resolveNode() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return { file: candidate, env: {} };
    } catch {
      /* 换下一个 */
    }
  }
  // 交给 execFile 走 PATH 解析
  if (process.platform === 'win32') return { file: 'node.exe', env: {} };
  return { file: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

/**
 * 跑一次重建。永远 resolve，不 reject —— 调用方不需要 try/catch。
 * @returns {Promise<{ok: boolean, skipped?: boolean, error?: string}>}
 */
export async function rebuildSessionIndex(script) {
  const target = script || DEFAULT_SCRIPT;
  try {
    await fs.access(target);
  } catch {
    log('info', '[dsh-lqconfig] 会话索引脚本不存在，跳过：' + target);
    return { ok: false, skipped: true, error: 'script-missing' };
  }

  const runner = await resolveNode();
  return new Promise((resolve) => {
    execFile(
      runner.file,
      [target],
      {
        cwd: path.dirname(target), // 脚本内的相对路径靠它
        timeout: RUN_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, ...runner.env },
      },
      (error, stdout, stderr) => {
        if (error) {
          const msg = String((stderr || '').trim() || error.message || error);
          log('warn', '[dsh-lqconfig] 会话索引重建失败：' + msg.slice(0, 300));
          resolve({ ok: false, error: msg.slice(0, 300) });
          return;
        }
        const first = String(stdout || '').trim().split('\n').filter(Boolean)[0] || '';
        log('info', '[dsh-lqconfig] 会话索引已重建' + (first ? '：' + first : ''));
        resolve({ ok: true });
      },
    );
  });
}

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  const settings = await readSessionIndexSettings();
  let scriptExists = false;
  try {
    await fs.access(settings.script);
    scriptExists = true;
  } catch {
    /* 不存在 */
  }
  return {
    sessionIndexAuto: settings.enabled,
    sessionIndexDelay: settings.delaySeconds,
    sessionIndexScript: settings.script,
    sessionIndexScriptExists: scriptExists,
    memoryLog: await readLogTail(6),
  };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/session-index',
    handle: async (req, res) => {
      const body = await readBody(req);
      const patch = {};
      if (typeof body.enabled === 'boolean') patch.sessionIndexAuto = body.enabled;
      if (body.delaySeconds !== undefined) {
        const n = Number(body.delaySeconds);
        if (!Number.isFinite(n) || n < 0 || n > 600) {
          return sendJson(res, 400, { ok: false, error: 'delaySeconds 必须是 0 到 600 之间的数字' });
        }
        patch.sessionIndexDelay = Math.round(n);
      }
      const wantRun = body.run === true;
      if (!Object.keys(patch).length && !wantRun) {
        return sendJson(res, 400, { ok: false, error: '没有可保存的改动' });
      }
      try {
        if (Object.keys(patch).length) await writeStateFile(patch);
        let run = null;
        if (wantRun) {
          const settings = await readSessionIndexSettings();
          run = await rebuildSessionIndex(settings.script);
        }
        return sendJson(res, 200, { ok: true, ...(run ? { run } : {}), ...(await summarize()) });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: errorText(error) });
      }
    },
  },
];
