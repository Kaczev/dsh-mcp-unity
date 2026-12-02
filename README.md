# dsh-unity-mcp

<img src="assets/icon_00001_.png" width="128" alt="Unity MCP: white and blue cubes" />

把 [CoderGamester/mcp-unity](https://github.com/CoderGamester/mcp-unity) 接入 DSH，让 Agent 操作 Unity / Tuanjie（团结引擎）工程。当前 Agent 加载随包的 `unity` 技能后，可以查看或管理本地工程，再按任务加载安装、截图或引擎工具。

## 能做什么

**不依赖会话绑定：** 在 Windows 上查看已打开的工程、当前会话绑定和 profile 中保存的配置提示；按工程版本打开编辑器、检查就绪状态、准备 CoderGamester 安装、保存已加载场景和修改资源，或先保存再安全关闭编辑器。保存、关闭和就绪检查可能向工程加入一个小型 Editor 桥接，仍需编辑器正常编译并运行。

**依赖会话绑定：** 查询和编辑场景、GameObject、组件、材质与资源，查看控制台，以及调用上游提供的编辑器和测试功能。具体能力随上游版本变化。DSH 启动或加载 `unity` 技能时不会自动连接 Unity MCP。

本项目是 DSH 适配插件，不是 Unity、团结引擎或 CoderGamester 官方产品。控制编辑器内容前，必须在目标工程中安装并启动 [CoderGamester/mcp-unity](https://github.com/CoderGamester/mcp-unity)；可以自己安装，也可以让 Agent 准备安装。

## 安装 DSH 插件

需要 Node.js 22+、DSH `>=0.2.1-rc.3 <0.3.0`。当前 npm 发布版可在 DSH 插件管理中安装：

```text
dsh-unity-mcp@0.1.5
```

本地工程管理目前只支持 Windows。上游声明支持 Unity 2022.3 及以上版本。本插件已在团结引擎中验证。

## 连接你的工程

### 让 Agent 准备并绑定工程

可以直接说：“打开 `C:/Projects/MyGame`，准备 CoderGamester，再把这个工程绑定到当前会话。”如果编辑器已经打开且 MCP 已就绪，直接绑定即可。

先加载 `unity` 技能，再调用 `unity_project({"action":"list"})`。它分别列出已发现的编辑器、当前会话绑定和 profile 中保存的配置提示，不写桥接、不启动工程。无法读取工程路径的进程标为未知。若只问“开了哪些工程”，到这里就可以回答。

要检查指定工程是否就绪，请把绝对 `projectPath` 传给 `status`。它不启动编辑器，但可能写入 Editor 桥接并触发编译。`open` 还可能启动匹配版本的编辑器、导入资源并运行工程脚本。打开、检查、保存和关闭都不会建立或切换会话绑定。

**打开工程需要时间。** `status` 和 `open` 会等待编辑器完成当前导入、编译并回应新鲜握手。返回 `editor_ready` / `editorReady: true` 才表示这次就绪检查通过。`list` 中的 `running_not_verified` 只表示发现了进程。返回 `readiness_unconfirmed` 时，`running: true` 表示找到了工程进程，`editorReady: null` 表示未能确认就绪，不能据此断定仍在加载。`process_unconfirmed` 表示部分进程的工程路径不可读，不能确认该工程是否运行。不要重复启动；可先截图查看编辑器。

如果工程还没有 CoderGamester，加载 `setup` 组，再用 `unity_install_codergamester` 准备安装。对运行或启动中的工程，安装工具会先检查就绪状态；等待失败时不会改写依赖。离线准备安装不会打开工程。从插件 `0.1.2` 起，新安装固定到上游 [`d572dc8`](https://github.com/CoderGamester/mcp-unity/commit/d572dc88f1b982a0fdfc09cd14cfdfd760b658e8)，包含 `1.5.0` 发布后的控制台日志级别修复。安装工具保留其他包，不会替换已有的 CoderGamester 依赖。已有工程若要采用这项修复，请先备份，再通过 Package Manager 手动更新到上述提交。

编辑器就绪不等于 MCP 连通。Package Manager 还需下载并编译引擎包，编辑器内的服务也需要启动。如果缺少 Node 服务器构建文件，请在 `Server~` 目录运行 `npm install` 和 `npm run build`。DSH 安装工具不会替你下载或构建 Node 服务器，也不会绑定会话。

准备好后，调用 `unity_project({"action":"bind","projectPath":"C:/Projects/MyGame"})`。`bind` 必须指定绝对工程路径，会核对本机 Windows 编辑器和 MCP 端点是否匹配该工程，不会启动编辑器或安装依赖。绑定成功后，让要操作编辑器的 Agent 加载 `editor` 组，先做一次只读场景查询，再核对目标工程中有辨识度的对象或资源。

每个会话只能绑定一个工程。连接正常时，对同一工程再次 `bind` 会沿用连接。要换工程，先调用 `unity_project({"action":"unbind"})`（不传 `projectPath`），再绑定新工程。新会话和独立派生的会话不继承绑定。

### 自己在工程里安装

1. 在 Unity / Tuanjie 的 Package Manager 中选择 **Add package from git URL**，按上游安装说明添加：
   ```text
   https://github.com/CoderGamester/mcp-unity.git
   ```
2. 等待包解析和编译，在 **Tools → MCP Unity → Server Window** 启动服务。找到对应的 `Server~/build/index.js`；缺少时在 `Server~` 中运行 `npm install` 和 `npm run build`。
3. 告诉 Agent：“把 `C:/Projects/MyGame` 绑定到当前会话。”服务器无法自动发现时，可在 DSH 插件配置中为该工程保存已构建的 `serverPath`，然后显式绑定。
4. 在执行编辑的 Agent 中加载 `editor` 组，先用只读查询核对目标工程和场景。

## 使用与安全边界

新 Agent 起初只看到 `unity` 技能的目录条目，不会收到本插件的工具或上游 MCP 指令。当前 Agent 成功调用 `skill({"name":"unity"})`，或用户在这个会话中执行 `/unity` 后，才会看到 `unity_project`、`unity_load_tools` 和下方的六个主题技能。复制技能正文或从已加载的会话派生子 Agent 不会解锁这些工具和主题。旧配置 `lazyTools: false` 不再提供提前加载入口。

只加载任务需要的组，例如 `unity_load_tools({"groups":["capture"]})`。`setup` 提供安装和配置工具，`capture` 提供编辑器窗口截图，`editor` 提供引擎工具。`editor` 按 Agent 加载，且需要当前会话绑定才能开放引擎工具。加载组本身不绑定工程，也不修改工程。可多次追加组；空列表和未知组名会被拒绝。

引擎操作按领域组织：`unity_transform` 处理位置、旋转和缩放，`unity_scene` 管理场景，`unity_material` 管理共享材质与绑定，`unity_play` 查询或控制播放状态。其他操作保留上游名称。目标对象只能指定一个 `instanceId` 或 `objectPath`；对象详情默认只读自身且不展开组件属性，核对变换或组件值时需显式设置 `includeComponentProperties: true`。控制台默认返回 20 条且不带堆栈。

场景操作沿用上游副作用：创建场景使用 Single 模式；非 additive 加载会先尝试保存再替换已打开场景；删除场景不保存脏修改。场景 `save` 的 `scenePath` 是当前活动场景的另存目标，必须配合 `saveAs: true`，不能用来选择待保存场景。工程级安全保存请用 `unity_project`。材质修改会保存共享资源；未知 shader 属性可能被上游忽略，写后应回读。播放 `pause` 是切换操作，失败或超时后先查状态，不要盲目重试。

适配层会拒绝容易误操作的参数，包括冲突目标、缺省父级、越界 layer、非有限数值及不受上游支持的材质路径。组件更新可能添加组件或留下部分修改，批量调用也不保证所有操作可回滚；工具成功回执不能替代回读验证。

打开工程可能导入资源、运行工程内的编辑器脚本；安装包也会执行第三方代码。请只操作可信且已备份的工程。工具不会用不匹配的编辑器版本自动升级工程；自定义编辑器位置或多个匹配时，需要提供确切的 `editorPath`。

保存会处理所有已加载的具名场景和修改资源；未命名场景需先在编辑器中选择保存路径。Play Mode 和 Prefab Mode 会阻止保存与关闭。关闭只有在保存成功后才请求正常退出，并确认目标工程进程结束；不强杀，不提供丢弃修改选项。超时可能意味着操作已开始，重试前先检查编辑器。

`unity_play` 的 `play` 和 `stop` 会等编辑器确认目标模式。`mcp__unity__recompile_scripts` 在 Edit Mode 请求重新编译，返回错误和警告数量。编译成功时会等程序集重载和编辑器恢复更新。三种操作默认最多等 10 分钟，可用 `timeoutMs` 缩短等待。收到带 `operationId` 的 `unconfirmed` 时，用 `unity_project` 的 `operation` 动作查询同一次操作。请在同一个会话中查询，并在发送下一次写操作前核实编辑器状态。

这些操作与就绪、保存、关闭和安装共用 `Assets/Editor/DshUnityMcp` 下的桥接脚本。首次安装或升级可能触发编译，Play、Stop 和重新编译会先确认编辑器处于 Edit Mode 才安装。升级时会把已知旧版本备份到 `Library/DshUnityMcp`，遇到自定义或未知版本时会报告冲突。安装修改包依赖或已有自动启动设置前也会保留 `.dsh-backup`。

## 配置

`setup` 组中的 `unity_configure_project` 可以在当前 profile 保存可选的工程配置提示。提示只在显式绑定同一工程时使用。保存不会建立或切换绑定，但 DSH 应用配置时可能重载插件并清空已有绑定；可用 `unity_project list` 确认。多个工程同时运行时，请为它们安排不同的 MCP 端口。

```json
{
  "projectPath": "C:/Projects/MyGame"
}
```

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `projectPath` | 空 | 可选的工程绝对路径；标明这组配置提示适用于哪个工程，不能代替 `bind` 的 `projectPath` |
| `serverPath` | 空 | 已构建的上游 `Server~/build/index.js` 绝对路径；优先于自动发现 |
| `host` | 空 | 覆盖 `UNITY_HOST`；留空沿用上游设置 |
| `port` | `0` | 覆盖 `UNITY_PORT`；0 沿用项目设置 |
| `authTokenPath` | 空 | 可选认证文件绝对路径；不在配置中存 token |
| `toolCallTimeoutMs` | `120000` | 上游 MCP 调用超时，1000–600000 毫秒；不控制本地工程打开的等待时间 |

插件在工程的 `Packages` 或 `Library/PackageCache` 下查找 `com.gamelovers.mcp-unity` 的服务器。确认工程缺少该包时，绑定会报 `codergamester_missing`。存在多个缓存版本时需明确指定 `serverPath`，也可以使用单独克隆并构建的上游服务器。

桥接进程读取工程的 `ProjectSettings/McpUnitySettings.json`，默认使用该工程的认证文件。不要把 token 提交到 Git。绑定只接受可核实归属的本机回环端点，不支持远程或通配监听地址。

## 排障

- **工程就绪检查一直未确认**：进程已发现时不会据此报为“仍在加载”。用 `unity_capture_window` 并指定 `projectPath` 查看编辑器面板，再检查包解析、编译错误、模态窗口或自动刷新；不要因为超时再次启动编辑器。
- **查看编辑器窗口**：加载 `capture` 组后可调用 `unity_capture_window({projectPath: "C:/Projects/MyGame"})`，不依赖 MCP 或 Editor 桥接。仅支持 Windows，返回指定工程主窗口的图片附件，不抓桌面、不切换焦点、不还原最小化窗口。最小化、窗口不可用会报错；GPU 视图可能黑屏或未刷新，主窗口截图也不保证包含独立弹窗。截图可能包含工程中的敏感内容。工具仅为截图 PowerShell 子进程指定 `-ExecutionPolicy Bypass`，不修改系统或用户策略。
- **安装等待失败**：运行中的工程尚未回应就绪检查，依赖未修改。先让工程完成加载；若修改过桥接源码，需人工处理冲突。
- **Built CoderGamester server not found**：确认引擎包已经安装且 Node 服务器已构建，或手工设置 `serverPath`。
- **Multiple cached CoderGamester servers found**：明确选择 `serverPath`。
- **切换 Play Mode 或编译时断线**。用 `unity_project list` 查看绑定。`reconnecting` 表示插件正在尝试恢复原编辑器实例的连接，通常最多等 60 秒。等待 Play、Stop 或编译结果时，重连窗口可以延长。已加载的工具会保留，这期间发起的编辑器调用会直接报错，不会排队或重放。恢复后先查场景和 Play Mode 状态；断线前发出的写操作可能已经生效，先回读再决定要不要重试。
- **绑定显示 `disconnected`**。首次绑定失败或自动重连超时都可能进入这个状态。已失效的编辑器工具会撤下。检查目标工程的 Server Window、端口、认证文件和 DSH MCP 日志后，对同一工程执行 `bind`，再用只读查询核对场景。已加载的 `editor` 组无需重新加载。

## 开发与来源

```sh
npm install
npm test
npm run build
npm run pack:check
```

测试覆盖服务器发现、配置边界、就绪等待、安装保护、保存关闭和 Agent 隔离。`scripts/measure-tools.mjs` 比较本地工具定义的 UTF-8 字节数；该值不是模型 token 数。

本适配插件采用 MIT 许可证。上游 [CoderGamester/mcp-unity](https://github.com/CoderGamester/mcp-unity) 也采用 MIT 许可证；本包不分发上游引擎或服务器源码。图标由 Krea 2 Turbo 生成，不使用 Unity 官方标志。许可与素材说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 按需技能目录

[unity](skills/unity/SKILL.md) 是入口。加载后，当前 Agent 可按任务调用以下技能；不必一次加载所有正文。

- [unity-project-context](skills/unity-project-context/SKILL.md)：核对工程、编辑器和 MCP 连接，安全地管理工程。
- [unity-install-codergamester](skills/unity-install-codergamester/SKILL.md)：区分缺包、未编译和服务未启动，在授权后安装固定版本并验证。
- [unity-scene-and-code](skills/unity-scene-and-code/SKILL.md)：编辑场景、对象、组件、Prefab 和 C# 脚本，保护已有引用。
- [unity-ui-and-input](skills/unity-ui-and-input/SKILL.md)：确认 UI 框架和输入系统，验证界面、焦点和交互。
- [unity-gameplay-and-assets](skills/unity-gameplay-and-assets/SKILL.md)：实现玩法与生命周期逻辑，处理材质和其他共享资源。
- [unity-verification-and-recovery](skills/unity-verification-and-recovery/SKILL.md)：验证 Play Mode 行为，排查失败和可能只完成一部分的修改。

入口和六个主题技能随 npm 包分发。插件启用时注册入口；主题只注册到实际加载入口的 Agent，并在该 Agent 销毁或插件禁用时撤销。无需另建用户级副本或目录联接。若旧版留下同名本地入口，先核对来源，再把旧副本移到技能扫描范围之外备份。插件不会改写或删除独立用户技能；同名条目仍由宿主按作用域和优先级选择。
