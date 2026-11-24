/**
 * 代理相关接口：状态、地区、节点、测速、开关、拉起/停止内核、系统代理。
 * 代理内核本身在根目录 proxy.js，本文件只负责把它暴露成 HTTP。
 */
import * as proxy from '../../proxy.js';
import * as sysproxy from '../../system-proxy.js';
import { PROXY_ENDPOINT_FILE } from '../lib/paths.js';
import { sendJson, readBody, errorText } from '../lib/http.js';
import { log } from '../lib/host.js';
import { proxyHealth, failoverSnapshot, measureYtDelay, probeHealth, syncProxyEndpoint } from './proxy-health.js';

export const routes = [
  {
    method: 'GET',
    path: '/api/proxy/state',
    handle: async (req, res) => {
      const settings = await proxy.readSettings();
      let host = '';
      try { host = settings.url ? new URL(settings.url).host : ''; } catch { host = ''; }
      return sendJson(res, 200, {
        ok: true,
        ...(await proxy.status()),
        health: proxyHealth,
        failover: failoverSnapshot(),
        systemProxy: sysproxy.getCachedSystemProxy(),
        warmupSeconds: settings.warmupSeconds,
        airports: proxy.airportList(),
        commonRegions: proxy.commonRegions(),
        hasUrl: Boolean(settings.url),
        host,
        url: settings.url ? host + '（已保存）' : '',
        endpointFile: PROXY_ENDPOINT_FILE,
      });
    },
  },
  {
    method: 'GET',
    path: '/api/proxy/regions',
    handle: async (req, res) => sendJson(res, 200, {
      ok: true,
      regions: await proxy.listRegions(),
      common: proxy.commonRegions(),
    }),
  },
  {
    method: 'GET',
    path: '/api/proxy/nodes',
    handle: async (req, res) => {
      const settings = await proxy.readSettings();
      const { entries } = await proxy.refreshProvider(settings, false);
      return sendJson(res, 200, {
        ok: true,
        nodes: entries.map((entry) => ({ name: entry.name, region: proxy.regionOf(entry.name) })),
      });
    },
  },
  {
    method: 'GET',
    path: '/api/proxy/yt-delay',
    handle: async (req, res, url) => {
      const force = url.searchParams.get('force') === '1';
      return sendJson(res, 200, { ok: true, ...(await measureYtDelay(force)) });
    },
  },
  {
    method: 'POST',
    path: '/api/proxy/set',
    handle: async (req, res) => {
      const body = await readBody(req);
      const patch = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.url === 'string') patch.url = body.url;
      if (Array.isArray(body.regions)) patch.regions = body.regions;
      if (typeof body.port === 'number') patch.port = body.port;
      if (typeof body.refreshMinutes === 'number') patch.refreshMinutes = body.refreshMinutes;
      if (typeof body.warmupSeconds === 'number') patch.warmupSeconds = body.warmupSeconds;
      if (typeof body.airport === 'string') {
        if (!proxy.airportList().some((item) => item.id === body.airport)) {
          return sendJson(res, 400, { ok: false, error: '机场类型无效' });
        }
        patch.airport = body.airport;
      }
      const before = await proxy.readSettings();
      const wasRunning = (await proxy.status()).running;
      const settings = await proxy.writeSettings(patch);
      if (settings.enabled === false) await proxy.stop();
      // 端口变了内核不会自己搬家：原来在跑就按新端口重启一次，并刷新状态文件，
      // 避免「设置已保存、界面显示未运行、脚本读到空地址」的假故障。
      let portRestarted = false;
      if (settings.enabled !== false && settings.url && before.port !== settings.port && wasRunning) {
        try { await proxy.ensure(); portRestarted = true; } catch (error) {
          log('warn', '[dsh-lqconfig] 端口变更后重启内核失败：' + errorText(error));
        }
      }
      await syncProxyEndpoint();
      if (portRestarted) void probeHealth();
      return sendJson(res, 200, { ok: true, portRestarted, ...(await proxy.status()) });
    },
  },
  {
    method: 'POST',
    path: '/api/proxy/ensure',
    handle: async (req, res) => {
      const body = await readBody(req);
      const ensured = await proxy.ensure(body && body.force === true);
      await syncProxyEndpoint();
      void probeHealth();
      return sendJson(res, 200, { ok: true, ...ensured });
    },
  },
  {
    method: 'POST',
    path: '/api/proxy/stop',
    handle: async (req, res) => {
      const stopped = await proxy.stop();
      await syncProxyEndpoint();
      void probeHealth();
      return sendJson(res, 200, { ok: true, ...stopped });
    },
  },
  {
    method: 'GET',
    path: '/api/proxy/system-proxy',
    handle: async (req, res) => sendJson(res, 200, { ok: true, ...(await sysproxy.systemProxyStatus()) }),
  },
  {
    method: 'POST',
    path: '/api/proxy/system-proxy',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (body && body.enabled === true) {
        await sysproxy.enableSystemProxy();
      } else {
        await sysproxy.disableSystemProxy();
      }
      return sendJson(res, 200, { ok: true, ...(await sysproxy.systemProxyStatus()) });
    },
  },
];
