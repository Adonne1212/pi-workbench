# Pi 工作台架构与维护

## 项目边界

[项目目录](../projects.mjs) 在 SQLite 中独立维护项目 ID、名称、目标、修订号和工作区成员关系。项目编辑使用乐观并发检查，目录冲突时整笔回滚。旧任务和回执按原工作区身份参与查询。案头筛选只影响展示。工作区登记、执行隔离、任务发布和验收仍由任务自身控制。

[决策记录](../decisions.mjs) 按项目追加不可变版本，操作编号用于重试去重。修订前核对项目版本和决定版本。来源保存任务编号、当时的规格版本、运行编号及摘要摘录。网页按需读取选中项目的记录。前台 Pi 先排除已作废及过期的决定，再按时间取最近六条，避免作废后旧版本重新出现。

## 项目元信息

| 项目 | 当前约定 |
| --- | --- |
| 项目名 | Pi 工作台，Git/npm 标识 `pi-workbench` |
| 权威源码 | [Pi 工作台](https://github.com/Adonne1212/pi-workbench)，发布分支为 `main`，基线与待办见 [当前状态](STATUS.md) |
| 主要用户与场景 | 个人使用。长期项目开发、从论文思路到代码、文档交付及日常事务共享一个对话入口 |
| 产品定位 | 让一个人从单入口统筹多项目、多任务。案头汇总状态，讨论关注与后台执行分开，任务账本保留跨会话进度。由用户决定优先级、发布和验收。设计借鉴 Personal Agent 和 Super Agent 的思路 |
| 本机已验证环境 | Windows，Node v26.15.0 和 v25.9.0，Pi 1.5.0。前端无需构建，包没有 npm 运行依赖 |
| 上游与模型 | 上游是已安装的 [Pi Coding Agent](https://github.com/earendil-works/pi)。复用用户配置的 Pi 模型和 RPC 工具 |
| 界面 | [Pi 书房 Editorial V2](DESIGN.md) 定义当前 UI 方案与验收标准 |

## 入口与执行

沿用同一张案头和一个讨论入口。参考 [Mira](https://mira.pro/zh) 把进度和干预放在讨论附近，参考 [openSkydive](https://github.com/ThinkFlowLab/openSkydive) 让用户选择本地或云端模型，并借鉴 [MiniSkydive](https://github.com/MiG-NJU/MiniSkydive) 的执行中交互。这里保留显式操作。Enter 发给讨论，只有点「补充给任务」才把当前文字交给指定执行轮次。语音沿用转写后确认，不持续监听或采集屏幕。

网页从 Pi 读取可选模型，凭据、协议和模型定义继续由 Pi 管理。发布和续做时记录所选提供方与模型 ID。运行中改选只改变后续请求。排队时模型不一致会等待，用户可选回原模型，或先暂停再明确续做。更改同名提供方的网关地址或授权会改变数据去向，操作前需自行核对 Pi 配置。

补充操作核对任务、执行轮次和操作编号。SQLite 写入、Pi 接受排队、执行器读到补充是三个时点。收到补充不代表已按其完成，是否符合要求仍由用户验收。

## 代码地图

| 文件 | 职责 |
| --- | --- |
| [`web.mjs`](../web.mjs)、[`web/`](../web/) | 绑定本机 HTTP，协调前台 Pi RPC。浏览器从 `/api/state` 读取对话和任务，用户通过网页操作发布与审核 |
| [`models.mjs`](../models.mjs)、[`web/model-view.js`](../web/model-view.js) | 通过 Pi RPC 读取提供方和模型 ID，核对切换结果与本机固定选择。网页队列记录获准使用的模型，执行器发送前再次核对 |
| [`model-probe.mjs`](../model-probe.mjs)、[`probe-context.ts`](../probe-context.ts)、[`models.test.mjs`](../models.test.mjs) | 在临时目录用独立 Pi 测试固定短句。检查模型身份和提示覆盖扩展后才发请求。以本机 HTTP 服务验证四种协议的实际请求 |
| [`chat-versions.mjs`](../chat-versions.mjs)、[`chat-branch.test.mjs`](../chat-branch.test.mjs) | 历史消息定位、原生分叉、版本选择和重试回执。回归捕获真实 Pi 发给隔离服务的对话内容 |
| [`launch.mjs`](../launch.mjs)、[`runtime.mjs`](../runtime.mjs)、[`extension.ts`](../extension.ts) | 终端入口与公共启动路径。前台用 Pi 扩展讨论需求、读取上下文和登记任务，扩展调度已发布任务 |
| [`store.mjs`](../store.mjs)、[`worker.mjs`](../worker.mjs)、[`worker-process.mjs`](../worker-process.mjs) | SQLite 保存任务版本、证据、审核和执行槽。执行器用任务会话运行原生 Pi。Windows 停止未确认时保留执行槽 |
| [`record-search.mjs`](../record-search.mjs)、[`web/search-view.js`](../web/search-view.js) | 案头检索可见任务、分版本的成果正文、当前有效决定与当前分支的对话。按用户发言回执归属回复 |
| [`chat-history.mjs`](../chat-history.mjs) | 按分支定位历史消息，读取分页与长会话末尾，支持早期消息重发 |
| [`task-recall.mjs`](../task-recall.mjs)、[`web/task-rules.js`](../web/task-rules.js) | Pi 按工作区或具名项目回顾进展，复用案头的待办、审核和队列规则 |
| [`conversation-context.mjs`](../conversation-context.mjs)、[`chat-receipts.mjs`](../chat-receipts.mjs) | 网页讨论按发言回执选择活动分支的历史轮次，工具调用期间固定范围 |
| [`workspace.mjs`](../workspace.mjs)、[`history.mjs`](../history.mjs)、[`skills.mjs`](../skills.mjs)、[`voice.mjs`](../voice.mjs) | 项目定位、按项目查历史、技能选择与装载证据、现有语音桥接 |

论文页由 [材料查阅](../context.mjs) 提取，[摘录登记](../paper-sources.mjs) 将选段与草稿修订关联。[执行器工具](../worker-sources.ts) 按运行编号读取已发布的材料，[阅读页](../paper-view.mjs) 用同一版本打开原件。

### 数据与运行边界

- 每个工作台数据目录只由一个前台入口使用。默认数据目录是 Pi 用户目录下的 `workbench`，可用 `PI_WORKBENCH_HOME` 指定独立测试目录。批准的发布会进入执行队列。启动日常入口前先核对已排队和执行中的任务。
- 历史任务沿用登记的目录、分支和产物路径。有已选择的对话版本时，网页与终端都按该文件续接。首次使用版本功能前，唯一会话按文件续接，其余情况沿用 Pi 的按目录规则。新任务应明确指向目标项目。
- 浏览器草稿按网址的 origin 保存。正式服务沿用 `http://127.0.0.1:4173`。Git 只保存源码、项目文档、测试夹具和经确认的设计参考。真实任务库、会话、个人配置、凭据和原始回执留在本机数据目录或授权归档位置。

## 开发流程

| 命令（仓根目录） | 用途与证据范围 |
| --- | --- |
| `npm.cmd run check:docs` | 验证仓内 Markdown 文件引用能解析。历史本机路径与外部网址在文档中另行注明 |
| `npm.cmd run test:ui` | 前端逻辑和 DOM 断言，无浏览器或模型调用 |
| `npm.cmd run preview` | 在随机本机端口打开真实网页与 HTTP 后端，预置合成任务并以 RPC 夹具提供模拟对话。独立临时任务库，退出后清理。用于浏览器交互。发布可验证到排队，成果与人工审核用预置待审任务，预览不连接真实执行器 |
| `npm.cmd run smoke:pi` | 检查已安装 Pi 的 RPC 与扩展。使用独立任务库，不发送 prompt |
| `npm.cmd test` | 完整回归。包括上述文档和 UI 测试，以及本机 HTTP、SQLite、Git worktree、Windows 停止、真实 Pi 与模拟模型的集成测试 |

1. 从 `main` 为当前目标建立 `codex/<topic>` 分支。若正在使用待审分支，先核对当前差异与用户授权。提交只包含本任务范围，发布基线使用 Git 标签。
2. 把期望写成可观察结果，复现问题并用最贴近正常入口的测试验证。涉及 UI 行为时，以隔离预览在真实浏览器检查对应用户路径。模拟数据和真实模型分别标注。
3. 跨会话未完事项在 [当前状态](STATUS.md) 更新，写清分支或提交、最近已跑的命令、尚未验证的边界和可继续的下一步。已完成工作的差异与原因随 Git 提交保留。

工程实践参考 OpenAI 的仓内导航与机械检查、Anthropic 的跨会话接续与真实浏览器验证、Pi 上游按改动类型提供专用入口。当前仓采用短入口、可点击的仓内基线和现有测试体系。[OpenAI](https://openai.com/index/harness-engineering/) · [Anthropic](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) · [Pi AGENTS.md](https://github.com/earendil-works/pi/blob/main/AGENTS.md)
