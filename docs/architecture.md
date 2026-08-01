# 架构说明

## 目标

GameStudioFlow 解决的是“上下文贯穿”，不是聊天、代码托管或 Agent 执行本身。它在已有系统之间维护一条可验证链：

```text
Proposal
  └─ ContextRevision (immutable)
       └─ Run (frozen input)
            └─ Output
                 ├─ Evidence
                 ├─ Approval
                 └─ PromotionDecision
```

## 组件

以下描述目标端到端组件边界。当前交付级别是 **Kandev + ACP Private Preview**：
仅面向可信单用户和 loopback/private-network 验证，不代表多用户生产就绪。M0 协议与
Context Kernel 已完成，M1 的 Kandev
Adapter、execution projection 和 fail-closed 候选收集已实现；2026-07-31 的
Apple Silicon Mac 原生验证已在 Codex Seatbelt 内完成真实代码修改，并生成
byte-verified 非空 Candidate。当前结论是“私有单 Agent 功能可用”，生产级不可逆
封存、多操作者隔离和 ACP/Codex 制品版本 attestation 仍待补齐。另有一个不接真实模型的
`local-agent-sim` 决策实验，用于验证 Runtime 中立契约和严格 Candidate 封存；它
不是默认执行后端。实际进度以
[开发路线](roadmap.md)、[M1 Mac 原生验证](evidence/m1-macos-native-validation.md)
、[自研 Runtime 实验](evidence/agent-runtime-spike.md)和
[历史 Linux VM 探针](evidence/m1-runtime-probe.md)为准。

### Mattermost：协作面

负责 Topic、Thread、人员、消息、按钮、通知和审批交互。Mattermost 中的消息是用户界面和审计线索，但不是流程状态的唯一真相。

### workflow-bridge：流程控制面

这是 GameStudioFlow 的主要可部署程序，按职责组合：

- `features/mattermost`：身份、命令、自然语言入口、Thread outbox 和持久化；
- `application/conversations`：Agent 隔离的频道索引、consumer cursor、Attention policy
  和不可变 Conversation Snapshot；
- `application/agent-runs`：Runtime 中立的结果/执行/托管契约，以及共享
  Context、CAS、workspace 和 Host Git 规则；
- `integrations/kandev`：Kandev 专属启动、权威回读、候选封存、恢复和 readiness；
- `integrations/local-agent`：严格本地 Runtime 实验接入；
- Context Kernel、SQLite/CAS 和 HTTP 组合根。

它负责冻结输入、校验绑定关系、执行 Promotion Gate，并把权威状态投影回
Mattermost 与 Kandev。Mattermost 是 Bridge 内部 feature，不是一个尚未存在的
独立 package；Kandev 的协议 transport 则独立留在
`@gamestudioflow/kandev-adapter`。

### Conversation Control Plane：频道可见性与冻结上下文

Channel-aware Agent 不把“看到频道”简化成“每条消息都调用模型”。Bridge 将四个阶段
分开处理：

```text
Visibility        Delivery             Wake                 Context
频道成员 + allowlist → revision index → mention / 24h lease → immutable CAS snapshot
```

- **Visibility** 由编码 Bot 经 Mattermost membership API 证明的频道成员身份与显式频道
  allowlist 的交集决定；
- **Delivery** 把新增、正文编辑和删除保存为追加式元数据修订；metadata index 只保存
  ID、时间、游标和正文摘要。正文 revision 使用 `create_at`/`edit_at`/`delete_at`，
  `update_at` 的 reply-count bookkeeping 不单独发布 material Context 变化。WS 分开检查
  received 与串行 durable-applied `seq`；缺口、断线、解析或 handler 失败都会形成 sticky
  degraded 状态。不可分页的 REST `since` 1000 条上限会隔离返回项、禁止唤醒和 cursor
  推进，并使 readiness 为 503；
