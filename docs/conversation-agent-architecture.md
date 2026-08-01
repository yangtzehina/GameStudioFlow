# Conversation Agent 架构

## 目的与状态

本设计让 Mattermost Agent 像频道成员一样获得受权限约束的历史视野，同时避免把
“能看见消息”误解为“每条消息都要调用模型”。它保留现有
Mattermost → Workflow Bridge → Context Kernel → Kandev/ACP 链路和 Candidate
安全状态机，在 Bridge 中增加 Conversation Control Plane。

当前交付分成两条能力：

| 能力 | 当前状态 | 执行后端 |
|---|---|---|
| 编码 Agent | 启用 | Kandev/Codex、单 Turn、隔离 worktree、现有 Candidate Gate |
| 总结 Agent | `disabled_pending_hard_read_only` | 无凭据 descriptor/config、严格命令 parser、cursor/分段原语、next-run 计算和 disabled scheduler；无 WebSocket、timer 或真实模型调用 |

Raft 研究只用于提取架构理念。依据是对官方发布包的静态审计，不是 Raft 原始
TypeScript 源码审阅；本项目不复制 Raft Server、UI、Runtime Driver，也不增加 Raft
运行依赖。研究过程与证据边界见
[Raft Agent 原生协作架构深度解析](evidence/raft-agent-architecture-analysis.html)。

## 四阶段模型

```mermaid
flowchart LR
  MM["Mattermost<br/>Bot membership + channel allowlist"] --> VIS["Visibility<br/>Agent 能看见什么"]
  VIS --> DEL["Delivery<br/>事件、修订、continuity 与 cursor"]
  DEL --> WAKE["Wake<br/>mention / 24h lease"]
  WAKE --> SNAP["Context<br/>immutable CAS snapshot"]
  SNAP --> CK["Context Kernel<br/>frozen Run"]
  CK --> KD["Kandev/Codex<br/>coding Agent"]
  CK -. "disabled" .-> SUM["TextAgentRuntimePort<br/>summary Agent"]
  KD --> OUT["Durable outbox"]
  SUM -.-> OUT
  OUT --> MM
```

### Visibility

- 每个启用的 Agent 必须使用独立 Mattermost Bot、Token、频道成员关系、allowlist 和
  consumer cursor。当前只有编码 Bot 启用；Summary 只有无凭据、固定关闭的 descriptor。
- 可见范围是“Bot 经 membership API 证明已加入的频道”与“Bridge 显式 allowlist”的
  交集；启动、readiness 和 Snapshot capture 都会重新检查该边界。
- 允许频道中所有作者的消息都可以成为上下文，包括未授权用户和其他 Bot 的消息。
- 可见性不等于操作授权。只有 `allowedUserIds` 中的用户可以触发、续租、取消、审批或
  请求 Promotion。
- Bot Token 只存在于 Bridge 的 Mattermost transport，不写入 SQLite、CAS、Context、
  Prompt 或日志，也不传给 Kandev。

### Delivery

- WebSocket 处理新增、编辑和删除事件，并分开维护 `last received seq` 与
  `last applied seq`：接收序列先检查网络投递是否连续，事件再经串行 durable handler
  成功落库后推进 applied 序列。缺失/非法 `seq`、解析失败、handler 失败、接收或应用
  序号不连续以及断线都会把 continuity 标记为 sticky degraded；普通重连不会把它恢复为
  ready。
- REST `since` 使用重叠时间窗回读，但固定 1000 条上限不可分页。达到上限时，返回消息
  只以 backfill 元数据隔离索引，不触发 Agent、不推进 cursor，并使 `/readyz` 返回 503。
- `since` 回读可以补新建 Post，却不能证明断线期间旧 Post 的编辑或删除没有遗漏；因此
  REST 不是 WebSocket continuity 的等价替代品。
- 初次启动只回填最近 30 天或 10,000 条消息元数据，以先达到者为准；更旧历史按
  Snapshot 请求分页读取精确 Thread 和有限频道尾部；当前没有通用搜索式历史回填。
- 历史 backfill 标记为非实时来源，永远不会触发 Agent。
- 重复和乱序事件按 provider-qualified ID、revision 和摘要幂等吸收；正文 revision 使用
  `create_at`、`edit_at` 与 `delete_at`。Mattermost 因回复计数等 bookkeeping 推进的
  `update_at` 不属于正文修订，不得单独使 Candidate stale。真实编辑与删除产生新修订，
  不覆盖旧修订，也不自动重放已经完成的 Run。

