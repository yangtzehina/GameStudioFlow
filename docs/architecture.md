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
- `application/agent-runs`：Runtime 中立的结果/执行/托管契约，以及共享
  Context、CAS、workspace 和 Host Git 规则；
- `integrations/kandev`：Kandev 专属启动、权威回读、候选封存、恢复和 readiness；
- `integrations/local-agent`：严格本地 Runtime 实验接入；
- Context Kernel、SQLite/CAS 和 HTTP 组合根。

它负责冻结输入、校验绑定关系、执行 Promotion Gate，并把权威状态投影回
Mattermost 与 Kandev。Mattermost 是 Bridge 内部 feature，不是一个尚未存在的
独立 package；Kandev 的协议 transport 则独立留在
`@gamestudioflow/kandev-adapter`。

### Kandev：Agent 执行控制面

负责 Agent profile、session、流式事件、worktree、cancel/resume 以及本地、Docker 或 SSH executor。GameStudioFlow 只依赖声明的能力；某个 Agent 不支持 resume 或结构化事件时必须显式降级，不能伪造等价能力。启动时 Bridge 不把会被 Kandev 异步改写的 `agent_profile_snapshot.model` 当成执行证明；它等待 ACP 的 provider baseline、live runtime、model selector 与 mode selector 连续两次一致，再把规范化 runtime attestation 绑定到唯一 turn。pin 后每次 reconcile、封存和 freshness 检查都会重算该证明。

### 应用层 Agent Run 契约

Bridge 不要求所有后端伪装成同一种安全能力。应用层通过三个中立类型组合公共流程：

- `AgentRunOutcome` 表示经验证的 `agent_response` 或 `candidate`；
- `AgentRunExecutionPort` 统一 `launch` 与 `waitForOutcome`；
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
  features/mattermost/
    bot.ts                    WebSocket ingress 与 Thread reply
    run-service.ts            只依赖 ManagedAgentRunBackendPort
    config.ts                 Mattermost 环境配置
    ...                       client、parser、store
  integrations/kandev/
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
| Mattermost → Bridge | leading mention、命令、身份/Channel allowlist、幂等与 Thread outbox 已实现 | 尚无多用户操作级 RBAC 和多实例 transport lease |
| Bridge → Kandev/ACP | 固定 Kandev commit、structured Codex profile、provider 上报的 model/mode runtime attestation、唯一 turn 与权威回读已验证 | Task 内建 MCP 仍只能事后拒绝；ACP bridge 包缺少精确版本/制品 attestation |
| Candidate 封存 | 单次 stop、连续 worktree 指纹、host Git patch 与 freshness Gate 已实现 | Kandev 尚无不可逆 teardown receipt 或可校验的 ACP `session/close` 结果 |
| Approval/Promotion | Mattermost Actor 可记录；缺少可信 CI 时稳定返回 `HOLD` | 可信 CI ingress、角色分离与 Git 托管写入适配器尚未实现 |
| 应用层 Runtime | 中立 outcome/execution/managed-backend 契约统一 Kandev、Local 与 Mattermost 调用形状 | 后端保证等级仍必须分别验证，不能仅凭统一接口推导 |
| Strict Local Runtime | `AuditedAgentRuntimePort` 和确定性本地 reference runtime 已验证 | 不接 Mattermost、真实 provider、OAuth 或默认真实执行流量 |

## 目标核心流程

```text
1. Mattermost 创建 Topic
2. Bridge 创建 Proposal 并发布 ContextRevision
3. 公共应用层创建 Run，冻结 context_digest 与 evidence_policy
4. 选定 backend 准备并启动执行；Kandev 建立 Agent session/worktree
5. Kandev backend 等待 provider baseline 与 live model/mode 连续两次一致，绑定 runtime attestation
6. backend 回读权威 turn/message、活动状态和 Git 状态
7. `AgentRunOutcome` 分流：
   - final Agent text + clean worktree → `agent_response`，回 Thread，无 Candidate
   - verified non-empty Diff → `candidate`，进入后端专属封存
8. Kandev 候选只发送一次 `session.stop(force:true)`，只读轮询到
   `CANCELLED`、Agent 不运行、唯一 pinned turn 且连续两次 Git 指纹一致
9. Bridge 将补丁、manifest 与 seal receipt 写入 CAS/Output；Git/CI 可提交绑定 Evidence
10. Mattermost 用户审批代码候选；Promotion 前调用 backend freshness 重验
11. 原子 Promotion：PROMOTED / HOLD / REJECTED（只适用于 Candidate）
```

当前 Private Preview 以 Mattermost 源 post/thread 创建并绑定 Run/Context；独立
Topic ↔ Proposal 策划版本流尚未实现。上图描述目标闭环，而不是宣称所有入口都已交付。

当策划在第 4～7 步期间产生新 revision，旧 Run 可以继续执行和保留结果，但不得自动 Promotion。

## Mattermost × Kandev 集成决策

M2 保留 Mattermost 与 Kandev 的职责分离。Mattermost（包括可选的 Mattermost
Agents）是协作入口；它不替代 Kandev 的 Agent runtime，也不直接访问
repository/worktree。所有命令和自由文本 Agent Turn 请求都先经过 Workflow Bridge
的身份、去重、权限与仓库 alias 路由，再由 Context Kernel 与 Kandev Adapter
分别处理流程事实和执行。

当前固定三项决策：

- **直接 mention 入口**：确定性命令保持不变；`@gamestudioflow-agent` 后的非空
  自由文本经过校验和 alias 路由后立即启动受限的 Kandev/Codex Agent Turn，不创建
  新 Draft、不等待按钮确认；Bridge 不替 Codex 预判问答或编码；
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
- Kandev 报告执行状态，但无权决定 Promotion。
- Agent 生成候选内容，但不能声明自己的 Evidence 可信。
- CI 可提供测试 Evidence，但必须绑定 commit、Run 和 Context。
- 只有 Context Kernel 可以推进权威流程状态。
