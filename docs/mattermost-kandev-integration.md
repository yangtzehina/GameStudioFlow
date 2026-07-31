# Mattermost × GameStudioFlow × Kandev 集成规范

## 文档状态

本文记录本次 M2 最小实现的架构与运维边界。当前交付标记为
**Kandev + ACP Private Preview**，仅支持可信单用户和 loopback/private-network
验证，不是多用户生产部署承诺。Mattermost Bot 通过 WebSocket 消费
`posted` 事件，并对显式允许的 Channel 做周期性 REST 补扫；以 Bot mention 开头的
非空自由文本经过授权与仓库路由后立即启动受限的 Kandev/Codex Agent Turn，不创建
新 Draft 或确认按钮。Bridge 不预判问答或编码，而是按 Agent 的权威最终文本与实际
Git 结果分流。旧 Draft/action 仅为行为变更前已经发出的签名卡片保留兼容。更完整的
Topic ↔ Proposal、可信 CI webhook 和细粒度角色体系仍是后续里程碑。所有实现继续服从 [架构说明](architecture.md)、
[状态所有权](state-ownership.md) 和 [M1 Kandev 契约](m1-kandev-contract.md)。

可离线打开的架构图见
[Mattermost × Kandev 响应式架构图](mattermost-kandev-architecture.html)。

## 结论与决策

Mattermost 和 Kandev 不是二选一：

- **Mattermost 是协作面**：拥有用户、团队、频道、Thread、消息和交互身份；
- **GameStudioFlow 是流程控制面**：拥有 Proposal、不可变 Context、Run、Candidate、
  Evidence、Approval、Promotion Gate、幂等和 outbox；
- **Kandev 是 Agent 执行控制面**：拥有 Agent profile、Task、Session、turn、
  executor 与 worktree；
- **Git/CI 是代码和验证事实面**：Git 保存代码事实，可信 CI 才能提供可满足策略的
  Evidence。

Mattermost Agents 可以作为可选协作扩展，但直接 mention 的统一 Turn 由 Kandev/Codex
执行。Mattermost Agents 不能替代该 runtime、直接访问仓库、再次决定问答/编码，
也不能成为流程状态或 Promotion 的权威写入者。

本设计固定以下决策：

### 直接 mention：自然语言立即启动统一 Agent Turn

- 以 `@gamestudioflow-agent` 开头的结构化命令经过身份、user/channel allowlist 和
  参数校验后，可以直接进入对应操作；
- mention 后的其他非空自由文本经过相同身份校验和 allowlisted repository 路由后，
  立即冻结 Run 并交给 Kandev/Codex；
- 新请求不生成 Draft，不显示确认/取消按钮，也不等待第二次交互；
- Bridge 不用关键字或第二个 LLM 判断“问答/编码”；Codex 在同一个受限 Agent Turn
  中决定给出文本答案或在隔离 worktree 中执行；
- 权威最终文本存在且 worktree 无修改时，Bridge 直接回到原 Thread，不生成
  Candidate；存在经验证的非空 Git Diff 时才进入现有 Candidate Gate；无有效文本、
  结果不完整或状态不安全时失败关闭；
- `@gamestudioflow-agent 你是什么模型` 应由实际 Codex Turn 回答，而不是因为没有
  Git Patch 被当成失败。模型的选择不扩大 repository、profile、executor、sandbox、
  Approval 或 Promotion 权限。

`POST /mattermost/actions`、action secret 和持久 Draft 表继续存在，仅用于结算旧版本
已经创建的签名卡片。它们不是默认入口，当前实现不会创建新 Draft。

### 2A：没有可信 CI Evidence 时 Promotion 一律 HOLD

Agent、Kandev 或用户消息中的“测试通过”只能作为非可信说明。缺少满足当前冻结策略、
并与当前 Output/commit 绑定的可信 CI Evidence 时，Promotion 返回 `HOLD`，不得伪造、
降级或人工补写成 CI Evidence。

### 3A：Promotion 不操作 Git 托管

Promotion 只在 Context Kernel 中重新评估并原子更新流程状态，然后通过 outbox 回帖。
它不执行 `git commit`、`git push`，不创建或合并 Pull Request，也不修改远程分支。
需要这些动作时，由独立、可审计的 Git/CI Adapter 或人工流程完成。

