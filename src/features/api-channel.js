/**
 * 「隐藏 API」通道开关 —— 写 profiles/desktop/cordis.patch.yml，带备份。
 *
 * 关闭开关 = 在同一份补丁里插入一段「llm-deepseek disabled: true」；
 * 打开开关 = 把这一段整块删掉。
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import { AGENTS_FILE, patchPath, exePath } from '../lib/paths.js';
import { stamp, pruneBackups } from '../lib/backup.js';
import { sendJson, readBody } from '../lib/http.js';

const BLOCK_START = '# >>> dsh-lqconfig: DeepSeek API 通道开关（自动生成，请勿手改）';
const BLOCK_END = '# <<< dsh-lqconfig';
const ROW_ID = 'llm-deepseek';
const ROW_NAME = '@deepseek-ai/dsh-llm-deepseek-api-key';

/** 要插入补丁的禁用块 */
function disabledBlock() {
  return [
    BLOCK_START,
    '- id: ' + ROW_ID,
    "  name: '" + ROW_NAME + "'",
    '  disabled: true',
    BLOCK_END,
    '',
  ].join('\n');
}

/** 聚合给 /api/state 与 /api/set 用的字段 */
export async function summarize() {
  const file = patchPath();
  const exists = existsSync(file);
  const text = exists ? await fs.readFile(file, 'utf8') : '';
  return {
    enabled: !text.includes(BLOCK_START),
    agentsExists: existsSync(AGENTS_FILE),
    agentsPath: AGENTS_FILE,
    exists,
    patchPath: file,
    exe: exePath(),
  };
}

/** 开关写入：改补丁文件，返回是否真的变了（前端据此决定要不要重启） */
export async function writeEnabled(enabled) {
  const file = patchPath();
  if (!existsSync(file)) throw new Error('找不到 profile patch：' + file);

  const text = await fs.readFile(file, 'utf8');
  const hasBlock = text.includes(BLOCK_START);
  let next = text;

  if (enabled) {
    const start = text.indexOf(BLOCK_START);
    if (start >= 0) {
      const end = text.indexOf(BLOCK_END, start);
      const cut = end >= 0 ? end + BLOCK_END.length : text.length;
      const before = text.slice(0, start).replace(/\s+$/, '\n');
      const after = text.slice(cut).replace(/^\s+/, '');
      next = before + after;
    }
  } else if (!hasBlock) {
    next = text.replace(/\s*$/, '\n\n') + disabledBlock();
  }

  if (next === text) return { changed: false, backup: null };

  const bak = file + '.bak-lqconfig-' + stamp();
  await fs.copyFile(file, bak);
  await pruneBackups(file);
  await fs.writeFile(file, next, 'utf8');
  return { changed: true, backup: bak };
}

export const routes = [
  {
    method: 'POST',
    path: '/api/set',
    handle: async (req, res) => {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
      }
      const result = await writeEnabled(body.enabled);
      return sendJson(res, 200, { ok: true, ...result, ...(await summarize()) });
    },
  },
];
