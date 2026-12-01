/**
 * 屏蔽版本更新：把安装目录的更新源配置文件整份挪进插件目录，关闭时原样放回。
 * 改动即时生效，不需要重启。
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { appUpdateYmlPath, parkedUpdateYmlPath } from '../lib/paths.js';
import { readBool, writeBool } from '../lib/state.js';
import { sendJson, readBody, errorText } from '../lib/http.js';

/** 开关值：state.json 里缺键视为关闭 */
export function readBlockUpdate() {
  return readBool('blockUpdate', false);
}

export function writeBlockUpdate(enabled) {
  return writeBool('blockUpdate', enabled);
}

/**
 * 按开关状态同步更新配置文件的位置；幂等，重复调用无副作用。
 * 开启：resources/app-update.yml → 插件目录 update-blocked/app-update.yml
 * 关闭：原样放回 resources/。
 * 两个目录在不同磁盘，rename 会报 EXDEV，所以用 copy + unlink，失败时不删源文件。
 */
export async function syncUpdateBlock(enabled) {
  const live = appUpdateYmlPath();
  const parked = parkedUpdateYmlPath();
  if (!live) throw new Error('找不到 DSH 主程序，算不出更新配置文件的位置（可设 DSH_DESKTOP_EXE）');
  const liveExists = existsSync(live);
  const parkedExists = existsSync(parked);
  if (enabled) {
    if (!liveExists && parkedExists) return { blockUpdate: true, moved: false, live, parked };
    if (!liveExists && !parkedExists) throw new Error('找不到更新配置文件：' + live);
    await fs.mkdir(path.dirname(parked), { recursive: true });
    await fs.copyFile(live, parked);
    await fs.unlink(live);
    return { blockUpdate: true, moved: true, live, parked };
  }
  if (!parkedExists) return { blockUpdate: false, moved: false, live, parked };
  await fs.mkdir(path.dirname(live), { recursive: true });
  await fs.copyFile(parked, live);
  await fs.unlink(parked);
  return { blockUpdate: false, moved: true, live, parked };
}

/** 聚合给 /api/state 用的字段 */
export async function summarize() {
  return {
    blockUpdate: await readBlockUpdate(),
    updateYmlPath: appUpdateYmlPath(),
    updateYmlExists: Boolean(appUpdateYmlPath()) && existsSync(appUpdateYmlPath()),
  };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/update-block',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
      }
      try {
        const saved = await writeBlockUpdate(body.enabled);
        const applied = await syncUpdateBlock(body.enabled);
        return sendJson(res, 200, { ok: true, ...saved, ...applied, ...(await summarize()) });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: errorText(error) });
      }
    },
  },
];