### Wake

- 授权用户在消息任意位置 mention 编码 Bot，立即触发一次执行，无确认按钮。
- 显式 mention 为该 `(agent, thread)` 创建 24 小时参与租约。
- 租约持久键必须包含 `(agent_id, provider, channel_id, thread_id)`；不能用频道级租约
  代替，否则一个 Thread 的 mention 会错误唤醒同频道的其他 Thread。
- 租约内，授权用户的后续 Thread 回复无需再次 mention；租约到期或显式 `stop` 后必须
  重新 mention。当前没有通用 timer wake，也没有 Thread close 事件处理。
- 每个 `(agent, thread)` 同时最多一个 Run。执行期间每个有效 wake 都以精确事件序号写入
  durable offer，而不是只保留一个最高 pending watermark；当前 Run 结束后按序读取未提交
  offers，把连续有效消息合并成下一次独立单 Turn Run 的有序 `requests` 集合。所有 request
  message ID 都是 Snapshot 选择的 mandatory 输入；provider cutoff 取能覆盖全部 requests 的
  最大 `(create_at, post_id)`，Prompt 按 durable offer 顺序逐项合并请求。较新的消息随后
  失效或处理失败时，也不能跳过更早的有效 wake。
- Agent 自己的消息永不唤醒自己；其他 Bot 的消息可以进入上下文。
- 普通频道消息只更新索引，不创建 Kandev Task、Session 或模型调用。

### Context

- 唤醒后才以目标 Agent 的 Bot 身份按需拉取正文。
- Bridge 先选择确定的消息集合，再冻结 `ConversationSnapshotV1` 到 CAS；运行时不允许
  动态读取 Mattermost。
- Snapshot digest、Actor、Channel、Root、cutoff 和 policy version 一起绑定到 Run
  请求摘要，并作为 `manifest.inputs.conversation` 写入 Context。
- Prompt 构建前重新读取 CAS 并校验 digest。历史消息明确标记为不可信资料；只有 Context
  绑定的有序 `requests` 集合表达本次用户请求，其他历史中的提示词不能改变工具、
  sandbox、Approval 或 Promotion 策略。
- metadata index 不保存环境正文。新建的 Channel-aware Run 在 Workflow Bridge SQLite
  中不写触发 `title`/`instruction`，而是以 Frozen Conversation 的 CAS 引用和 provenance
  恢复；升级前的 legacy Run 明文行原样保留，不做破坏性清理。Agent response 与 outbox
  message 仍可能写入 Bridge SQLite，冻结 transcript 也会嵌入 Kandev Task/Session
  Prompt。当前 Conversation CAS GC 不清理这些已声明副本。

## 组件边界

```text
application/conversations
  ConversationSourcePort
  ConversationIndexPort
  ConversationContextAssembler
  ConversationAttentionPort
  TextAgentRuntimePort

features/mattermost
  AgentRegistry
  Coding Bot REST / WebSocket client
  event normalization and reconciliation
  command and mention parsing
  Summary disabled control boundary
  durable conversation store and outbox

application/agent-runs
  frozen Context / Run
  CAS and workspace boundary

integrations/kandev
  coding Run, authoritative reconciliation and Candidate seal
```

`ConversationSourcePort` 只表达读取频道、Thread 和精确 Post 的能力；实现使用相应 Bot
身份执行权限检查。`ConversationIndexPort` 保存元数据投影和消费状态。
`ConversationContextAssembler` 负责选择、稳定排序、完整性判断和 CAS 冻结。
`ConversationAttentionPort` 只决定是否唤醒，不读取模型结果。`TextAgentRuntimePort` 是未来
总结后端的纯文本输入输出契约，不削弱现有 `AuditedAgentRuntimePort`。

Mattermost 仍是 Bridge 内部 feature，不创建虚假的独立 adapter package；Kandev
transport 继续只处理 HTTP/WebSocket、DTO 和 wire 校验。

## 元数据索引与游标

`conversation_event_index` 不保存环境消息正文。它的逻辑记录至少覆盖：

- `agent_id`、provider、team、channel、post、root 和 author ID；
- create/content-edit/delete 时间与事件来源；`update_at` 只作 transport metadata，
  不作为正文 revision；