## 本次实现拓扑

```text
Mattermost collaboration plane
  user / channel / thread
  ├─ deterministic @bot command ───────────────────────┐
  └─ nonempty natural language → unified Agent Turn ───┤
                                                       ▼
                              workflow-bridge control plane
                              ├─ authenticate identity
                              ├─ authorize + allowlist
                              ├─ inbox dedupe + idempotency
                              ├─ command / repository routing
                              ├─ legacy Draft action compatibility
                              ├─ Context Kernel
                              ├─ Mattermost outbox
                              └─ Kandev Adapter
                                        │
                                        ▼
                              Kandev execution plane
                              Task → Session → pinned turn
                                        │
                                        ▼
                              Codex sandbox + isolated worktree
                          ┌───────────────┴────────────────┐
                          ▼                                ▼
             final text + clean worktree       verified non-empty Git diff
                          │                                │
                          ▼                                ▼
              Mattermost thread reply          Candidate patch + manifest
                   no Candidate                            │
                                                          ▼
                                  Output + trusted CI Evidence + Approval
                                                          │
                                                          ▼
                                               Promotion Gate evaluation
                       missing trusted CI ─┴─ current and complete
                               HOLD [2A]       PROMOTED
                                                 │
                                  Kernel state + outbox only [3A]
```

### Trust boundary

1. Mattermost 请求跨入 Bridge 时是不可信输入。即使请求来自已登录用户，也必须验证
   Bot 服务身份、稳定 user/Channel allowlist、命令形状和资源 alias；用户名、
   显示名、消息
   文本及 LLM 生成参数都不能作为权限凭据。
2. Bridge 跨入 Kandev 时使用独立、最小权限 PAT。Mattermost、Mattermost Agents 和
   浏览器永远不持有该 PAT。
3. Kandev/Agent 的完成状态和测试文本是不可信观察。Bridge 必须回读权威
   Task/Session/turn、共享 worktree 和 Git patch，Context Kernel 才能记录 Output。
4. 当前 M2 没有 CI ingress；未来 CI webhook 跨入 Bridge 时必须验证签名、来源、
   repository/commit 和重放键，未认证的结果不能满足 Evidence policy。
5. Mattermost 回帖是投影。回帖失败、消息被编辑或删除，都不能回滚或推进 Kernel。
6. Legacy `POST /mattermost/actions` 依赖私有 Compose 网络、Mattermost 的精确内部
   连接 allowlist 和宿主机 loopback 端口绑定；它只服务旧卡片，没有独立的服务间
   传输身份，不能直接暴露到局域网或公网。

## 状态所有权

| 数据 | 权威写入者 | Mattermost 中的表现 |
|---|---|---|
| 用户、团队、频道、Thread | Mattermost | 原始协作对象 |
| Proposal、Context revision/digest | Context Kernel | 当前由 Run/Thread 回帖投影；独立 Topic 映射尚未实现 |
| Legacy Command Draft 与确认 receipt | workflow-bridge | 只投影行为变更前已经创建的签名卡片；新请求不再创建 |
| Run、execution projection | Context Kernel | 运行状态卡片 |
| Task、Session、turn、profile、executor、worktree | Kandev | 只显示稳定 ID 和摘要 |
| Candidate patch/manifest | GameStudioFlow CAS | Diff 摘要与内容寻址链接 |
| CI Evidence | CI；Bridge 验证并投影 | 检查状态 |
| Approval | Context Kernel；Mattermost 提供已认证 Actor | 审批 receipt |
| Promotion decision | Context Kernel | `HOLD`/`PROMOTED` 回帖 |
| branch、commit、PR | Git/代码托管平台 | 链接或只读状态；Promotion 不写入 |

## 命令接口

本次实现不是 Slash Command，而是只解析以 Bot mention 开头的消息。默认 Bot 用户名
为 `gamestudioflow-agent`，可以通过配置更改；下列命令中的用户名必须与 Bot token
对应的真实 Mattermost 用户一致。

```text
@gamestudioflow-agent help
@gamestudioflow-agent run <repo_alias> <instruction>
@gamestudioflow-agent status <run_id>
@gamestudioflow-agent cancel <run_id>
@gamestudioflow-agent candidate <run_id>
@gamestudioflow-agent approve <run_id>
@gamestudioflow-agent promote <run_id>
```