- **Wake** 当前只由授权用户的任意位置 mention 或 24 小时 Thread 参与租约决定，普通
  频道消息不创建 Run；显式 `stop` 释放租约。每个 wake 以精确事件序号登记 durable
  offer，终态后把连续有效 offers 按序合并为下一个 Snapshot 的 mandatory `requests`；
  provider cutoff 取覆盖全部请求的最大 `(create_at, post_id)`，Prompt 保持 offer 顺序，
  接收回帖成功后精确 commit-through 最后一个 offer。不能让较新的失败消息跳过更早的
  有效 wake。当前没有 generic timer wake 或 Thread close handler；租约必须以
  `(agent, provider, channel, thread)` 为键，不能扩大成频道级；
- **Context** 在唤醒后才通过该 Bot 身份拉取有限正文，冻结为内容寻址
  `ConversationSnapshotV1`，其 digest、cutoff、policy version、capture identity 和
  membership/allowlist 判定与 Run 一起绑定。

消息消费有两个不可混同的恢复水位：Run binding 的
`conversation_consumed_through_sequence` 表示 offer 已绑定并由模型消费，Thread drain
用同 Thread binding 的最大值过滤，防止回帖确认未知时重复执行；Conversation committed
cursor 只在 Mattermost 远端 Post ID 确认后推进，表示 transport acknowledgement，不表示
模型完成。前者不能充当后者。

频道日志、不可变 Snapshot、Runtime Session 和派生摘要是四个不同状态平面。
Mattermost Token 只由 Bridge transport 持有；Kandev、Prompt、Snapshot、Context 和日志
都不能获得 Token 或动态频道读取能力。但正文并非全局只存在于 CAS：新 Channel-aware
Run 的 workflow SQLite 行不保存触发 `title`/`instruction`，升级前 legacy 行仍保留；
Agent response/outbox message 仍可能持久化，冻结 transcript 也会嵌入 Kandev
Task/Session Prompt。完整设计见
[Conversation Agent 架构](conversation-agent-architecture.md)。

### Kandev：Agent 执行控制面

负责 Agent profile、session、流式事件、worktree、cancel/resume 以及本地、Docker 或 SSH executor。GameStudioFlow 只依赖声明的能力；某个 Agent 不支持 resume 或结构化事件时必须显式降级，不能伪造等价能力。启动时 Bridge 不把会被 Kandev 异步改写的 `agent_profile_snapshot.model` 当成执行证明；它等待 ACP 的 provider baseline、live runtime、model selector 与 mode selector 连续两次一致，再把规范化 runtime attestation 绑定到唯一 turn。pin 后每次 reconcile、封存和 freshness 检查都会重算该证明。

Bridge 的 `KandevConnectivitySupervisor` 订阅 WebSocket 生命周期事件。断线后以
singleflight、指数退避和 jitter 主动重连；新的 Mattermost Run 会立即加速一次连接，
但在连接成功前保持持久 `queued`。连接门位于任何 Kandev launch 副作用之前，因而只
重试连接，不重试结果不明的 Task/Session 创建。进程退出仍由宿主机 KeepAlive 负责，
低频 watchdog 只处理“进程存在但失去响应”，聊天输入不获得宿主机重启权限。

### 应用层 Agent Run 契约

Bridge 不要求所有后端伪装成同一种安全能力。应用层通过三个中立类型组合公共流程：

- `AgentRunOutcome` 表示经验证的 `agent_response` 或 `candidate`；
- `AgentRunExecutionPort` 统一 `launch` 与 `waitForOutcome`；
- `ManagedAgentRuntimeAvailabilityPort` 在 launch 前提供可取消、deadline-bounded 的
  可用性门；
- `ManagedAgentRunBackendPort` 增加 `prepare`、`cancel` 和
  `verifyPromotionFreshness`，供 Mattermost 托管执行使用。

Kandev 与 Local coordinator 都实现中立执行契约，Mattermost Run Service 只依赖
托管后端。后端专属的安全状态机仍留在对应 integration 中；公共契约统一生命周期和
结果形状，不把无法证明的能力改成可选布尔值，也不把“尽力停止”描述为“不可逆关闭”。

### Audited Agent Runtime Port：严格实验执行边界

