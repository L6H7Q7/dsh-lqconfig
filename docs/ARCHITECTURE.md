# 架构说明

> 目的：以后加功能、改功能时，知道「该动哪个文件」，不用再翻 2000 行大文件。

## 一句话

插件分两半：**宿主半**（Node，真干活）和**浏览器半**（`client.js`，画界面）。两半只通过 `/dsh-lqconfig/api/*` 交流。

## 目录

```
index.js                 装配单：定时器、预热、路由注册（约 170 行）
proxy.js                 代理内核：订阅解析 / 生命周期 / 选节点（883 行，暂未再拆）
system-proxy.js          系统代理开关 + 看门狗
src/
  router.js              路由汇总：FEATURES 数组 + /api/state 聚合
  lib/
    paths.js             所有路径与常量 —— 改目录只改这里
    state.js             state.json 读写（readStateFile / writeStateFile）
    backup.js            写文件前的备份与清理（stamp / pruneBackups）
    http.js              sendJson / readBody / errorText
    host.js              宿主上下文、hostService、log
  features/              一个功能一个文件
    api-channel.js       「隐藏 API」：写 cordis.patch.yml
    update-block.js      屏蔽版本更新：搬 app-update.yml
    native-open.js       打开资源管理器/程序 + 扩展名名单
    balance.js           余额
    force-stop.js        强制终止 + 回合计时 + /api/diag
    cookie-clean.js      认证 Cookie 自动清理
    proxy-health.js      体检 + 自动故障转移 + 代理地址状态文件
    proxy-routes.js      代理 HTTP 接口
    misc.js              打开 AGENTS.md / 重启应用
client.js                浏览器半（单文件，内部分 12 个区，见文件头）
scripts/                 pwsh 脚本：余额、资源管理器置顶、系统代理
```

## 一个功能模块长什么样

```js
// src/features/xxx.js
export const routes = [
  { method: 'POST', path: '/api/xxx', handle: async (req, res, url) => { /* ... */ } },
];

/** 可选：/api/state 会把它合并进返回体 */
export async function summarize() {
  return { xxx: await readXxx() };
}
```

- `routes`：精确匹配 `method + path`，按 `FEATURES` 顺序分发
- `summarize`：`/api/state` 把所有模块的返回值合并成一个对象给前端

## 加一个「开关卡片」：5 步

1. 新建 `src/features/xxx.js`，导出 `routes` 和 `summarize`
2. 在 `src/router.js` 的 `FEATURES` 数组里加一行
3. 在 `client.js`「8. 设置页装配」的 `renderList()` 里加一条行配置
4. 要二级页就写 `detailXxxCard()`，并在 `renderDetail()` 加一个分支
5. README 的功能表补一行

## 约束（不要破坏）

- **`client.js` 必须是单文件**：DSH 的浏览器模块只加载一个 bundle，不能 `require('./别的文件.js')`
- 插件内路径统一走 `src/lib/paths.js` 的 `rootPath()`，**不要**在别处写 `new URL('./x', import.meta.url)`（文件一搬家就指错）
- 定时器、子进程、事件监听一律用 `ctx.effect` 注册清理，避免卸载后泄漏
- 开关状态统一写 `state.json`，通过 `src/lib/state.js`，不要各自拼 JSON
- 宿主的 `ctx` 不要在模块顶层直接用，用 `src/lib/host.js` 的 `hostService()` / `log()`

## 验收

- `node --check` 全部 `.js` 通过
- `import()` 一次 `index.js` 无报错（导出 `apply, inject, name`）
- 重启 DSH 后：设置 → LQ配置 各开关可拨、左下角代理徽标在、「命令执行」总开关能一键全开/全关