规则：

- 只有 leading mention 后紧跟精确命令词才是可执行命令；普通频道消息被忽略；
- `run` 需要一个安全 repository alias 和非空 instruction。alias 是 opaque name，
  不是路径；它必须匹配 `MATTERMOST_REPOSITORIES_JSON`；
- `status/cancel/candidate/approve/promote` 恰好接受一个安全 `run_id`，额外参数直接
  拒绝；知道 ID 也不能跨出创建该 Run 的 Channel；
- 明确的 `run` 命令直接排队；后台启动 Kandev，并立即
  回帖 `run_id`；
- `approve` 从 Mattermost API 回读当前 `user_id` 对应用户，以
  `provider=mattermost`、稳定 user ID 和展示名记录 Actor；Kernel 仍验证 Approval
  与当前 Output/Evidence/Context 的绑定；
- `promote` 先验证 Candidate freshness，再调用 Kernel 原子 Gate；它不调用 Git 或
  代码托管 API；
- 任何 instruction 都只是 Agent prompt 数据，不能成为 shell、绝对路径、环境变量、
  Kandev profile 或 executor override。

`/gsf proposal ...`、`/gsf context ...`、Topic ↔ Proposal 管理和独立 Slash Command
端点均未在本次最小实现中提供，不能按本文示例推断其存在。

### 自然语言入口

以 Bot mention 开头、且 mention 后第一个词不是已知命令的非空文本会进入直接
Agent Turn 路径。已知命令但缺参数或多参数时返回结构化校验错误，不会改走自由
文本。例如：

```text
@gamestudioflow-agent 修复完美格挡判定并跑测试
```

解析器只允许选择配置中的 repository alias 和展示标题；原 instruction 按原字节
保留。未配置 NLU 时，只有恰好一个 repository alias 才能自动路由；多个 alias
必须使用明确 `run <repo_alias> ...` 命令或配置 OpenAI-compatible NLU。路由完成后，
Bridge 立即冻结并排队 Agent Turn，回复类似：

```text
已排队 Run run_01J...
Repository: repo_game
使用 @gamestudioflow-agent status run_01J... 查询。
```

此处没有确认阶段。非空 mention 本身就是发起受限 Agent Turn 的明确操作；原文本会
直接成为 Codex instruction。Bridge 不根据措辞预判问答或编码，也不把可选 NLU
router 的输出当作 Agent 答案。Turn 收敛后只接受两类有效结果：

- **文本结果**：存在可归属目标 turn 的权威最终 Agent 文本，且 worktree 指纹证明
  没有修改；Bridge 通过 outbox 回到原 Thread，不创建 Candidate；
- **代码结果**：存在经验证的非空 Git Diff；继续执行 M1 的 single-turn、消息完整性、
  worktree、Diff 与 seal Gate，成功后产生 Candidate。

无有效最终文本、文本页不完整、同时无法安全解释的结果、未决权限/澄清或状态未收敛
时失败关闭。显式 `run <repo_alias> <instruction>` 仍表示严格的代码 Candidate 请求，
不会因为 Agent 返回一段文本就降级为问答成功。

## Legacy Draft/action 兼容状态机

当前入口不会进入本节状态机。它只保证行为变更前已发出的签名卡片不会突然失效：

```text
PRE-EXISTING PENDING DRAFT ── requester presses signed action ──> CONFIRMED → RUN
      │
      └──────── requester cancels ────────────────> REJECTED
```

Legacy 持久 Draft 绑定：

- `draft_id`、源 `post_id`、请求者 `user_id`、`channel_id` 和 `root_post_id`；
- allowlisted repository alias、原 instruction 和安全展示标题；
- `pending/confirmed/rejected` 状态、创建时间、决定时间和可选 `run_id`；
- `HMAC-SHA-256(action_secret, draft_id + "\0" + user_id + "\0" + channel_id + "\0" + action)`
  交互签名。

旧卡片确认仍必须满足：

1. 点击者与 Draft 原请求者是同一个稳定 Mattermost `user_id`；
2. 点击发生在 Draft 的原 Channel，用户和 Channel 仍在 allowlist；
3. HMAC signature 格式正确并通过 timing-safe 比较，且签名绑定本次选择的
   `confirm/reject` action，不能互换；