`@gamestudioflow/agent-runtime` 定义 Runtime 中立的 prepare/bind/start/read/stop
契约、权威 journal、mutation ledger、运行时 attestation 和不可逆停止证明。
实验实现 `@gamestudioflow/local-agent-runtime` 使用 SQLite、单 Session actor、
Worker Thread、确定性 provider 与受限 tracked-file broker，证明该边界能够独立
生成严格 Candidate。它当前不接 Mattermost、真实 provider、OAuth 或生产 sandbox，
只可从显式实验 CLI 启动；Kandev/Codex 仍是默认链路。

`AuditedAgentRuntimePort` 是比应用层执行契约更强的保证等级，保持原约束不变。
Kandev 当前由其 control plane 创建 worktree，没有完整权威 mutation ledger，
`session.stop(force:true)` 也只能形成可复核的静止栅栏，不能提供不可恢复的关闭回执；
因此 Kandev 不实现或模拟这个严格接口。Local reference runtime 只有在能够真实提供
journal、ledger、attestation 和不可逆 stop receipt 时才使用它。

### Bridge 源码边界

```text
apps/workflow-bridge/src/
  application/agent-runs/
    contracts.ts              AgentRunOutcome 与两级应用 Port
    context.ts                冻结 Context 的公共构建规则
    artifact-store.ts         内容寻址 Candidate 制品
    workspace-boundary.ts     规范路径与 source/worktree 边界
    git-worktree.ts           Host Git 公共检查
  application/conversations/
    contracts.ts              Source/Index/Attention/Text Runtime 中立 Port
    types.ts                  Snapshot、消息修订、cursor、lease 与 retention 类型
    validation.ts             Snapshot 排序、预算、完整性与绑定校验
    ...                       attention、assembler、SQLite index、summary 与 GC
  features/mattermost/
    bot.ts                    WebSocket ingress 与 Thread reply
    run-service.ts            只依赖 ManagedAgentRunBackendPort
    config.ts                 Mattermost 环境配置
    agent-registry.ts         credential-free Agent/Bot 描述
    summary-control.ts        严格 Summary parser、next-run 与 disabled scheduler
    ...                       client、parser、conversation source/control、store
  integrations/kandev/
    connectivity-supervisor.ts WebSocket 事件重连与 queued admission gate
    run-coordinator.ts        Kandev 专属 fail-closed 状态机
    mattermost-backend.ts     Mattermost 托管后端实现
    execution-supervisor.ts   重启恢复与未知启动 fencing
    ...                       config、readiness、prompt、outcome
  integrations/local-agent/
    run-coordinator.ts        严格实验 Runtime 接入
  cli/                        显式验证入口
  config.ts                   兼容组合配置入口
  index.ts                    依赖组合根
  server.ts                   HTTP health/readiness/action 入口
```

`@gamestudioflow/kandev-adapter` 只包含 HTTP/WebSocket client、DTO、状态归一化和
wire 校验，不引用 Kernel、Mattermost 或 Candidate 策略。Bridge 测试位于
`apps/workflow-bridge/test/`，各 package 测试位于自身的 `test/`；不再用虚构的
顶层 `tests/`、`mattermost-adapter` 或 `git-adapter` 描述当前仓库。

### Git/CI：产物和验证面

Git 保存代码、Diff、commit 与历史；CI 产生可信测试和构建结果。Agent 自报“测试通过”不能代替 CI Evidence。

## 当前交付级别

