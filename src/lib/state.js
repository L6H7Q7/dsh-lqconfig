/**
 * state.json 的统一读写：所有开关都走这里，避免各功能各写一份 JSON 补丁逻辑。
 */
import { promises as fs } from 'node:fs';
import { nativeStatePath } from './paths.js';

/** 原始 state.json 内容（合并写入用，避免两个开关互相清除对方的键） */
export async function readStateFile() {
  try {
    const text = await fs.readFile(nativeStatePath, 'utf8');
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** 合并写入：只覆盖传入的键，其余原样保留；返回写后的完整对象 */
export async function writeStateFile(patch) {
  const current = await readStateFile();
  const next = { ...current, ...patch };
  await fs.writeFile(nativeStatePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

/** 读一个布尔开关：缺键用 fallback */
export async function readBool(key, fallback) {
  const value = await readStateFile();
  return typeof value[key] === 'boolean' ? value[key] : fallback;
}

/** 写一个布尔开关：非布尔值直接拒绝 */
export async function writeBool(key, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  await writeStateFile({ [key]: enabled });
  return { [key]: enabled };
}