4. Draft 仍为 `pending`；SQLite `BEGIN IMMEDIATE` 只允许一次状态转换；
5. 确认后的 Run 以 `draft_id` 作为稳定启动幂等身份，并回绑同一 Draft。

任何一项失败都返回 `403/409`，不启动 Kandev。旧 Draft 没有 TTL，也没有把预期
Context digest 放入交互签名；因此应尽快结算或废弃遗留卡片，并在全部结算后规划
移除该兼容面。Legacy 卡片与当前直接 mention 都保留稳定 Run/Context/Session 绑定；
代码结果仍由 Kernel 在 Output/Approval/Promotion 阶段独立执行现有 freshness Gate，
文本结果只通过绑定原 Thread 的 outbox 投影，不伪装成 Output/Candidate。

## Identity、权限与 allowlist

### 入站身份

- Bot PAT 同时认证 Mattermost REST API 和 WebSocket。Bridge 启动时读取
  当前用户，若 token 的真实 username 与 `MATTERMOST_BOT_USERNAME` 不匹配则拒绝
  启动；
- `posted` 事件中的稳定 `user_id`、`channel_id` 和 `post_id` 是本次实现的
  identity 输入。Bridge 忽略 Bot 自己的消息和未以 Bot mention 开头的消息；
- `MATTERMOST_ALLOWED_USER_IDS` 是必填 allowlist；
  `MATTERMOST_ALLOWED_CHANNEL_IDS` 为空时允许这些用户在任意 Channel 使用，非空时
  只允许列出的 Channel；
- `approve` 会用消息的 `user_id` 回读 Mattermost API，并以
  `provider=mattermost` 和稳定 user ID 记录 Approval Actor；用户名只用于展示；
- Legacy 交互回调 `POST /mattermost/actions` 再检查 user/channel allowlist、Draft
  原作者与原 Channel、以及 HMAC context。当前最小实现没有独立的 Mattermost
  请求签名，因此该端点不得直接暴露公网；跨主机时必须在 TLS 之上增加可验证
  的服务身份。当前入口不为新消息生成 action；
- LLM 输出的 `user_id`、角色、频道、仓库或审批结论都只是普通字符串。

### 当前最小权限矩阵

| 操作 | 当前授权 | 额外约束 |
|---|---|---|
| 显式 `run` | allowlisted user + Channel | repository alias allowlist；固定 Kandev 配置；严格要求代码 Candidate |
| 非空自由文本 mention | allowlisted user + Channel | repository alias allowlist；固定 Kandev 配置；立即启动统一 Agent Turn，由权威结果分为文本回复或 Candidate |
| `status/cancel/candidate` | allowlisted user + Channel | Run 必须绑定当前 Channel；文本结果查询 `candidate` 时明确返回无 Candidate |
| `approve` | allowlisted user + Channel | 回读真实 Mattermost user；Kernel 检查当前 Candidate；文本结果不可审批 |
| `promote` | allowlisted user + Channel | Run 必须绑定当前 Channel；Kernel 独立执行 Gate；文本结果不可 Promotion |
| Legacy Draft confirm/reject | 旧 Draft 原请求者 + 原 Channel | HMAC 正确且仍为 `pending`；不接受新建 Draft |

当前没有 Team/Group/角色级 RBAC，也没有独立的 approver/promoter 角色：同一
allowlisted Channel 内的任意 allowlisted user 都能对已绑定 Run 调用上述命令。
这只适用于本次可信单用户/小范围验证；多用户生产部署前必须增加显式角色
映射、操作级授权和审计。

### 服务端 allowlist

本次实现在服务端固定：

- 必填 Mattermost User ID 以及可选 Channel ID allowlist；
- `MATTERMOST_REPOSITORIES_JSON` 中的安全、opaque repository alias，alias 只能映射到
  `AGENT_WORKSPACE_ROOT` 下已存在的绝对路径；
- 唯一 Kandev workspace、workflow、step、executor、executor profile 和已审计
  Agent profile；
- 命令集和严格参数形状，不接受路径、profile、executor 或环境变量 override。