| 链路 | Private Preview 状态 | 生产边界 |
|---|---|---|
| Mattermost → Conversation | 编码 Bot membership + allowlist、正文修订索引、任意位置 mention、24 小时 Thread 租约、精确 durable wake offers、received/applied 连续性 readiness 与冻结 Snapshot | WS gap/断线/解析或 handler 失败会 sticky degrade 并抑制 live wake；不可分页 1000 条批次会被隔离且 readiness 503，但尚未形成全局 Run admission gate。REST 不能证明旧 Post 编辑/删除连续性，且尚无多用户操作级 RBAC 和多实例 transport lease |
| Bridge → Kandev/ACP | 固定 Kandev commit、事件驱动 singleflight 重连、持久 queued admission、structured Codex profile、provider 上报的 model/mode runtime attestation、唯一 turn 与权威回读已验证 | Task 内建 MCP 仍只能事后拒绝；ACP bridge 包缺少精确版本/制品 attestation；进程级恢复仍依赖宿主机 KeepAlive/watchdog |
| Candidate 封存 | 单次 stop、连续 worktree 指纹、host Git patch 与 freshness Gate 已实现 | Kandev 尚无不可逆 teardown receipt 或可校验的 ACP `session/close` 结果 |
| Approval/Promotion | Mattermost Actor 可记录；缺少可信 CI 时稳定返回 `HOLD` | 可信 CI ingress、角色分离与 Git 托管写入适配器尚未实现 |
| 应用层 Runtime | 中立 outcome/execution/managed-backend 契约统一 Kandev、Local 与 Mattermost 调用形状 | 后端保证等级仍必须分别验证，不能仅凭统一接口推导 |
| Strict Local Runtime | `AuditedAgentRuntimePort` 和确定性本地 reference runtime 已验证 | 不接 Mattermost、真实 provider、OAuth 或默认真实执行流量 |

## 目标核心流程

```text
1. Mattermost Bot 在允许频道接收消息修订；正文 revision 取 `edit_at`/`delete_at` 而非
   reply bookkeeping `update_at`，普通消息只进入 metadata-only index
2. 授权 mention 或租约内 Thread 回复触发 Attention policy；历史 backfill 永不触发；
   运行期间 wake 以 exact offers 排队
3. Bridge 将连续有效 offers 按序冻结为 mandatory `requests`，以最大
   `(create_at, post_id)` 为 cutoff，通过 Bot membership 权限拉取有限正文
4. Bridge 创建 Proposal/ContextRevision，绑定 Snapshot digest、Actor、Thread 与 cutoff
5. 公共应用层创建 Run，冻结 context_digest 与 evidence_policy
6. 选定 backend 准备执行；若 Kandev WebSocket 断线，Run 保持持久 `queued` 并触发
   singleflight 重连；连接恢复后才建立 Agent session/worktree，未知 launch 不自动重试
7. Kandev backend 等待 provider baseline 与 live model/mode 连续两次一致，绑定 runtime attestation
8. backend 回读权威 turn/message、活动状态和 Git 状态；Prompt 把历史标记为不可信材料
9. `AgentRunOutcome` 分流：
   - final Agent text + clean worktree → `agent_response`，回 Thread，无 Candidate
   - verified non-empty Diff → `candidate`，进入后端专属封存
10. Kandev 候选只发送一次 `session.stop(force:true)`，只读轮询到
   `CANCELLED`、Agent 不运行、唯一 pinned turn 且连续两次 Git 指纹一致
11. Bridge 将补丁、manifest 与 seal receipt 写入 CAS/Output；Git/CI 可提交绑定 Evidence
12. Run binding 先持久化 `conversation_consumed_through_sequence`，供 Thread drain 排除
    已绑定/模型已消费 offers；它不推进 Conversation committed cursor
13. 合并 Run 的接收或 dead-letter 回帖经远端 Post ID 确认后，才精确 commit-through
    最后一个 durable offer；终态回帖由独立 outbox item 管理
14. 同 Thread 的新修订生成新的 desired ContextRevision；旧 Candidate 可保留但 Promotion 为 HOLD
15. Mattermost 用户审批代码候选；Promotion 前权威重读 membership 与 Snapshot source，continuity/完整性失败时 fence 为 HOLD
16. 原子 Promotion：PROMOTED / HOLD / REJECTED（只适用于 Candidate）
```

当前 Private Preview 以 Mattermost Conversation Snapshot 创建并绑定 Run/Context；独立
Topic ↔ Proposal 策划版本流尚未实现。总结 Agent 已有无凭据 disabled descriptor/config、
严格 channel/thread 命令 parser、cursor/分段原语、确定性 next-run 和不持有 timer/WS/
Runtime 的 disabled scheduler；Summary Bot ingress、真实 timer、Thread-close wake、发布链和
模型调用均未接线。
上图描述目标闭环，不代表总结链路已经启用。

当运行期间产生新的 Context revision，旧 Run 可以继续执行和保留结果，但不得自动 Promotion。

