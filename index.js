/**
 * dsh-lqconfig —— 个人配置插件（宿主半）
 *
 * 功能都拆在 src/features/ 下，这里只做「装配」：
 *   1. 设置宿主上下文（供强制终止按需取 Host 服务）
 *   2. 会话索引重建（启动后延迟几秒，跑 _会话存档\build-index.mjs）
 *   3. cookie 清理守护、更新屏蔽同步
 *   4. 挂 HTTP 路由
 *
 * 新增功能：在 src/features/ 下建一个文件 → 在 src/router.js 的 FEATURES 里加一行。
 *
 * 路由前缀：/dsh-lqconfig/api/*（同源 HTTP，供设置页「LQ配置」使用）
 */
import http from 'node:http';
import { ROUTE_PREFIX } from './src/lib/paths.js';
import { setPluginContext, clearPluginContext, log } from './src/lib/host.js';
import { createHandler } from './src/router.js';
import { readCookieCleanupSettings, ensureCookieCleanupWatcher, stopCookieCleanupWatcher } from './src/features/cookie-clean.js';
import { readBlockUpdate, syncUpdateBlock } from './src/features/update-block.js';
import { readSessionIndexSettings, rebuildSessionIndex } from './src/features/session-index.js';
import { initPythonTool } from './src/features/python-tool.js';
import { restartApp } from './src/features/misc.js';

/** 重启桥的固定端口：聊天里那条重启链接靠它长期可用（DSH 自己的端口每次启动都会变） */
const RESTART_BRIDGE_PORT = 38761;

export const name = 'dsh-lqconfig';
export const inject = ['webServer'];

export function apply(ctx) {
  setPluginContext(ctx);
  ctx.effect(() => () => clearPluginContext(ctx), 'dsh-lqconfig: host context');

  // Python 工具（执行通道切换）：开关在「LQ配置 → Python 工具」。
  // 开 = 注册 python 工具 + 拦掉 pwsh；关 = 拆拦截 + 注销 python。都即时生效、不用重启。
  ctx.effect(() => initPythonTool(ctx), 'dsh-lqconfig: python tool');

  // 会话索引自动重建：DSH 启动后延迟 sessionIndexDelay 秒（默认 15），
  // 跑一次 _会话存档\build-index.mjs，让「会话索引.html」保持最新。
  // 不阻塞 apply，失败只记日志。state.json 的 sessionIndexAuto=false 可关。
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

  // 重启桥：固定端口上的一个 GET /restart，给聊天里的链接用。
  // DSH 自己的端口每次启动都变，链接做不到「长期可点」；这里单独开一个固定端口。
  ctx.effect(() => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/restart') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>重启 DSH</title>'
        + '<p style="font:16px/1.8 system-ui,sans-serif;padding:40px">正在重启 DSH，窗口几秒后会自己回来，本页可以关掉。</p>');
      setTimeout(() => {
        void restartApp().catch((error) => {
          log('warn', '[dsh-lqconfig] 重启失败：' + (error && error.message ? error.message : error));
        });
      }, 600);
    });
    server.on('error', (error) => {
      log('warn', '[dsh-lqconfig] 重启桥没起来（端口 ' + RESTART_BRIDGE_PORT + '）：' + (error && error.message ? error.message : error));
    });
    server.listen(RESTART_BRIDGE_PORT, '127.0.0.1');
    return () => { try { server.close(); } catch { /* 尽力而为 */ } };
  }, 'dsh-lqconfig: restart bridge');

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: createHandler(),
    }),
    'dsh-lqconfig: routes',
  );
}