Mattermost Agents 尚未连接 Bridge/MCP，不是本次运行的依赖。如后续接入，
默认只应获得只读能力；不得绕过当前 Agent Turn 的身份、仓库路由、sandbox 与结果
验证边界，也不得获得 shell、文件系统、Kandev 管理、Approval 或 Promotion 权限。
统一 Turn 已由 Kandev/Codex 提供文本回答与仓库执行能力，不需要再用 Mattermost
Agents 做一次问答/编码意图分类。

## 幂等、重放与 outbox

幂等分三层处理：

1. **Ingress dedupe + recovery**：Mattermost Adapter 以 provider-qualified event ID
   保存原始请求 digest。WebSocket 实时消费 `posted`；只有配置了显式 Channel
   allowlist 时，REST 补扫才用持久 cursor 回收停机/断线期间的帖子。首次启用从
   当前时间开始，不导入旧频道历史。键为 `post_id`，digest 由 user、Channel、root
   thread 和消息内容计算；同 ID/同 digest 重放被忽略。崩溃遗留的 `processing`
   receipt 超出租约后可回收；已返回失败回复的 `failed` receipt 是终态 dead letter，
   不自动重放。编辑后的同 ID/不同 digest 只写审计警告，保留原事件副作用且不执行
   新内容。
2. **Operation idempotency**：确定性 `run` 和自然语言 Agent Turn 都使用源
   `post_id`；Run service 同时比较 canonical request digest。Kernel 在同一个事务中
   写入 Run 和 start receipt，因此调用方丢失响应后重放会复用同一 Run。文本结果和
   Candidate 状态分别使用稳定 outbox/结果 key，重放不得二次调用 Codex。Legacy Draft 确认继续
   使用稳定 `draft_id`，且每个旧 Draft 只能从 `pending` 转换一次。`promote` 使用命令
   `post_id + run_id` 派生的幂等键。
3. **Outbox delivery**：Bridge 以稳定语义 key 持久化 Mattermost 回帖，例如
   `reply:<post_id>:<kind>` 和 `run-status:<run_id>:<state>`。发送失败指数回退重试，
   成功记录返回的 Mattermost post ID；回帖成功与否不改变 Kernel 事实。当前交付是
   at-least-once：若 Mattermost 已创建帖子但 HTTP 响应丢失，重试可能产生重复回帖。

不得因为 HTTP/WebSocket 超时就重新创建 Proposal、Run、Kandev Task 或 Approval。
超时代表结果未知；先按 operation/run metadata 回读权威状态，再决定恢复或失败关闭。

固定 Mattermost 版本的 `since` 查询最多返回 1000 条且不能分页。Bridge 在恰好
1000 条时拒绝推进 cursor，避免静默漏消息；这是一项 fail-closed 的单机补偿边界，
不是无限积压队列。部署时应限制允许频道、持续运行 WebSocket，并监控
`mattermost_backfill_incomplete`。当前 SQLite inbox/outbox 没有多 Bridge 实例的
持久 transport lease，只支持单实例。

## 端到端数据流

1. Mattermost 用户发送精确 `@bot` 命令，或发送 address Bot 的自由文本。
2. Bridge 用 Bot PAT 认证事件源，以稳定 user/Channel ID 执行 allowlist，并以
   `post_id + digest` claim inbox。
3. 精确命令按既定语义执行；其他非空自由文本经 allowlisted repository 路由后立即
   启动受限 Agent Turn，不持久化新 Draft、不等待按钮。旧卡片 action 走独立兼容路径。
4. 显式 `run` 或自然语言 Agent Turn 使用 `mm-<source_post_id>` 创建 Proposal，
   Context Kernel 创建不可变 Context，并在单个事务中冻结 Run 与源 post 的启动
   receipt；legacy Draft 仍使用旧 `draft_id` receipt。
5. Bridge 只把冻结 prompt 和 allowlist 中的配置发送给 Kandev；Kandev 建立
   Task、Session、唯一 turn 和隔离 worktree，并启动 Codex。
6. Bridge 以 Kandev REST 权威回读目标 turn/message，并检查共享 worktree Git 状态；
   Kandev 通知只作为失效提示。
7. 若结果是权威最终文本且 worktree 无修改，Bridge 通过 outbox 回到原 Thread，流程
   在无 Candidate 的文本结果处结束；若存在非空修改，则继续严格 Candidate 收敛。