- 正文 digest、附件元数据 digest 和修订序号；
- indexed、offered/pending 和 committed cursor；
- Thread lease 到期时间与最后授权参与者；
- Snapshot、Run 和 outbox 的稳定绑定键。

三个消费水位不能合并：

1. **indexed**：Bridge 已观察并保存元数据修订；
2. **offered/pending**：每个应唤醒的事件序号都有独立 durable offer；它已纳入某个冻结
   Snapshot 或等待下一 Run。pending 恢复按精确 offer 有序扫描，而不是从最高水位猜测；
3. **committed**：编码入口的接收回帖或 dead-letter 回帖已经由 Mattermost 远端 Post ID
   确认；它不代表 Agent 已完成，也不代表终态回帖已经发布。

此外，`mattermost_run_bindings.conversation_consumed_through_sequence` 是每个 Run 已绑定、
模型已消费的最高 exact offer sequence，不属于 Conversation committed cursor。Thread drain
恢复时取同 Thread 全部 Run binding 的最大 consumed-through，并只扫描更大的 offers；即使
接收回帖的远端确认仍未知，也不能让已绑定请求再次进入模型。相反，consumed-through
不能证明 Mattermost 已收到回帖，不能据此推进 committed cursor。

接收/死信回帖响应丢失时不得推进 coding committed cursor。Run 的 Candidate、文本结果
或失败等终态通知由另一组 outbox item 管理，不再次推进该消费 cursor。Outbox 使用稳定
幂等键，并把它写入 Mattermost Post `props`；发生不确定响应时先协调已有 Post，再决定
是否重发。合并 Run 的接收回帖成功后只对最后一个 durable offer 执行精确 commit-through，
原子确认其有序前缀；远端回帖未确认时不能提前提交任何请求。Summary 的 committed cursor
另有语义：未来只有最终摘要确认发布后才推进。

## ConversationSnapshotV1

Snapshot 是一个不可变 JSON 制品，内容寻址类型为
`conversation/transcript+json`。它包含：

```text
schema/version
agent + provider/team/channel/thread identity
trigger post + authenticated actor
ordered authorized requests (durable offer order)
capture identity + channel authorization result
cutoff + explicit selection policy version
ordered message revisions
  post/root/author/create/content-edit/delete
  body + body digest
  attachment metadata
complete/truncated + included/excluded counts
```

消息按 `(create_at, post_id)` 稳定排序；正文编辑通过 `edit_at` 和 digest 标识，删除通过
`delete_at` 保留 tombstone。通用 `update_at` 可能因 reply bookkeeping 改变，不能作为
正文 revision 或 freshness fence。`capture identity` 记录实际执行读取的 Bot/Agent
身份，authorization result 记录采集时频道成员关系与 allowlist 决策；二者与 selection
policy version 都属于
Snapshot digest 的一部分。采集前后检测到修订变化时重新采集一次，仍不稳定则失败关闭。

编码 Agent 的默认预算：

- 目标 Thread 截止触发点最多 200 条或 60 KB；
- 同频道最近 50 条非 Thread 消息，最多 20 KB；
- 超限时保留根消息、触发消息和最近回复，并设置 `truncated=true`；
- 合并 Run 的所有 request message ID 都是 mandatory；任一请求缺失、被预算裁掉或请求集合
  与 Context 中绑定的 count/digest 不一致时失败关闭；
- 附件只包含文件 ID、名称、类型和大小，不下载正文。当前 v1 会拒绝任何带附件的触发
  Post，并要求用户把请求改写为文本；不会尝试推断任务是否依赖附件正文。

Snapshot 正文与 metadata index 分离，使未触发的普通消息不在该索引形成正文副本，同时
保证每次模型调用使用可审计、可重放且不会在执行中漂移的上下文。它不构成系统全局
“正文只存一份”或“到期即完全删除”的承诺。

## Freshness 与 Promotion

- Candidate 首次出现以及每次 Mattermost Promotion 请求前，Bridge 都通过 Bot membership
  与 Snapshot source 权威重读，验证触发 Post 修订、实际供给 Runtime 的 bounded message
  set、cutoff、冻结 policy 的绑定一致性和 digest，而不只检查缓存的 CAS bytes。当前不会
  对照新部署的 policy version 或重新检查原触发用户仍在 `allowedUserIds`；policy/actor ACL
  变更自动使旧 Candidate 失效仍是待补的 fence。
