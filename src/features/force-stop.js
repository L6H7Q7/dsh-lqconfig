/**
 * 当前 Turn 运行时长 + 强制终止（Host 侧）。
 *
 * 强制终止：先发官方中止信号，再把可能拖着不放的三层一起收掉——
 * 后台任务（jobs.kill）、终端进程（terminals.kill）、子代理（subagents.interrupt）。
 */
import { hostService } from '../lib/host.js';
import { getPowerShellInfo } from '../lib/powershell.js';
import { readBool, writeBool } from '../lib/state.js';
import { sendJson, readBody } from '../lib/http.js';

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
 * 强制终止：先发官方中止信号，再把可能拖着不放的三层一起收掉。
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

/** 会话强制终止开关：默认开启；state.json 里缺键时也视为开启 */
export function readForceStopEnabled() {
  return readBool('forceStop', true);
}

export function writeForceStopEnabled(enabled) {
  return writeBool('forceStop', enabled);
}

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  return { forceStop: await readForceStopEnabled() };
}

export const routes = [
  {
    method: 'GET',
    path: '/api/turn-clock',
    handle: async (req, res, url) => {
      const sessionId = url.searchParams.get('sessionId') || '';
      if (!isSessionId(sessionId)) return sendJson(res, 400, { ok: false, error: 'sessionId 无效' });
      return sendJson(res, 200, { ok: true, ...(await readTurnClock(sessionId)) });
    },
  },
  {
    method: 'POST',
    path: '/api/force-stop',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (!isSessionId(body.sessionId)) return sendJson(res, 400, { ok: false, error: 'sessionId 无效' });
      const result = await forceStopSession(body.sessionId);
      return sendJson(res, 200, { ok: true, sessionId: body.sessionId, ...result });
    },
  },
  {
    method: 'POST',
    path: '/api/force-stop-setting',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
      return sendJson(res, 200, { ok: true, ...(await writeForceStopEnabled(body.enabled)), ...(await summarize()) });
    },
  },
  {
    // 排查用：宿主服务是否可用、某个会话的终端来源
    method: 'GET',
    path: '/api/diag',
    handle: async (req, res, url) => {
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
      return sendJson(res, 200, { ok: true, services, scope, powershell: await getPowerShellInfo() });
    },
  },
];