8. 代码结果的 Candidate patch、Kandev Diff 快照和 manifest 进入 GameStudioFlow CAS，
   Output 绑定原 Run、Context、Session 和 turn。Mattermost 用户的显式 `approve`
   只记录绑定当前 Output/Evidence 的 Approval。
   本次尚无可信 CI ingress；后续 CI Adapter 必须验签并绑定当前 commit/Output。
9. Promotion Gate 重新读取 current Context、Candidate freshness、Evidence 和
   Approval。缺少可信 CI 时返回 `HOLD`（2A）；成功时只更新 Kernel 并通过 outbox
   回帖（3A）。

## 失败模式与期望行为

| 失败或竞态 | 必须行为 |
|---|---|
| Bot PAT 失效或 username/token user 不匹配 | Bot 不启动；不消费命令 |
| user/Channel 不在 allowlist | 消息路径回复通用拒绝；action 路径返回 `403`；不写 Kernel |
| 多 repository 但无 NLU，或 NLU 返回非 allowlisted alias | 请求失败或要求明确 `run`；不启动 Run |
| 问答或闲聊式非空 mention | 交给同一 Codex Agent Turn；权威最终文本且 worktree 无修改时回帖，不生成 Candidate |
| Agent 无有效最终文本且无 Diff | 失败关闭；不得伪造文本回复或空 Candidate |
| 同时存在最终文本和非空 Diff | 按代码结果进入严格 Candidate Gate；文本可作运行说明，但不能绕过 Diff/seal 校验 |
| Legacy action HMAC 错误、非原作者或非原 Channel | `403`；不启动 Run |
| 同一 legacy Draft decision 重放 | `200` 并复用原 Run/decision；相反 decision 返回 `409`，不进行第二次状态转换 |
| Legacy Draft 无 TTL/Context 绑定 | 尽快结算/废弃旧卡片；Kernel 下游 freshness Gate 仍生效 |
| 同 `post_id`、不同 payload digest | 记录审计冲突，保留原 inbox receipt；不执行编辑后的内容，也不阻塞补扫 cursor |
| 命令处理已返回失败回复 | inbox 标记终态 dead letter；不自动重放，用户用新帖子显式重试 |
| REST `since` 返回恰好 1000 条 | 不推进 cursor 并告警；不假设结果完整 |
| 同 Run 启动键、不同 canonical request | 协议冲突；不创建第二个 Run |
| Mattermost 回帖失败 | Kernel 状态不回滚；outbox 重试；响应丢失时允许重复回帖 |
| Mattermost 或 Kandev 不可达 | `/readyz` 不就绪；新 Run 不启动，已有 Run 按监督器恢复 |
| Kandev 创建/启动响应未知 | 按 `run_id` metadata 对账；不盲目创建第二个 Task/Session。Task 已创建但 Kernel execution 尚未绑定的极窄崩溃窗口仍是已知限制 |
| Run deadline/人工取消 | 仅在权威状态证明 Agent 仍活动时 cancel turn；随后一次 force stop 并只读回读收敛；不生成不确定 Candidate |
| 第二 turn、活动子 Agent、Diff 截断或 worktree 漂移 | Candidate 失败关闭，Output 为 0 |
| Candidate seal freshness 无法证明 | Promotion `HOLD` |
| Agent/Kandev 自报测试通过但无可信 CI | Promotion `HOLD`（2A） |
| Approval 绑定旧 Output/Evidence/Context | 拒绝或 `HOLD`，必须重新审批 |
| Promotion 成功 | 只更新 Kernel/outbox；不 commit/push/PR（3A） |
| Mattermost 消息被编辑或删除 | 只影响 UI；权威 receipt 和历史仍保留 |

## 配置

不设置 `MATTERMOST_BOT_TOKEN` 时 Bot 集成关闭，现有 M1 HTTP 服务仍可运行。
一旦设置，下列 Bot 必填项必须全部通过启动校验，不会降级为 allow-all。

### Bridge 与 M1 运行配置