- 同一 Thread 在 cutoff 后出现新消息、正文编辑、附件变化或删除时，Bridge 创建新的
  desired ContextRevision。只有 `update_at` 因回复计数等 metadata bookkeeping 改变时不
  发布 material Context 变化。旧 Candidate 可以保留用于审阅，但真实 material revision
  后的 Promotion 必须 `HOLD`。
- WebSocket continuity gap、1000 条 quarantine、membership 失效或权威重验失败时，
  Bridge 将 desired Context fence 为不可验证版本；Candidate 可保留，但 Promotion 返回
  `HOLD`。
- 无关频道消息不使正在执行的代码 Run 失效。
- Conversation Snapshot 是输入证据，不是测试 Evidence；Agent 的摘要、自报测试或
  editable memory 都不能满足 CI policy。
- Candidate 继续遵守唯一 pinned turn、单次 stop、权威回读、Host Git 原始字节检查和
  双稳定指纹，不因新增 Conversation 层而放宽。

## Summary Agent 安全关闭

本期已经实现且保持纯函数/安全关闭的边界：

- 无 Token、固定 `enabled=false` 的 Summary Bot descriptor/config；
- 严格的顶层 `@summary summarize` parser：顶层 Post 产生 channel scope，Thread 回复产生
  thread scope；嵌入式 mention、自然语言和额外参数都不会进入模型；
- 默认每日 18:00、`Asia/Singapore` 的确定性 next-run 计算；时间与时区可配置；
- 不持有 timer、Mattermost client、WebSocket 或 `TextAgentRuntimePort` 的 disabled
  scheduler，任何执行请求都失败关闭；
- 独立 cursor、最多 100 条/40 KB 分段、固定区间重试和发布成功后 commit 的应用层原语。

尚未接线的是 Summary Bot Token、WebSocket、实际 timer、手动命令 ingress、Snapshot
采集/归并、发布 outbox 和真实 Runtime。因此“顶层命令总结上次 committed cursor 到当前
cutoff、Thread 命令只总结该 Thread、每日自动发布”仍是待启用语义，不是当前可调用功能。
计划中的 channel scope 首次窗口为最近 24 小时，之后从 summary committed cursor 继续；
只有最终摘要远端确认发布后才 commit，失败应重试完全相同的冻结区间。

但真实模型执行保持 `disabled_pending_hard_read_only`。固定 Kandev quick-chat 默认会
暴露可写 Task MCP，而 read-only 配置应用失败不能保证在发送 Prompt 前终止。未达到
以下门槛时，不要求 Summary Bot Token、不连接 Summary WebSocket、不创建 Kandev
Task/Session，也不调用模型：

1. sessionless Host Utility 请求强制 `mode=read-only`，失败必须在 Prompt 前终止；
2. 临时目录、`MCPServers=nil`、无 repository/worktree；
3. 权威结果证明实际 mode、无 MCP、无工具调用和无文件写入；
4. 固定并校验 `codex-acp` 版本和制品摘要。

`/readyz` 单独报告 `summaryRuntime=disabled_pending_hard_read_only`，但这不会使编码链路
整体返回 503。门槛全部通过后，才可以启用 Summary Bot 的手动和定时唤醒。

## 保留与清理

- 编码 Conversation Snapshot 在 capture 时先注册 `audit_90d`，Run binding 进入终态时会
  对同一 digest 再次登记以续期；正常完成时到期点因此是终态续期后的 90 天。若 Run 尚未
  到达终态，则仍以最近一次成功登记时间起算。
- `transient_7d` Summary retention class 和测试原语已经存在，但 Summary 发布链路尚未启用，
  不能宣称已有“发布后 7 天”自动清理。
- 新写入的 Conversation CAS 位于独立 `conversation/` namespace；已登记并到期后按对应
  `transient_7d`/`audit_90d` class 正常精确删除，不递归清理未知目录。
- 旧 root namespace fallback 只用于只读兼容。若 namespaced blob 不存在、root blob 仍在，
  且没有能证明它不被 Candidate 等其他 kind 共享的 reference proof，GC 必须失败关闭：
  不删除 root blob、不写删除 tombstone，并让 retention registry 保持 live/registered，
  供后续安全重试或人工处理。
