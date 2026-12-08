# dsh-lqconfig

个人用的 DSH 插件，在「设置」里提供 **LQ配置** 分区，集中放自己的小开关。

## 项目介绍

这是一个给 [DeepSeek Harness](https://www.deepseek.com/harness/)（简称 DSH）用的**本地插件**，把一批日常自用的小开关收进一个面板，避免在多个工具/配置文件之间来回改。

它解决的问题很具体：

- 想改全局规则（思考语言、回复风格等）→ 左下角点一下 `AGENTS.md` 直接编辑，保存即生效。
- 想看余额、想清 Cookie、想快速打开本地目录 → 都收进同一个面板和侧边栏。

主要能力一览：

| 能力 | 说明 |
|---|---|
| AGENTS.md 入口 | 左下角点一下直接打开 `AGENTS.md` 编辑，改完保存即生效 |
| 余额常驻显示 | 侧边栏底部显示余额，点击刷新 |
| Cookie 清理 | 关闭应用后自动清理旧认证 Cookie，阈值与保留条数可调 |
| 资源快捷打开 | 设置页开关 + 左下角入口，按固定路径打开程序/文件夹并置顶窗口 |
| 隐藏自带 API | 用自定义模型供应商替代 DSH 内置 DeepSeek 通道 |
| Python 通道 | 一键把执行通道从 pwsh 换成 python 工具，开关即时生效 |

设计原则：**全部状态只存本地 JSON，不联网上报**；所有会改动系统的地方（preset 补丁、更新源文件）都带备份和还原路径。

> 个人插件，界面固定中文，仅适配 **Windows x64**（内置 PowerShell 脚本）。

## 功能

- **隐藏 API**（滑块）：等价于在 `profiles/desktop/cordis.patch.yml` 写入
  `- id: llm-deepseek` + `disabled: true`。开启后设置页的「DeepSeek」卡片与
  模型选择器里的「DeepSeek」分组一起消失；DeepSeek 账号通道不受影响。
- **左下角 AGENTS.md 入口**：侧边栏底部最上方一行显示 `AGENTS.md`（绿点=文件存在，灰点=文件不存在），
  点一下用系统默认编辑器打开 `$DSH_HOME/AGENTS.md`，直接编辑、保存即生效（DSH 检测到文件变化后
  下次请求重新加载）。设置页不再提供「全局规则」开关，插件也不再改写 profile 补丁。
- **打开资源管理器和程序**（滑块）：点聊天里的本地绝对路径链接时，默认同时请求资源管理器与默认程序；
  卡片里的两个扩展名名单可以把个别类型固定成单路——「只开文件夹」默认放 `apk`（点 apk 不再拉起
  MuMu），「只开程序」默认放 exe 等执行型文件（只启动、不弹资源管理器）。
  同一路径（文件按父目录比）已有资源管理器窗口时，先恢复并置顶该窗口——文件还会被选中并
  滚动到可见——不再新开；查不到才新开。查询失败或超时一律退回新开，点击不会失效。
  查找与置顶由 `scripts/focus-explorer.ps1` 完成，开关与名单状态只写 `state.json`，改动代码需重启。
- **命令执行**（一行总开关）：一键全开/全关 visible-shell 的 4 个开关（命令窗口、服务窗口、对话结束自动关服务、总控台）；
  行右侧显示「全开 / 全关 / N 个开着」，点进去仍可单独调。开关由 visible-shell 插件提供，读写它的 state.json，即时生效。
- **强制终止当前任务**（滑块）：输入框下方状态条显示本轮运行时长 + 一键强制终止（先发官方中止信号，再收后台任务、终端、子代理）。
- **自动清理旧认证 Cookie**（滑块）：应用关闭后清理旧 cookie，可设「超过 N 条保留 M 条」，避免攒到顶破请求头上限。
- **屏蔽版本更新**（滑块）：把安装目录的更新源配置文件整份挪走，自动更新检查静默失败；关闭即原样放回，即时生效。
- **Python 通道**（滑块）：把模型的执行通道从 `pwsh` 换成 `python`。开 = 注册 `python` 工具（直接 spawn 本机自带的 CPython）、用 `tools.guard()` 拦掉 pwsh 调用、并在 `~/.dsh/AGENTS.md` 顶部注入一段「请用 python」的说明；关 = 三件事一起撤回，pwsh 立刻恢复可用。**两个方向都即时生效、不用重启**。
  - 为什么用工具守卫而不是把 `tool-pwsh` 插件行 `disabled`：行被停用后工具从注册表消失，**历史会话恢复会失败**（`RemoteError: tool-pwsh … waiting for shell`），表现就是「禁用后发不出消息」。守卫只拒新调用，工具仍在册，老会话照常恢复。
  - `AGENTS.md` 的注入块用 `<!-- lqconfig:python-channel:begin -->` / `<!-- …:end -->` 包裹，只动自己那一段，关掉即整段删除、原文逐字还原（自检覆盖字节级还原）。
- **余额显示**（滑块）：左下角显示账户余额，轮询间隔可在二级页调（1–60 分钟）。
- **改动即时保存**：拨动滑块立刻写补丁，并保留备份（`.bak-lqconfig-<时间戳>`）。
- **拨动即自动重启**：保存成功后直接触发重启，不再二次询问；没有实际变化时不重启、不备份。
  重启由独立助手进程 `restart-helper.mjs` 执行（隐藏窗口）：洗掉宿主的
  `ELECTRON_RUN_AS_NODE` 后拉 EXE，按 PID 逐个杀（排除助手自己，避免
  `taskkill /f /im` 把助手一起杀掉导致「只关闭不重启」），再校验新实例是否真的起来，
  失败走 `cmd /c start` 兜底。全过程写 `%TEMP%\dsh-lqconfig-restart.log`。

## 前置：安装 DeepSeek Harness

本插件只是 DSH 的一个本地插件，**先装好 DSH 本体**才能用。当前测试版为 0.2.x，三种装法：

### 方式一：桌面版（推荐，不用装 Node.js）

| 平台 | 下载 |
|---|---|
| Windows x64 | <https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe>（约 265 MB） |
| macOS Apple 芯片 | <https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg> |
| macOS Intel | <https://download.deepseek.com/desktop/dsh-latest-macos-x64.dmg> |

下载后双击安装（Windows 安装到当前用户，可自选目录），打开应用 → 「设置 → 模型」填入自己的 API Key 即可开始使用。桌面版自带运行环境，**不需要预装 Node.js**。

### 方式二：命令行 / 网页版（需要 Node.js）

```bash
npx @deepseek-ai/dsh web
```

启动后按终端提示的地址在浏览器打开。适合开发者和远程服务器。

### 方式三：从源码安装

```bash
git clone https://github.com/deepseek-ai/deepseek-harness
```

按仓库内说明完成依赖安装与构建。

> 官方入口与最新版本以 <https://www.deepseek.com/harness/> 为准。

装好 DSH 后，继续下一步安装本插件。

## 安装

把本目录放进 `$DSH_HOME/profiles/<profile>/local/dsh-lqconfig/`，并在该 profile 的
`cordis.patch.yml` 里加：

```yaml
- insert:
    - id: dsh-lqconfig
      name: ./local/dsh-lqconfig/index.js
```

重启 DSH 后，设置 → LQ配置。

## 结构

宿主半只做装配，功能都在 `src/` 下（目录与新增功能模板见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）：

- `index.js` —— 装配单：定时器、路由注册
- `src/features/*.js` —— 一个功能一个文件：`api-channel`（隐藏 API）、`update-block`（屏蔽更新）、`native-open`（打开资源管理器/程序）、`balance`、`force-stop`、`cookie-clean`、`session-index`、`misc`（AGENTS.md / 重启）
- `src/router.js` —— 路由汇总；接口：`/dsh-lqconfig/api/state|set|balance|balance-enabled|balance-interval|native-setting|native-open|open-agents|restart|turn-clock|force-stop|force-stop-setting|cookie-clean|update-block|session-index|diag`
- `src/lib/*.js` —— 路径（`paths`）、state.json（`state`）、备份（`backup`）、HTTP（`http`）、宿主上下文（`host`）
- `client.js` —— 浏览器半（单文件，内部分 11 区，见文件头注释）：`settings.section` 分区、`sidebar.footer.action` 左下角 AGENTS.md 入口与余额、`shell.overlay` 通知层
- `scripts/focus-explorer.ps1` —— 找同路径资源管理器窗口并置顶（`-Check` 只查不动）；解析输出单行 JSON
- `scripts/balance.ps1` —— 余额取数
- `package.json` —— 声明 `dsh.client`

## 备注

- 个人插件，界面固定中文
- 关掉「隐藏 API」同样即时保存，重启后恢复显示
- 规则统一写在 AGENTS.md，插件不再注入或改写任何系统提示

## 打开资源管理器和程序

开关打开后，点路径链接默认做两件事：用 Windows 默认程序打开该文件、用资源管理器定位并选中它。
`state.json` 里两个扩展名名单可以把个别类型固定成单路（保存即时生效，不触发重启）：

| 键 | 界面 | 命中后 |
| --- | --- | --- |
| `folderOnlyExts` | 只开文件夹 | 只定位选中，绝不调用默认程序。默认 `["apk"]`——点 apk 只弹文件夹，MuMu 不会启动 |
| `programOnlyExts` | 只开程序 | 只用默认程序打开，不弹资源管理器。默认 `exe/com/bat/cmd/vbs/vbe/ps1/msi/lnk/scr` |

几条规则：

- 名单外的文件：两路都做，与旧版 `both` 完全一致。
- 目录不受名单影响，只走「打开文件夹」一路（旧版两路会各开一个窗口）。
- 同一个扩展名不能同时出现在两个名单里，重叠时保存直接被拒。
- `programOnlyExts` 清空后，exe 等会恢复两路都做，启动程序时会多弹一个资源管理器窗口。
- 每边最多 32 项；扩展名自动转小写，`.apk` 与 `apk` 等价；多段扩展名按最后一段匹配（`tar.gz` 记作 `gz`）。
- 旧版三选一的 `nativeOpenMode` 字段不再读取，留在 `state.json` 里不影响任何行为。

「两路都做」时宿主并行做两件事：默认程序打开该路径、资源管理器定位到它。资源管理器这一路会先「查重」：

1. 目录比同路径；文件比父目录（命中后还要选中文件本身）。
2. 命中：切到该标签 → `ShowWindow(SW_RESTORE)` → Alt + `AttachThreadInput` 组合强推前台（Win11 前台锁
   会静默拒绝后台进程的 `SetForegroundWindow`）→ 文件再 `SelectItem` + UI Automation `ScrollIntoView`
   滚动到可见 → 返回 `reused: true`，不再新开窗口。
3. 未命中 / 脚本失败 / 4 秒超时：照旧 `explorer.exe` 新开，返回值带 `reused: false`。

实测（Win11 build 26300）：标签页模式下每个标签是独立顶层 `CabinetWClass` 窗口，
`Shell.Application.Windows()` 能分别返回它们的真实路径；最小化窗口依然可枚举；跨标签置顶、选中、
滚动均生效。脚本单次耗时约 0.35–0.7 秒（PowerShell 冷启动 + `Add-Type` 编译）。

`index.js` 的 `focusExistingExplorer()` 负责调脚本，`openExplorerForPath()` 决定「命中即返回、否则走原路径」。
单独调试：`powershell -NoProfile -File scripts/focus-explorer.ps1 -Target 'D:\某目录' -Mode directory -Check`
（`-Check` 只查询不置顶）。
