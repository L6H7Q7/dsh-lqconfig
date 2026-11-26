/**
 * dsh-lqconfig —— 个人配置插件（宿主半）
 *
 * 功能都拆在 src/features/ 下，这里只做「装配」：
 *   1. 设置宿主上下文（供强制终止按需取 Host 服务）
 *   2. 代理预热、地址心跳、体检、订阅自动刷新
 *   3. 会话索引重建（启动后延迟几秒，跑 _会话存档\build-index.mjs）
 *   4. cookie 清理守护、更新屏蔽同步
 *   5. 挂 HTTP 路由
 *
 * 新增功能：在 src/features/ 下建一个文件 → 在 src/router.js 的 FEATURES 里加一行。
 *
 * 路由前缀：/dsh-lqconfig/api/*（同源 HTTP，供设置页「LQ配置」使用）
 */
import * as proxy from './proxy.js';
import * as sysproxy from './system-proxy.js';
import { ROUTE_PREFIX } from './src/lib/paths.js';
import { setPluginContext, clearPluginContext, log } from './src/lib/host.js';
import { createHandler } from './src/router.js';
import { HEALTH_TICK_MS, HEALTH_FIRST_DELAY_MS, probeHealth, syncProxyEndpoint } from './src/features/proxy-health.js';
import { readCookieCleanupSettings, ensureCookieCleanupWatcher, stopCookieCleanupWatcher } from './src/features/cookie-clean.js';
import { readBlockUpdate, syncUpdateBlock } from './src/features/update-block.js';
import { readSessionIndexSettings, rebuildSessionIndex } from './src/features/session-index.js';

export const name = 'dsh-lqconfig';
export const inject = ['webServer'];

let exitHookInstalled = false;

/** 启动后多久预热代理（毫秒）。延迟避开 DSH 启动高峰，失败不影响启动。 */
const WARMUP_DELAY_MS = 8000;

