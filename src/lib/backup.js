/**
 * 写文件前的备份与清理：只留最近几份，不无限堆垃圾。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** 备份保留份数：只留最近 2 份，更旧的自动删除（只认 .bak-lqconfig- 前缀，不动手工备份） */
const BACKUP_KEEP = 2;

/** 备份名里的时间戳：yyyyMMdd-HHmmssSSS，字典序即时间序 */
export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + ms;
}

/**
 * 清理同一个源文件的旧备份。备份名是「文件名.bak-lqconfig-yyyyMMdd-HHmmssSSS」，
 * 时间戳字典序即时间序，留最近 BACKUP_KEEP 份，其余删除。失败不影响主流程。
 */
export async function pruneBackups(file) {
  try {
    const dir = path.dirname(file);
    const prefix = path.basename(file) + '.bak-lqconfig-';
    const names = (await fs.readdir(dir))
      .filter((name) => name.startsWith(prefix))
      .sort();
    const stale = names.slice(0, Math.max(0, names.length - BACKUP_KEEP));
    for (const name of stale) {
      await fs.rm(path.join(dir, name), { force: true });
    }
  } catch { /* 清理失败不影响写入/开关本身 */ }
}
