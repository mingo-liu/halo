# Halo

Halo 是一个基于 Pi Durable 的个人 Agent。第一版交付响应式网页和一套可自托管的服务。用户可以把调研或整理工作交给 Halo，关掉页面后让任务继续执行，回来查看进度、来源和结果，也可以让它按计划重复执行。

产品参考 xAI Grok Bot 的任务委托与定时执行，以及 Meta Muse 的后台工作、操作确认与可追溯体验。首版按「单人、单实例、一个个人 Agent」设计，主场景是公开资料调研和个人简报。 [Grok Bot](https://x.ai/bot) · [Meta Muse](https://muse.ai/)

## 第一版的用户体验

> 每周一上午九点帮我追踪这三个开源项目的更新，优先参考官方发布页，给我一份中文摘要和来源链接。

用户先在对话中试跑一次。Halo 搜索公开资料、阅读来源、生成可下载的 Markdown 简报。关掉标签页后，服务继续执行。用户回来可以看见工具步骤、失败原因或完成结果。确认输出符合预期后，用户在网页上把同一任务保存为每周计划。每次执行生成一条独立任务，完成后进入站内收件箱。若 Halo 请求覆盖已有笔记，用户会先看到目标和修改内容，再决定是否执行。

| 页面 | 首版操作 |
| --- | --- |
| 对话 `/` | 新建会话、查看历史、发送任务、接着追问、查看流式回复和工具进度 |
| 任务 `/runs` | 查看运行中、待确认和已结束的任务，打开时间线，停止执行或在失败后重试，下载报告或存为笔记 |
| 收件箱 `/inbox` | 查看待确认事项、定时任务结果和失败提醒，确认或拒绝具体操作 |
| 定时任务 `/schedules` | 从任务保存提示词，设置时区和每日或每周执行时间，查看下次触发、手动试跑、暂停或删除 |
| 设置 `/settings` | 编辑或删除可跨会话使用的语言、输出格式和关注主题等偏好，查看个人笔记，退出登录 |

首版工具包括公开网页搜索、读取搜索结果、生成 Markdown 产物，以及更新 Halo 内的个人笔记。桌面与移动浏览器共用一个站点。原生客户端、外部消息渠道、邮箱和日历写入、通用浏览器操控、Shell、第三方插件、自主触发规则和多用户共享留待后续版本。

## 架构

```mermaid
flowchart LR
    Browser[浏览器] -->|HTTP / JSON| API[Halo API]
    API -->|SSE| Browser
    subgraph Server[单个 Node.js 服务]
        API --> App[任务、审批、调度和产物]
        App --> Runtime[Pi Durable 适配层]
        Runtime --> Pi[Pi Durable Harness]
        Pi --> Tools[受限工具]
        Tools --> App
    end
    App --> AppDB[(app.sqlite)]
    Pi --> PiDB[(pi.sqlite)]
    Pi --> Model[模型供应商]
    Tools --> Search[公开搜索 API]
```

| 层 | 首版选型与职责 |
| --- | --- |
| Web | React + Vite + TypeScript。服务端提供静态资源、同源 JSON API 和 SSE。 |
| 服务端 | Node.js 24 LTS + Fastify，单个常驻进程。负责认证、业务数据、定时触发和向网页推送状态。 |
| Agent | `@earendil-works/pi-durable`、`@earendil-works/pi-ai` 和所需的 `@earendil-works/chord` 依赖以 `1.6.0` 为验证起点。通过 lockfile 固定版本。选择一家模型供应商，模型 ID 由服务端配置。 |
| 存储 | `pi.sqlite` 由一个可写的 `Harness` 持有，保存原始会话、工具调用和运行检查点。`app.sqlite` 保存登录会话、业务任务、投递状态、审批、调度、偏好与 Markdown 产物。两个文件都挂载在持久卷。 |
| 公开资料 | 用一个搜索供应商做检索和提取，首选 Tavily。工具只向固定供应商端点发请求。 [Search API](https://docs.tavily.com/documentation/api-reference/endpoint/search) · [Extract API](https://docs.tavily.com/documentation/api-reference/endpoint/extract) |

Pi 官方将 Durable 标为实验性。它提供 `Harness.open()`、Node SQLite 后端、`resume()`、带 `requestId` 的幂等提交、`conversation.watch()`、`abort()` 和工具审批所需的信号等待。Halo 的 API 使用自己的业务类型。上游 `apps/p2` 是实验性原型，可参考它的界面订阅方式。 [Pi v1.6.0 文档](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md) · [包清单](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/package.json) · [上游 p2](https://github.com/earendil-works/pi/blob/v1.6.0/apps/p2/README.md) · [Node.js 版本](https://nodejs.org/en/about/previous-releases)

### 会话与任务

首版有两种可行结构。所有输入共享一个 Pi 会话时，历史天然连在一起，定时任务也会占据聊天的执行通道，停止操作和上下文边界随之变复杂。Halo 采用一个 Harness 管理多个会话。网页中的每个聊天对应一个 Pi 会话，每条已接收的用户请求对应一个 Halo 任务。定时任务每次触发时创建独立会话。个人偏好来自单独的资料库，按任务注入。

同一会话同时只接收一个活跃任务，忙时网页保留未发送的输入并提示先等待或停止。服务端另外限制活跃任务总数。一个任务对应一个 Pi 提交，停止请求作用于该会话当前的工作。失败后由用户显式重试，新的任务保留原任务的引用。

```text
apps/web                   网页、状态展示、SSE 客户端
apps/server/http           登录、HTTP 路由、SSE 生命周期
apps/server/runs           任务投递、取消、恢复和状态映射
apps/server/runtime        Pi Harness、会话、观察与恢复
apps/server/tools          搜索、读取、Markdown、笔记审批
apps/server/schedules      确定下次执行时间、到期投递
apps/server/store          SQLite 迁移、业务事务与查询
packages/contracts         HTTP DTO、事件和状态类型
```

### 状态与存储

| 数据 | 所有者和约束 |
| --- | --- |
| `threads`、`runs` | Halo 保存会话映射、触发来源、用户提交键和取消意图。`run_id` 作为 Pi `requestId`。每个会话最多一条活跃任务。Pi 内保留该会话最近一次接收的 `run_id` 和 `submission_id`，用于恢复投递和取消。 |
| `schedules` | 保存提示词、周期、IANA 时区、下次执行时刻和启用状态。定时任务以 `(schedule_id, scheduled_at_utc)` 去重。 |
| `approvals` | 按 Pi 工具任务 ID 唯一创建，保存归属、工具名、目标及其版本、参数摘要、截止时间和用户决定。 |
| `artifacts`、`notes`、`preferences` | 产物按任务归属，记录 Markdown 及来源。笔记用版本号控制覆盖。偏好有来源、更新时间和显式编辑或删除入口。 |
| `inbox_events` | 待审批、定时完成或失败按业务对象去重，可标记已读。 |

任务对用户可见的状态为 `queued` → `running` ⇄ `waiting_approval` → `succeeded` / `failed` / `cancelled`。停止请求受理后显示「正在停止」，直到运行确认结束。拒绝或过期的审批会返回工具结果，Agent 可以继续交付原有草稿。断线和进程重启是连接或恢复状态，客户端保留最近快照并在重连时重新同步。

## 关键流程

### 投递与恢复

1. API 校验账户、会话归属和幂等键，在 `app.sqlite` 写入 `queued` 任务后返回 `202` 和任务 ID。同一键与同一内容返回原任务，键重复且内容不同返回 `409`。
2. 投递器先把 Pi 会话 ID 写入映射，再使用 `Harness.commit()` 内的 `conversation.submit(tx, ...)`，以 `requestId = run_id` 提交，同时写入 Pi 会话的投递回执。如果崩溃发生在新建 Pi 会话与写入映射之间，遗留会话尚未接收任务。如果 Pi 已接收任务而业务库尚未记录 `submission_id`，恢复时读取回执并继续跟踪原提交。 [Pi 会话提交](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md#busy-conversations)
3. 服务启动后打开存储、注册同一批工具、处理已记录的取消意图，再调用 `resume()`。投递器核对未确认投递和待发审批信号，按原提交补写运行结论与收件箱事件。活跃任务因崩溃而中断时，Pi 从已保存的状态继续，进行中的模型请求可能重新尝试。停机部署时先停止接收新请求，再关闭 Harness，已受理任务留待下次启动恢复。 [Pi 恢复机制](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md#persist-and-resume)
4. 取消操作先落库，并与同一会话的投递串行处理。通过回执区分尚未投递与已投递，分别直接取消或调用 `conversation.abort()`。若任务已结束，以 Pi 提交的终态为准。工具写入前检查取消意图。已经提交的产物或笔记变更保留在时间线中。

### 网页状态同步

`GET /api/runs/:id/events` 建立 SSE 流。服务端先发送当前状态和最近的会话条目，再把 `conversation.watch()` 的变化和业务状态映射为 `message.delta`、`message.committed`、`tool.updated`、`approval.updated` 和 `run.updated` 等事件。流式片段可能延后落盘。浏览器重连时用当前快照替换临时文本，按条目 ID 合并已保存历史，缺口通过分页接口补齐。关闭订阅只释放观察资源。SSE 代理关闭缓冲并允许心跳，网页收到终态后关闭订阅。 [Pi 会话观察](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md#watching-a-conversation) · [SSE](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)

### 工具与审批

- `search_web` 和 `read_source` 访问公开资料。`read_source` 只读取本次任务搜索返回的链接。每个来源保留标题、URL 和访问时间，无法读取的页面在结果中标记。网页与工具输出作为资料传入模型。
- `create_report` 写入任务私有 Markdown。报告绑定本次检索的来源，用户可下载或手动保存为笔记。`replace_note` 更新已有笔记，网页展示变更内容、目标和当前版本，并要求用户确认。
- `replace_note` 的 `beforeTool` 在参数完成规范化后登记审批并挂起。确认接口以事务记录决定与待投递信号。工具首次执行时，在写入事务内复核决定、任务归属、取消意图、参数摘要、截止时间和目标版本。若参数或目标发生变化，原决定失效。报告和笔记写入都按工具任务 ID 在同一事务中保存结果。只有在验证重放能取回既有结果后，才标记为 `replay: "safe"`。 [Pi 工具](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md#tools) · [Pi 工具审批](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md#gates-before-a-tool-runs)
- 偏好由用户在设置中直接管理。任务初次投递时按类别取少量有效偏好，随输入一起保存。下一次任务会读取最新设置。

### 定时执行

调度器在进程启动及运行期间扫描到期记录。在一笔业务事务内创建待投递任务并更新 `next_run_at`，随后走同一个投递器。每日和每周计划按本地时间计算，落库为 UTC。夏令时跳过不存在的时刻，重复时刻取第一次。恢复时只补跑过去 24 小时内最近一次错过的触发，旧触发记为跳过。定时任务的提示词和计划变更由用户在网页确认。

### HTTP 合约

| 接口 | 用途 |
| --- | --- |
| `POST /api/login`、`POST /api/logout` | 建立与撤销登录会话 |
| `POST /api/threads`、`GET /api/threads` | 创建与列出会话 |
| `POST /api/threads/:id/runs`、`GET /api/runs`、`GET /api/runs/:id` | 提交消息、列出任务、查看任务状态 |
| `GET /api/threads/:id/messages`、`GET /api/runs/:id/events` | 分页读取已提交历史、订阅当前任务 |
| `POST /api/runs/:id/cancel`、`POST /api/runs/:id/retry` | 停止当前执行、创建关联的重试任务 |
| `GET /api/inbox`、`PATCH /api/inbox/:id`、`POST /api/approvals/:id/decision` | 查看通知、标记已读、处理指定审批 |
| `GET /api/schedules`、`POST /api/schedules`、`PATCH /api/schedules/:id`、`DELETE /api/schedules/:id`、`POST /api/schedules/:id/runs` | 管理定时计划并手动试跑 |
| `GET /api/artifacts/:id`、`GET /api/preferences`、`PUT /api/preferences` | 下载报告、读取与更新偏好 |
| `GET /api/notes`、`POST /api/notes` | 查看笔记、将报告存为笔记 |

## 部署与运行边界

- 采用单机 Docker Compose，由 HTTPS 反向代理对外提供服务。仅部署一个可写进程。默认无开放注册，部署时初始化一个账户。所有 API、SSE 和产物下载验证登录及资源归属。使用 `HttpOnly`、`Secure`、`SameSite` 会话 Cookie，对写请求校验同源和 CSRF。
- 模型与搜索密钥只存在服务端。每个任务限定工具轮数和调用次数、请求超时与用量预算。模型供应商接收本任务的必要上下文，搜索供应商只接收公开检索所需的查询与链接。Markdown 禁用原始 HTML 并清理链接，工具只注册首版白名单内的能力。
- 日志记录 `run_id`、耗时、错误类别和用量，避免写入凭据、完整提示词或页面正文。跟踪排队时间、执行成功率、模型费用和停滞任务。
- 备份两份 SQLite 文件时先暂停业务写入并关闭运行时，保留同一批次的副本，定期演练恢复。Pi 的 Node SQLite 后端默认使用 WAL 和 `synchronous=NORMAL`，上线验收区分进程崩溃、宿主机故障和备份恢复。每次升级 Pi 前用现有数据库副本验证打开、继续执行、审批与历史读取。 [Pi 存储说明](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/README.md#storage)

## 实施顺序

按一位全栈开发者、已有模型与搜索凭据估算，约四周。先验证恢复能力，再完成用户可见的闭环。

| 阶段 | 实现 | 验收 |
| --- | --- | --- |
| 第 1 周 · 运行验证 | 固定依赖。用一个真实模型和一个可控的测试工具跑通提交、观察、停止、审批挂起与 SQLite 恢复。 | 执行中强制终止进程，重启后可恢复或得到明确终态。同一个 `requestId` 返回原提交。等待审批期间重启后仍可决定。 |
| 第 2 周 · 网页任务 | 接入登录、会话、任务列表、工具时间线、SSE 与历史分页。完成搜索、读取和带来源的 Markdown 产物。 | 提交调研后关页，重新登录仍能查看结果。流式过程多次断开，已提交消息只显示一次。停止后有清晰终态。 |
| 第 3 周 · 个人化与主动交付 | 加入笔记审批、显式偏好、每日或每周调度与站内收件箱。 | 批准、拒绝、过期、重复请求与版本冲突流程可区分。跨重启或重扫时，一个触发时刻只建立一条任务。新会话能使用已保存偏好。 |
| 第 4 周 · 私有发布 | 打包部署，补齐预算和告警、日志脱敏、备份恢复及端到端回归。 | 从空数据卷部署后能完成示例任务。断线、进程重启、磁盘异常、模型超时、无权限读取与重复审批均有可判断的结果。可从同批备份恢复会话和产物。 |

首个可发布版本用一条端到端流程验收。用户试跑一份带来源的简报，将其设为每周运行，离开页面后按时收到站内结果，能打开执行记录并下载报告。测试同时覆盖两处容易导致重复执行的窗口，一处在 Pi 接收请求后尚未写回投递结果时，另一处在笔记写入后尚未提交工具结果时。