## Mattermost × Kandev 集成决策

M2 保留 Mattermost 与 Kandev 的职责分离。Mattermost（包括可选的 Mattermost
Agents）是协作入口；它不替代 Kandev 的 Agent runtime，也不直接访问
repository/worktree。所有命令和自由文本 Agent Turn 请求都先经过 Workflow Bridge
的身份、去重、权限与仓库 alias 路由，再由 Context Kernel 与 Kandev Adapter
分别处理流程事实和执行。

当前固定决策：

- **Channel-aware 入口**：确定性命令保持不变；授权用户可在消息任意位置 mention
  编码 Bot，并为所在 Thread 建立 24 小时参与租约。租约内后续回复无需再次 mention；
  普通频道消息只更新索引；
- **独立 Agent 身份**：启用后，编码与总结能力必须使用不同 Bot、Token、allowlist 和
  consumer cursor。当前只认证并连接编码 Bot；Summary 只有无凭据、`enabled=false` 的
  descriptor，Runtime 状态为 `disabled_pending_hard_read_only`；
- **冻结上下文**：每次 Run 只读取已经过摘要校验的不可变 Conversation Snapshot；
  历史消息属于不可信材料，只有 Context 绑定的有序 `requests` 集合表达本次请求；
- **2A 缺少可信 CI Evidence 时一律 `HOLD`**：Agent 或聊天中的测试声明不能伪装成
  CI Evidence；
- **3A Promotion 只更新/评估 Kernel 状态并通过 outbox 回帖**：不执行 commit、
  push、创建或合并 PR。

Agent Turn 有两种有效结果：权威最终文本且 worktree 无修改时直接回帖、不生成
Candidate；存在经验证的非空 Git Diff 时才进入严格 Candidate Gate。无有效文本、结果
不完整或状态不安全时失败关闭。模型只能在 Bridge 已授权的仓库、profile、executor
和 sandbox 边界内决定回答或执行，不能决定 Approval 或 Promotion。旧版本的 Draft
表、action 配置和 `/mattermost/actions` 只为已创建卡片保留兼容，不再参与默认入口。

详细命令、legacy action 状态机、identity/allowlist、幂等、失败模式、配置和部署约束见
[Mattermost × GameStudioFlow × Kandev 集成规范](mattermost-kandev-integration.md)。
Conversation 索引、Snapshot、租约、保留和 Summary 安全门见
[Conversation Agent 架构](conversation-agent-architecture.md)。
组件、trust boundary、状态所有权和端到端数据流可在浏览器中离线查看：
[响应式架构图](mattermost-kandev-architecture.html)。
Raft 的 Agent 原生频道可见性、消息投递/唤醒、Runtime Adapter、记忆分层，以及这些
模式如何受控映射到本项目，见下列第三方设计参考（不是运行依赖或已采用组件）：
[Raft Agent 原生协作架构深度解析](evidence/raft-agent-architecture-analysis.html)。

## 最小部署

第一阶段仍使用单 Host：

```text
Reverse proxy / TLS
├─ Mattermost + PostgreSQL
├─ workflow-bridge + SQLite
└─ Kandev + isolated executors
```

Mattermost/Bridge 可以容器化，Kandev 与 Agent CLI 可由同机非特权用户原生运行。
精确 pin 的 Kandev 将 worktree 固定放在 `<KANDEV_HOME_DIR>/tasks`；因此 Bridge
不整体挂载 `AGENT_WORKSPACE_ROOT` 或 Kandev home，而是仅把 source subtree 与
`tasks` subtree 以原绝对路径稀疏只读挂载，并把可信 Git metadata 放在
Bridge 私有 control volume。Kandev `data/`、master key 和 Agent 凭据均不可见。
需要更强隔离时可增加第二台 Agent Host，但必须先实现认证 worker API、制品传输
和 ownership lease，不能用第二套独立 Kernel/CAS 伪装成上下文闭环。本仓库只
提供部署引用和适配器，不包含上游源码。

### Summary Agent 安全门

