/**
 * HTTP 小工具：所有功能模块共用，避免每个文件各写一份。
 */

/** 统一回包：JSON + 不缓存 */
export function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/** 读 JSON 请求体；空体或坏 JSON 一律当 {}，交给各接口自己校验字段 */
export async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

/** 常用错误文字：Error → message，其余转字符串 */
export function errorText(error) {
  return error && error.message ? error.message : String(error);
}
