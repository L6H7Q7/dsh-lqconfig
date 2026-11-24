/**
 * 宿主上下文与按需取 Host 服务。
 *
 * 注意：apply() 里才拿得到 ctx，而功能模块在 import 时就定义了函数，
 * 所以用「先设置、后读取」的方式，不在模块顶层硬依赖任何服务。
 */

let pluginContext = null;

/** apply() 时调用一次，供各功能按需取 Host 服务 */
export function setPluginContext(ctx) {
  pluginContext = ctx;
}

/** 插件卸载时清掉，避免指向已经销毁的 ctx */
export function clearPluginContext(ctx) {
  if (pluginContext === ctx) pluginContext = null;
}

/** 按名字取 Host 服务；没有或抛错都返回 undefined，让调用方自己兜底 */
export function hostService(name) {
  if (!pluginContext) return undefined;
  try {
    const service = pluginContext.get(name);
    return service || undefined;
  } catch {
    return undefined;
  }
}

/** 写日志：失败不影响业务流程 */
export function log(level, message) {
  try {
    const logger = pluginContext && pluginContext.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message);
  } catch { /* 日志失败不影响业务 */ }
}