| 变量 | 用途 |
|---|---|
| `MATTERMOST_URL` | Bot REST API/WebSocket 使用的 Mattermost 内部基址 |
| `KANDEV_URL` | Bridge 访问 Kandev 的私网/loopback 基址 |
| `KANDEV_TOKEN` | 专用 Kandev PAT |
| `KANDEV_AGENT_PROFILE_ID` | 已审计、非 full-access/auto-approve profile |
| `AGENT_WORKSPACE_ROOT` | source/worktree 的 canonical 安全边界 |
| `AGENT_SOURCE_ROOT` | Bridge 只读 source subtree |
| `KANDEV_TASKS_ROOT` | Bridge 只读 Kandev tasks/worktree subtree |
| `BRIDGE_CONTROL_ROOT` | Agent 不可写的隔离 Git metadata |
| `DATABASE_PATH` | Context Kernel/Bridge SQLite |
| `ARTIFACT_DIRECTORY` | Candidate 内容寻址存储 |

### Mattermost Bot 配置

| 变量 | 用途与约束 |
|---|---|
| `MATTERMOST_BOT_TOKEN` | 开启 Bot；API/WebSocket bearer token，与 Kandev PAT 分离 |
| `MATTERMOST_BOT_USERNAME` | 默认 `gamestudioflow-agent`；必须匹配 token user |
| `MATTERMOST_ACTION_URL` | Legacy Draft 按钮回调绝对 URL；Compose 内为 `http://workflow-bridge:8787/mattermost/actions`；当前入口不创建新卡片 |
| `MATTERMOST_ACTION_SECRET` | 验证旧 Draft action HMAC；至少 32 字符；遗留卡片结算前保持原值 |
| `MATTERMOST_ALLOWED_USER_IDS` | 必填、唯一、逗号分隔的 26 字符 Mattermost User ID |
| `MATTERMOST_ALLOWED_CHANNEL_IDS` | 可选 Channel ID 列表；空表示不另限制 Channel |
| `MATTERMOST_REPOSITORIES_JSON` | alias 到已存在且位于 workspace root 下绝对路径的 JSON object |
| `KANDEV_WORKSPACE_ID` | 固定 Kandev workspace ID |
| `KANDEV_WORKFLOW_ID` | 固定 Kandev workflow ID |
| `KANDEV_WORKFLOW_STEP_ID` | 固定 Kandev workflow step ID |
| `KANDEV_EXECUTOR_ID` | 固定 executor ID |
| `KANDEV_EXECUTOR_PROFILE_ID` | 固定 executor profile ID |
| `MATTERMOST_RUN_TIMEOUT_MS` | 正整数；默认 `900000` |
| `MATTERMOST_MAX_CONCURRENT_RUNS` | 正整数；默认 `1` |

### 可选自然语言路由

| 变量 | 用途与约束 |
|---|---|
| `MATTERMOST_NLU_URL` | OpenAI-compatible chat-completions 绝对 HTTP(S) URL |
| `MATTERMOST_NLU_MODEL` | 与 URL 同时配置的 model |
| `MATTERMOST_NLU_API_KEY` | 可选 bearer key；不得写日志 |

NLU 只能返回 allowlisted alias 和展示标题，不能返回路径、权限、对话答案或“问答/
编码”分类。路由成功后统一 Agent Turn 立即启动，不存在 Draft 确认。原 instruction
不被 router 改写，真正回答或执行的是后续 Kandev/Codex Turn。未配置 NLU 时，仅当
只有一个 repository alias 时支持自然语言自动路由。

## 部署

### 当前单机/Mac 拓扑

该拓扑的真实 Candidate 证据见
[M1 Apple Silicon Mac 原生验证](evidence/m1-macos-native-validation.md)。

```text
Docker Desktop
├─ Mattermost : 127.0.0.1:8065
├─ PostgreSQL : container network only
└─ workflow-bridge : 127.0.0.1:8787

macOS host, dedicated unprivileged user
├─ Kandev : 127.0.0.1:38429
├─ Codex + Seatbelt
└─ AGENT_WORKSPACE_ROOT
   ├─ repositories/
   └─ kandev-home/tasks/
```

- 在 Mattermost 中创建专用 Bot account，把它加入测试 Team/Channel，保存 Bot
  token，并收集允许的 user/channel 稳定 ID；
- Compose 给 Bridge 传入上节所有 Bot 变量，其中
  `MATTERMOST_URL=http://mattermost:8065`，
  `MATTERMOST_ACTION_URL=http://workflow-bridge:8787/mattermost/actions`；action 配置当前
  仍为启动必填，但只用于旧卡片兼容；本次不需要配置 Slash Command；