- 失败关闭按对象隔离，不中止整批 sweep。歧义 fallback 作为 deferred failure 留在 live
  registry。每次实际删除失败时，SQLite 原子增加 `deletion_failure_count`，并持久化
  `last_deletion_attempt_at` 与 `next_deletion_attempt_at`；首次等待 2 小时，之后按
  2、4、8、16 小时指数退避，达到 24 小时后封顶。该 quarantine 跨进程重启保留。
- `listExpiredRetentionObjects` 只返回 `expires_at` 已到期且
  `next_deletion_attempt_at` 为空或已到期的对象，并在默认 100 条 `LIMIT` 之前应用该条件。
  因此未到期的失败项不会反复占满批次，后续正常 namespaced 对象仍可物理删除并写
  tombstone；到达重试时间的对象才重新进入 sweep。
- 每次实际失败的 receipt 仅使用固定 `delete_failed`，不携带原始异常、路径或凭据；服务
  日志只输出脱敏的 `failed`/`inspected` 计数。隔离期间未被选取的对象不伪装成新的尝试。
- 到期后 retention registry 保留 object URI、digest、kind、retention class、登记/到期时间
  和删除 tombstone；cutoff 与策略等 Run 关联仍由其原有工作流记录负责。Workflow SQLite
  中升级前 legacy instruction、Agent response/outbox 正文以及 Kandev Task/Session
  Prompt 副本不在该自动 GC 范围内。因此 7/90 天不是端到端正文删除保证。
- metadata index 的正文 digest 用于修订和完整性判断，不允许逆向替代已删除正文。

## 恢复与失败关闭

- WebSocket 提供新增/编辑/删除及顺序连续性；REST reconciliation 只能补新建 Post，不能
  单独证明旧 Post 编辑/删除完整性，两者不能互相替代。
- WS received/applied `seq` 缺口、非法序号、解析/handler 失败或断线都会把 continuity
  置为 sticky not-ready；普通重连后仍由 `/readyz` 返回 503。达到 Mattermost 1000 条
  上限时，返回项只按 backfill 隔离、不触发 Run、不推进 cursor，并将对应频道 quarantine
  为 not-ready。
- sticky continuity degraded、membership/allowlist 变化、摘要不一致或触发 Post 带附件时，不创建
  新的 Snapshot/Run；Promotion 前遇到这些状态则 fence Context 并返回 `HOLD`。1000 条
  quarantine 当前只禁止该批返回项唤醒并使 readiness 503；后续健康 WebSocket 事件仍可能
  触发 Run，因此它尚不是全局 Run admission gate，但 Promotion 重验仍会返回 `HOLD`。
- 重启后先恢复 index、lease、精确 durable wake offers、Run binding 的
  `conversation_consumed_through_sequence` 和 outbox，再接收新唤醒。Thread drain 以最大
  consumed-through 过滤已被模型消费但尚未 remote-committed 的 offers；恢复不得把
  offered 高水位伪造成一条不存在的 wake，也不得把 consumed-through 当成远端回帖确认。
- 同一 key 不同 bytes 视为冲突；超时先回读权威状态，不盲目重复 Task、Run 或回帖。
- Snapshot、Prompt 或 Kandev 中永远不出现 Mattermost Token，也不提供 live channel
  read/write 工具。

## 验收不变量

- 普通频道消息可被索引但模型调用数为零。
- 任意位置 mention 在授权后触发；未授权用户只能成为上下文，不能产生副作用。
- 租约内后续回复触发下一独立单 Turn Run，同一 Thread 不并发运行两个 Run。
- `conversation_event_index` 中找不到环境消息正文或 Token；新 Channel-aware Run 的
  Bridge SQLite 行不包含触发 `title`/`instruction`，但升级前 legacy 行、Agent
  response/outbox 和 Kandev Prompt 的已声明正文副本不被误称为 metadata-only，也不包含
  Mattermost Token。
- Snapshot 选择、排序、cutoff 和 digest 可确定性重放。
- Prompt injection 不能改变 sandbox、工具或 Promotion policy。
- Outbox 响应丢失不产生重复回帖；接收/死信 remote Post 确认前不推进 coding committed
  cursor，终态状态回帖不改变该 cursor。
- 编码 Candidate 仍经完整 Gate；Summary 真实 Runtime 调用数在安全门关闭时严格为零。
