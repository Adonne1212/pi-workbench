# Pi 书房 Editorial V2

这是「案头、对话、简报、成果」四个视图共用的网页设计。布局、配色与交互分别见 [页面结构](../web/index.html)、[样式](../web/app.css) 和 [交互](../web/app.js)。

## 界面组成

| 工作表面 | 用户要完成的事 | 核心行为 |
| --- | --- | --- |
| 案头 | 回到工作后看进展、决定先做什么 | 从 `/api/state` 汇总待处理、进行中和完成。等待停止确认显著展示。浏览案头本身不发布任务 |
| 对话 | 讨论要求、修订前文、继续已有工作 | 在原消息处编辑，从共同前文重新回答。版本箭头切换整段后续对话。主输入框独立保存 |
| 简报 | 确认目标、交付、验收和范围 | 目录跳转到段落，章节的「修改」聚焦对应字段。未决事项阻止发布 |
| 成果 | 查看产物、证据并决定是否结项 | 清楚区分交付文件、执行器自报验收和人工审核，用户明确选择通过并确认后结项，备注选填 |

## 视觉与交互约定

- 暖纸色是工作表面，深墨色承担正文，酒红突出主操作，实际值看 [`app.css`](../web/app.css) 中的 `--paper`、`--ink` 和 `--accent`。衬线标题、无衬线正文与按钮采用本机字体。保留中文长文阅读的行距和明晰层级。
- 按页面任务选用布局。案头像有目录的书桌，简报按章节阅读，成果优先露出交付与审核。用行、列和细线建立层级，复用当前组件。
- 桌面支持专注阅读与目录跳转。390 px 下检查抽屉的焦点进入、Escape 返回、选择后关闭，以及主内容和操作的可达性。
- UI 改动用隔离预览在真实浏览器比较桌面与 390 px：按改动检查对话草稿恢复、案头状态、简报定位与发布、成果和人工审核。涉及交互的更改同时运行 [前端回归](PROJECT.md#开发流程)。

## 可追溯参考

- 消息旁的编辑、取消、键盘重发参考 [LibreChat 的消息操作](https://www.librechat.ai/docs/features/message_actions)。当前路径和版本箭头的语义参考 [assistant-ui 的消息分支](https://www.assistant-ui.com/docs/guides/branching)。工作台通过 [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md) 的 `fork` 和 `switch_session` 选择模型上下文。

- 仓内截取的视觉样例使用模拟任务。[桌面案头](design/overview-desktop.png) · [390 px 简报](design/brief-mobile.png)
