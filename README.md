# dsh-lqconfig

个人用的 DSH 插件，在「设置」里提供 **LQ配置** 分区，集中放自己的小开关。

## 项目介绍

这是一个给 [DeepSeek Harness](https://www.deepseek.com/harness/)（简称 DSH）用的**本地插件**，把一批日常自用的小开关和代理能力收进一个面板，避免在多个工具/配置文件之间来回改。

它解决的问题很具体：

- DSH 默认走直连，国内访问境外模型/服务不稳定 → 插件内置 mihomo 内核和机场订阅，按需提供本地代理，**启动自动开、退出自动收尾**，不会留下指向死端口的断网配置。
- 想改全局规则（思考语言、回复风格等）→ 左下角点一下 `AGENTS.md` 直接编辑，保存即生效。
- 想看余额、想清 Cookie、想快速打开本地目录 → 都收进同一个面板和侧边栏。

主要能力一览：

| 能力 | 说明 |
|---|---|
| 机场代理 | 内置 mihomo v1.19.33 内核 + 订阅；8 秒预热（可配）、看门狗兜底、`GEOIP,CN,DIRECT` 国内直连分流、订阅定时刷新；机场类型固定「自动」（解析全量节点 + YouTube 真实验证选节点） |
| 系统代理开关 | 左下角「运行中 / 已关闭」秒切，只切开关不动内核；DSH 退出或异常退出时自动还原 |
| AGENTS.md 入口 | 左下角点一下直接打开 `AGENTS.md` 编辑，改完保存即生效 |
| 余额常驻显示 | 侧边栏底部显示余额，点击刷新 |
| Cookie 清理 | 关闭应用后自动清理旧认证 Cookie，阈值与保留条数可调 |
| 资源快捷打开 | 设置页开关 + 左下角入口，按固定路径打开程序/文件夹并置顶窗口 |
| 隐藏自带 API | 用自定义模型供应商替代 DSH 内置 DeepSeek 通道 |

设计原则：**全部状态只存本地 JSON，不联网上报**；所有会改动系统的地方（注册表代理、preset 补丁）都带备份和还原路径。

> 个人插件，界面固定中文，仅适配 **Windows x64**（内置 `mihomo.exe` 与 PowerShell 脚本）。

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
- **代理（机场）**（卡片）：内置 mihomo 内核，按订阅节点与地区偏好提供按需代理。
- **代理状态常驻显示**：侧边栏底部一枚状态徽标（圆点 + 当前节点），点开是详情面板；侧边栏折叠时只留圆点。
- **命令执行**（一行总开关）：一键全开/全关 visible-shell 的 4 个开关（命令窗口、服务窗口、对话结束自动关服务、总控台）；
  行右侧显示「全开 / 全关 / N 个开着」，点进去仍可单独调。开关由 visible-shell 插件提供，读写它的 state.json，即时生效。
- **强制终止当前任务**（滑块）：输入框下方状态条显示本轮运行时长 + 一键强制终止（先发官方中止信号，再收后台任务、终端、子代理）。
- **自动清理旧认证 Cookie**（滑块）：应用关闭后清理旧 cookie，可设「超过 N 条保留 M 条」，避免攒到顶破请求头上限。
- **屏蔽版本更新**（滑块）：把安装目录的更新源配置文件整份挪走，自动更新检查静默失败；关闭即原样放回，即时生效。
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

仓库已自带 `bin/mihomo.exe`（v1.19.33，61 MB），clone 下来即可用，不需要另外下载内核——只有删掉它，代理功能才会报「找不到内核」。该内核为 **Windows x64** 二进制。

## 结构

宿主半只做装配，功能都在 `src/` 下（目录与新增功能模板见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）：

- `index.js` —— 装配单：代理预热、体检定时器、订阅刷新、路由注册
- `src/features/*.js` —— 一个功能一个文件：`api-channel`（隐藏 API）、`update-block`（屏蔽更新）、`native-open`（打开资源管理器/程序）、`balance`、`force-stop`、`cookie-clean`、`proxy-health`、`proxy-routes`、`misc`（AGENTS.md / 重启）
- `src/router.js` —— 路由汇总；接口：`/dsh-lqconfig/api/state|set|balance|balance-enabled|balance-interval|native-setting|native-open|open-agents|restart|turn-clock|force-stop|force-stop-setting|cookie-clean|update-block|diag|proxy/*`
- `src/lib/*.js` —— 路径（`paths`）、state.json（`state`）、备份（`backup`）、HTTP（`http`）、宿主上下文（`host`）
- `client.js` —— 浏览器半（单文件，内部分 12 区，见文件头注释）：`settings.section` 分区、`sidebar.footer.action` 代理状态徽标、`shell.overlay` 状态详情面板
- `proxy.js` —— 代理模块：订阅解析、内核生命周期、按偏好选节点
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

## 代理（机场）

### 用法

1. 填入机场 Clash 订阅链接并保存——链接为空时开关不可用（前后端都校验）；
2. 拨开开关——这只是**授权**，允许 DSH 按需使用代理，**内核不会现在启动**；内核在真正需要时（或点「测试延迟并刷新节点」）才拉起，混合端口 `127.0.0.1:7910`、控制口 `127.0.0.1:9099`；
3. 点「读取地区」从订阅实际内容取地区列表（不硬编码，信息类节点如「剩余流量」会被剔除），按点击顺序作为优先级：选了「日本、新加坡」就先在日本里挑延迟最低的，日本全挂才用新加坡；不选则全部节点里挑最低；
4. 「测试延迟并刷新节点」立刻重拉一次订阅（不等 6 小时缓存过期），再对全部节点测速、按偏好选延迟最低的切过去。
5. **机场类型固定为「自动」**：设置页不再提供下拉。订阅按**全量节点**解析（各规则结果的并集，不漏节点）；选节点时对最快的几个候选**真实访问 `https://www.youtube.com/generate_204`**，第一个能通的才采用；全部候选都不通时回退到延迟选法。面板会标注「YouTube 已验证」，回退时标注「已按延迟回退」。

模型侧请求 `POST /dsh-lqconfig/api/proxy/ensure` 即可按需拉起内核并拿到代理地址。

### 自动故障转移（2026-11-23 起）

体检发现当前节点不合格时，插件会自己动手换，不用再手动点「测试延迟并刷新节点」：

- **判定**：每 30 秒体检一次；连不通，或延迟 > 2000 ms，**连续持续约 1 分钟**才算数（躲开偶发抖动）；
- **恢复**：一级重新测全组，在**已勾选的偏好地区**内换到可用节点（不跨到未勾选的地区）；「慢」触发时还要求候选节点的真实访问耗时也在阈值内，所以日本慢了会按偏好顺序轮到新加坡；换完仍不通，二级强制重拉订阅再选一次；
- **不硬凑**：「慢」触发时动手前会再复测一次（躲开首包/TLS 握手的瞬时尖峰）；如果换完还是当前这个节点，说明偏好地区里它已经是最优，本轮不切换并拉长冷却；
- **冷却**：恢复成功后 3 分钟内不再自动切；失败则 10 分钟后重试，避免反复切换把网络搞乱；
- **留痕**：日志与状态接口 `failover` 字段记录最近一次自动恢复（原因、原节点、新节点、结果）。

> 注意：内核进程本身退出不在自动恢复范围内（由看门狗还原系统代理，避免指向死端口）；开关关闭时也不会被自动拉起。

### 代理状态显示

侧边栏底部（设置按钮上方）常驻一枚徽标，状态每 20 秒刷新一次（只打本机 127.0.0.1）：

| 圆点 | 含义 |
|---|---|
| 绿 | 内核运行中，右侧显示当前节点名 |
| 琥珀 | 开关已授权，但内核还没拉起 |
| 灰 | 开关关闭，禁止使用 |
| 红 | 读取状态失败（宿主接口不通） |

点一下弹出详情面板：开关 / 内核版本 / 端口 / 当前节点 / 延迟 / 已运行时长 / 地区偏好 / 订阅缓存更新时间 / 上次选节点，并可「测试延迟并刷新节点」「停止内核」「刷新」。面板渲染在 `shell.overlay`，点空白处关闭；徽标注册在 `sidebar.footer.action`（`wide` 为 false 时只显示圆点）。设置页的「自动代理工具」卡片同样 20 秒自动刷新，并显示延迟、运行时长、订阅更新时间与上次选节点。

左下角徽标里，当前节点右侧只显示延迟数字（如「84ms」），并按延迟上色：≤400ms 绿、≤1000ms 黄、更慢或访问失败红——这是当前节点真实访问 YouTube 的耗时（宿主测速接口带 3 秒缓存）。刷新方式与余额一致：每 15 秒刷新、窗口恢复可见时立即刷新、点击立即测量；代理未运行时显示灰色「—」并每 4 秒补测一次，访问失败显示红色「网络错误」。

> 早期版本在输入框下方统计行（`conversation.composer.dock`）里挂过一枚「🟢 代理中 / 🟡 未代理 / 🔴 故障」胶囊，已在 2026-10-22 移除；组件与「打开 LQ配置」的跳转逻辑在 2026-11-24 重构时一并删除，需要恢复入口时从 git 历史找回。

状态字段由 `proxy.status()` 提供：`startedAt`（PID 文件 mtime）、`delay`（当前节点 history 延迟）、`providerUpdatedAt`（订阅缓存 mtime）、`lastPick`（`proxy-data/last-pick.json`，每次选节点成功后落盘）。

### 什么时候启动（启动预热 + 按需）

开关打开时，DSH 启动 **8 秒后**会在后台自动预热一次内核（不阻塞启动、失败只写日志不影响界面）。此后仍按需：

1. 点「测试延迟并刷新节点」
2. 直接调 `/api/proxy/ensure`

开关关闭时既不会预热，`ensure` 也会直接报「代理开关未开启」，即"禁止使用"。不想让它在启动时预热，把开关关掉即可。

关闭开关、或插件卸载（DSH 退出）时会停掉内核。**已实测**：从托盘「退出」关掉 DSH 后，旧内核进程确实消失，重开后是新进程（启动时间对得上预热延迟），不留孤儿。

### 什么时候更新

- **订阅/节点列表**：惰性刷新。缓存在 `proxy-data/providers/zhuiyun.yaml`，按文件 mtime 判断，`refreshMinutes` 默认 **360（6 小时）**；每次 `ensure` 或「读取地区」时检查一次，过期才重新拉订阅。没有定时器，不调用就不刷新。
- **选中的节点**：每次 `ensure` 都重新做——触发 provider 全量健康检查（目标 `https://www.youtube.com/generate_204`，4→6 秒超时），按偏好顺序取第一个有可用节点的地区里延迟最低的；偏好为空时在全部节点里选最低。选节点时会对最快的几个候选完整测一次 YouTube，选「通且完整请求耗时最低」的；全部不通则回退延迟选法。
- **改端口要重开**：代理跑着时改端口不生效，关掉开关再开一次；改节点偏好不用重开，下次 `ensure` 会自动重选。

### 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/proxy/state` | 开关、运行状态、当前节点、延迟、内核版本、运行起始时间、订阅更新时间、上次选节点、是否已存链接 |
| GET | `/api/proxy/regions` | 从订阅读地区列表（含每个地区的节点数） |
| GET | `/api/proxy/nodes` | 列出解析到的节点名与地区 |
| GET | `/api/proxy/yt-delay` | 当前节点访问 YouTube 的真实耗时（毫秒）；3 秒缓存，`?force=1` 重新测 |
| POST | `/api/proxy/set` | 改链接 / 开关 / 偏好 / 端口；关闭时自动停内核 |
| POST | `/api/proxy/ensure` | 拉起内核 + 按偏好选节点，返回代理地址；body 传 `{"force":true}` 时跳过订阅缓存判断、立刻重拉订阅（面板按钮即走这个） |
| POST | `/api/proxy/stop` | 停内核 |

### 相关文件

| 文件 | 说明 | 入库 |
|---|---|---|
| `proxy.js` | 订阅解析、内核生命周期、按偏好选节点 | 是 |
| `bin/mihomo.exe` | 官方 mihomo 内核（v1.19.33，61 MB，随仓库分发） | 是 |
| `proxy.json` | 订阅链接、开关、偏好、端口 | 否（含 token） |
| `proxy-data/` | 生成的 config、provider 缓存、PID | 否 |
