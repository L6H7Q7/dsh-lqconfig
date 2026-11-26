/**
 * 路由汇总：把所有功能模块的接口挂到同一个前缀下。
 *
 * 加一个新功能时，只需要：
 *   1. 在 src/features/ 下新建文件，导出 routes（和可选的 summarize）；
 *   2. 把它加进下面的 FEATURES 数组。
 */
import { ROUTE_PREFIX } from './lib/paths.js';
import { sendJson } from './lib/http.js';
import * as apiChannel from './features/api-channel.js';
import * as updateBlock from './features/update-block.js';
import * as nativeOpen from './features/native-open.js';
import * as balance from './features/balance.js';
import * as forceStop from './features/force-stop.js';
import * as cookieClean from './features/cookie-clean.js';
import * as proxyRoutes from './features/proxy-routes.js';
import * as sessionIndex from './features/session-index.js';
import * as misc from './features/misc.js';

/** 装配单：新增功能在这里加一行 */
export const FEATURES = [
  apiChannel,
  updateBlock,
  nativeOpen,
  balance,
  forceStop,
  cookieClean,
  proxyRoutes,
  sessionIndex,
  misc,
];

/** 汇总所有功能的 summarize()，组成 /api/state 的返回体 */
export async function readStateAll() {
  const parts = await Promise.all(FEATURES.map((feature) => (
    typeof feature.summarize === 'function' ? feature.summarize() : {}
  )));
  return Object.assign({}, ...parts);
}

/** HTTP handler：先处理 /api/state 聚合，再按 method + path 精确分发 */
export function createHandler() {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.pathname.replace(ROUTE_PREFIX, '') || '/';
    try {
      if (req.method === 'GET' && route === '/api/state') {
        return sendJson(res, 200, { ok: true, ...(await readStateAll()) });
      }
      for (const feature of FEATURES) {
        for (const entry of feature.routes || []) {
          if (entry.method !== req.method || entry.path !== route) continue;
          return await entry.handle(req, res, url);
        }
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}