总结 Agent 已实现无凭据、固定 `enabled=false` 的 Bot descriptor/config，严格
`@summary summarize` parser（顶层为 channel scope、回复为 thread scope），独立 cursor/
分段原语，以及默认每日 18:00 `Asia/Singapore` 的确定性 next-run。disabled scheduler
不持有 timer、Mattermost client、WebSocket 或 Runtime，执行请求直接失败关闭。

这些边界尚未接入 Summary Bot Token、WebSocket、真实定时任务、Thread-close wake、
Snapshot/归并、发布 outbox 或模型。固定 Kandev quick-chat 仍会暴露可写 Task MCP，且 `read-only` 配置失败
不能保证在 Prompt 前终止。因此真实总结 Runtime 保持
`disabled_pending_hard_read_only`，不要求 Summary Token、不连接 Summary WebSocket，
也不影响编码链路 readiness。

只有 sessionless Host Utility 能在 Prompt 前权威证明 hard read-only、
`MCPServers=nil`、无工具调用、无 repository/worktree，并固定 `codex-acp` 版本与制品
摘要后，才能启用总结 Bot。摘要或可编辑 Memory 始终不能作为 CI Evidence、Approval
或 Promotion 事实。

## 暂不引入

- 独立 Context Hub 或 PostgreSQL 微服务；
- Temporal 等通用工作流引擎；
- OpenSpec 强制流程；
- 资产管理平台；
- 自定义 Mattermost 前端插件；
- 将实验性的自研 Agent session/runtime 直接替换生产 Kandev；
- 在 Adapter 中分别实现每个 CLI 的完整 runtime。

P0 `local-agent-sim` 只保留为契约参考、故障注入夹具和后续 adapter 的验收基线。
只有真实 provider、凭据、sandbox、恢复和版本兼容矩阵通过后，才重新评估默认后端。

## 信任边界

- Mattermost 提供认证用户身份，但 Approval 必须由 Bridge 验证与保存。
- Bot 的实际频道成员关系与显式 allowlist 共同决定可见范围；聊天作者身份不能授予
  执行、取消、审批或 Promotion 权限。
- `conversation_event_index` 只保存环境消息修订元数据与摘要；新 Channel-aware Run 的
  workflow SQLite 行不保存触发 `title`/`instruction`，升级前 legacy 行仍保留。
  Agent response/outbox message 和 Kandev Task/Session Prompt 仍可能保留正文副本。
- 编码 Snapshot 在 capture 时注册 `audit_90d`，并在 Run binding 进入终态时对同一对象
  续期；正常完成时因此从终态续期再保留 90 天。自动 GC 只删除 retention registry 中
  到期、位于独立 `conversation/` namespace 的精确 CAS 对象；新对象按 7/90 天 class
  正常删除。旧 root namespace fallback 仅只读兼容；没有 reference proof 时 GC 失败关闭，
  保留可能与 Candidate 共用的 root blob 及 live registry。该失败按对象 deferred，receipt
  使用固定 `delete_failed`，日志只报告脱敏计数；同批其他 namespaced 过期对象仍继续删除/
  tombstone，不发生队头阻塞。每次删除失败都在 SQLite 持久化
  `deletion_failure_count`、`last_deletion_attempt_at` 和 `next_deletion_attempt_at`；首轮
  退避 2 小时，之后指数增长并封顶 24 小时。过期查询只在重试到期时选取对象，并在默认
  `LIMIT 100` 之前排除仍处隔离期的对象，所以隔离跨重启生效且不会饿死后续可删除对象。
  GC 不清理 workflow SQLite 或 Kandev Prompt；Summary 7 天 class 尚未接入发布链。
- Runtime 将 Conversation Snapshot 当作不可信输入；Mattermost Token 和 live read
  capability 永远留在 Bridge transport。
- Promotion 前重新验证 membership、Snapshot source/digest 与 Conversation readiness；
  WS continuity gap、1000 条 quarantine 或重验失败会 fence Context 并返回 `HOLD`。
- Kandev 报告执行状态，但无权决定 Promotion。
- Agent 生成候选内容，但不能声明自己的 Evidence 可信。
- CI 可提供测试 Evidence，但必须绑定 commit、Run 和 Context。
- 只有 Context Kernel 可以推进权威流程状态。