export function apply(ctx) {
  setPluginContext(ctx);
  ctx.effect(() => () => clearPluginContext(ctx), 'dsh-lqconfig: host context');
  // 插件卸载时停掉内核并还原系统代理，避免遗留孤儿进程 / 指向死端口的代理配置
  ctx.effect(() => () => {
    proxy.stopSync();
    sysproxy.disableSystemProxySync();
  }, 'dsh-lqconfig: proxy cleanup');

  // 开关打开时，启动后自动预热内核；延迟秒数走设置项 warmupSeconds（默认 8 秒），不阻塞 apply
  let warmupTimer = null;
  let warmupDisposed = false;
  void proxy.readSettings()
    .then((settings) => {
      const sec = Number(settings.warmupSeconds);
      return Number.isFinite(sec) ? Math.max(0, Math.min(600, sec)) * 1000 : WARMUP_DELAY_MS;
    })
    .catch(() => WARMUP_DELAY_MS)
    .then((delayMs) => {
      if (warmupDisposed) return;
      warmupTimer = setTimeout(() => {
        warmupTimer = null;
        void proxy.readSettings()
          .then(async (settings) => {
            if (!settings.enabled || !settings.url) { await syncProxyEndpoint(); return undefined; }
            const started = await proxy.ensure();
            await syncProxyEndpoint();
            // 内核起来后：打开系统代理开关 + 拉起看门狗（看门狗只负责「内核消失时还原」）
            try {
              await sysproxy.enableSystemProxy(settings.port);
              await sysproxy.startWatchdog();
            } catch (error) {
              log('warn', '[dsh-lqconfig] 系统代理开启失败：' + (error && error.message ? error.message : error));
            }
            return started;
          })
          .catch((error) => {
            void syncProxyEndpoint().catch(() => {});
            log('warn', '[dsh-lqconfig] 代理预热失败：' + (error && error.message ? error.message : error));
          });
      }, delayMs);
    });
  ctx.effect(() => () => {
    warmupDisposed = true;
    if (warmupTimer !== null) { clearTimeout(warmupTimer); warmupTimer = null; }
  }, 'dsh-lqconfig: proxy warmup');

  // 状态文件心跳：改端口、定时刷新、异常重启内核等任何路径漏写，都在 30 秒内自动纠正，
  // 保证 proxy-url.ps1 读到的永远是当前真实地址（端口以下发文件为准）。
  const endpointTimer = setInterval(() => { void syncProxyEndpoint().catch(() => {}); }, 30 * 1000);
  ctx.effect(() => () => clearInterval(endpointTimer), 'dsh-lqconfig: proxy endpoint heartbeat');

  // 代理体检：首次 15 秒后测一次，之后每 30 秒一次；结果给状态接口与左下角徽标用
  let healthDisposed = false;
  let healthFirstTimer = setTimeout(() => {
    healthFirstTimer = null;
    void probeHealth();
  }, HEALTH_FIRST_DELAY_MS);
  const healthTimer = setInterval(() => { if (!healthDisposed) void probeHealth(); }, HEALTH_TICK_MS);
  ctx.effect(() => () => {
    healthDisposed = true;
    if (healthFirstTimer !== null) { clearTimeout(healthFirstTimer); healthFirstTimer = null; }
    clearInterval(healthTimer);
  }, 'dsh-lqconfig: proxy health probe');

  // 定时刷新订阅：每 10 分钟检查一次，只有超过 refreshMinutes 才真正刷新并重启内核
  // （看门狗有 8 秒宽限期，内核重启不会被误判成「死掉」）
  const REFRESH_TICK_MS = 10 * 60 * 1000;
  const refreshTimer = setInterval(() => {
    void proxy.refreshIfExpired()
      .then((result) => {
        if (result && result.refreshed) {
          log('info', '[dsh-lqconfig] 订阅已自动刷新：' + result.node);
        }
      })
      .catch((error) => {
        log('warn', '[dsh-lqconfig] 自动刷新失败：' + (error && error.message ? error.message : error));
      });
  }, REFRESH_TICK_MS);
  ctx.effect(() => () => clearInterval(refreshTimer), 'dsh-lqconfig: provider auto-refresh');

  // 会话索引自动重建：DSH 启动后延迟 sessionIndexDelay 秒（默认 15），
  // 跑一次 _会话存档\build-index.mjs，让「会话索引.html」保持最新。
  // 和代理预热同一模式：不阻塞 apply，失败只记日志。state.json 的 sessionIndexAuto=false 可关。
  let indexTimer = null;
  let indexDisposed = false;
  void readSessionIndexSettings()
    .then((settings) => {
      if (indexDisposed) return;
      if (!settings.enabled) {
        log('info', '[dsh-lqconfig] 会话索引自动重建已关闭（sessionIndexAuto=false）');
        return;
      }
      indexTimer = setTimeout(() => {
        indexTimer = null;
        if (indexDisposed) return;
        void rebuildSessionIndex(settings.script);
      }, settings.delaySeconds * 1000);
    })
    .catch(() => {});
  ctx.effect(() => () => {
    indexDisposed = true;
    if (indexTimer !== null) { clearTimeout(indexTimer); indexTimer = null; }
  }, 'dsh-lqconfig: session index refresh');

  // 拉起“关闭后清理”守护进程；state.json 里 cookieAutoClean=false 可关闭
  ctx.effect(() => {
    let disposed = false;
    void readCookieCleanupSettings()
      .then((settings) => {
        if (disposed) return;
        ensureCookieCleanupWatcher(settings.enabled);
      })
      .catch(() => {});
    return () => { disposed = true; stopCookieCleanupWatcher(); };
  }, 'dsh-lqconfig: cookie cleanup watcher');

  // 按 state.json 校正更新配置文件的位置：重装/升级应用后自动恢复屏蔽状态
  ctx.effect(() => {
    let disposed = false;
    void readBlockUpdate()
      .then((enabled) => (disposed ? undefined : syncUpdateBlock(enabled)))
      .catch((error) => {
        log('warn', '[dsh-lqconfig] 屏蔽版本更新同步失败：' + (error && error.message ? error.message : error));
      });
    return () => { disposed = true; };
  }, 'dsh-lqconfig: update block sync');

  // 关窗口/退应用时即使插件 Dispose 没跑到，Node 退出也会同步收尾
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      try { proxy.stopSync(); } catch { /* 尽力而为 */ }
      try { sysproxy.disableSystemProxySync(); } catch { /* 尽力而为 */ }
    });
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: createHandler(),
    }),
    'dsh-lqconfig: routes',
  );
}