- Legacy `POST /mattermost/actions` 只供 Mattermost 容器内部回调；action HMAC 绑定旧
  Draft、用户、Channel 和 `confirm/reject` 选择，但没有独立传输层服务身份。如
  Bridge 仍为本机调试映射 `127.0.0.1:8787`，不要把该端口映射到局域网或公网；
- Bridge 通过 `http://host.docker.internal:38429` 访问本机 Kandev；
- Mattermost 容器不得挂载 source、worktree、Kandev home、Codex 凭据或 Bridge
  SQLite/CAS；
- Bridge 仅按同一绝对路径只读挂载 source 和 Kandev tasks subtree；
- Kandev/Codex 由拥有 worktree 的非特权主机用户运行；
- Bridge 会恢复持久化的 `queued/starting/running/cancelling` 运行；正常关闭时停止接收
  新请求、请求取消本进程跟踪的活动运行，并等待后台任务收敛后再关闭 SQLite/Kernel；
- Compose 使用保守的 180 秒 stop grace。它显著长于 95 秒 unknown-start fence，
  并为在途请求完成、最终收敛读取和清理留出余量；这降低 Docker 在正常关闭期间
  过早发送 `SIGKILL` 的风险，但不能替代后续为 `runtime.launch()` 增加统一取消信号；
- 重启时持久 Mattermost Run 持有恢复权；通用 M1 Supervisor 跳过这些 Run，保证同一
  Session 只有一个 Candidate collector，避免双重 stop/seal；
- 当前只运行一个 Bridge 实例；SQLite transport 尚无跨进程 inbox/outbox lease，
  不支持以两个副本做主动/主动高可用；
- Mattermost Agents 插件不是启动条件；即使另行启用，当前实现也不会把它当作
  Kandev runtime。

### 网络化/生产拓扑

- Mattermost 用户入口必须在 TLS reverse proxy 后；
- Kandev 不暴露公网，优先放在独立 Agent Host/私网；
- 跨主机时不能共享未认证 NFS 路径冒充现有同路径契约，必须增加认证 Worker API、
  artifact transfer、ownership lease 和 teardown receipt；
- Mattermost、Bridge、Kandev、CI 使用各自 secret 和 service identity，不共享 PAT；
- 备份 Mattermost PostgreSQL、Bridge SQLite/outbox/CAS 和 Kandev 状态，但恢复后仍要
  做 execution/candidate freshness 对账；
- 日志记录 provider-qualified Actor、operation/run ID 和 digest，不记录 token、
  prompt secret、仓库内容或 Agent credentials。

## 运行与验收顺序

1. 创建专用 Bot，配置 token、username、user/channel allowlist、action secret、
   repository alias 和固定 Kandev workspace/workflow/step/executor/profile ID。
2. 启动 Bridge，确认 `/healthz` 和 `/readyz`；Bot 开启时 readiness 会验证
   Mattermost REST/token 和 Kandev/Codex 能力。再检查 WebSocket `posted` 实时消费，
   以及显式 Channel allowlist 下的 REST 补扫。
3. 依次验收 `help`、精确 `run`、非空自然语言 Agent Turn、`status`、`candidate`、
   `approve` 和 `promote`；确认自然语言没有新卡片/按钮，且显式代码 Candidate 在
   无可信 CI 时观察到 `HOLD`。
4. 分别执行两类统一 Turn 验收：问答式 mention 必须返回权威 Codex 最终文本、证明
   worktree 无修改且 Candidate 为 0；代码修改 mention 必须产生经 M1 Gate 验证的非空
   Candidate。两者都不得由 Bridge 预先做问答/编码分类。
5. 对文本结果调用 `candidate/approve/promote`，确认系统明确报告无 Candidate 且没有
   Approval、Promotion 或 Git 副作用；再运行请求重放、旧卡片确认重放、
   Bridge/Mattermost 重启、Kandev 未知结果、回帖
   失败、缺少可信 CI 和 Promotion 不触碰 Git 的负面测试。
6. 多用户生产化前补充操作级 RBAC、可信 CI Adapter，并清点/结算 legacy Draft 后
   规划移除 action 兼容面。Mattermost Agents 仍可作为可选协作插件，但不负责意图
   分类，不替代 Kandev runtime，也不是本次验收前置。
