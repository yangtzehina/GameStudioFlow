# 状态所有权

同一信息可能显示在多个系统中，但必须只有一个权威写入者。否则断线、重试和并发更新会制造无法解释的状态。下表描述目标端到端架构；尚未接入的部分按路线图逐步实现。

| 状态 | 权威系统 | 其他系统中的形式 |
|---|---|---|
| 用户、团队、Topic、Thread | Mattermost | Bridge 保存外部 ID 映射 |
| Mattermost inbox 幂等、Thread ↔ Run 绑定、回复 outbox、legacy Draft 决策 | Workflow Bridge SQLite | Mattermost 显示线程投影；旧 Draft 仅供已创建卡片兼容；Kernel 不把消息当流程真相 |
| Proposal、Context revision、digest | GameStudioFlow | Mattermost/Kandev metadata 投影 |
| Run、execution projection、Evidence policy、Promotion decision | GameStudioFlow | Mattermost 状态卡片、Kandev metadata |
| Agent profile、session、turn/message、executor、worktree | Kandev | Bridge 保存绑定、控制面摘要与观察；最终文本经 outbox 投影到 Mattermost |
| 源码、branch、commit、工作区状态 | Git | Bridge/Kandev 保存 commit SHA |
| Candidate host Git patch、Kandev Diff 快照、manifest | GameStudioFlow 本地 CAS | Output 保存内容 digest 与 `cas://` URI |
| 测试与构建结果 | CI | Bridge 保存已验证 Evidence envelope |
| 对话附件和大型美术资产 | 原始存储系统 | Context 保存内容 digest 与 URI |

## 跨系统引用

投影至少携带稳定标识，不能只依赖名称或消息文本：

```json
{
  "proposal_id": "PROP-0001",
  "context_revision": 7,
  "context_digest": "sha256:...",
  "run_id": "RUN-0009",
  "contract_version": "1"
}
```

Kandev Task、Mattermost Post 或 Git branch 被删除后，GameStudioFlow 仍应能解释历史决策；外部引用不可用时标记为失联，而不是静默删除权威记录。

## Run 与 execution 状态

权威 Run 只表示结果是否已经晋级：

```text
running ──显式 Gate + 原子 CAS──> promoted
```

M1 另存 Kandev execution projection：

```text
CREATED → STARTING → RUNNING → CANDIDATE_READY
                         └───→ FAILED / CANCELLED
```

该 execution 图是严格代码 Candidate 路径。统一 Agent Turn 的纯文本结果保存稳定的
Run/Session/turn/message 绑定并通过回复 outbox 投影，但不伪造 Output、Candidate 或
新的 Promotion 状态；因此不会进入 `CANDIDATE_READY → REVIEW`。

完整协作 UI 的目标视图可以组合成：

```text
CREATED → RUNNING → CANDIDATE_READY → REVIEW
                    │                 ├─ PROMOTED
                    │                 ├─ HOLD
                    │                 └─ REJECTED
                    └─ FAILED / CANCELLED
```

- `CANDIDATE_READY` 只说明 Kandev 已产生候选结果。
- M1 Output 记录后，远端 Session 预期为 sealed `CANCELLED`，Kernel execution
  仍保留 `CANDIDATE_READY`；这组状态只有在 seal receipt 与当前远端/本地指纹
  一致时有效。
- `REVIEW` 说明所需 Output/Evidence 已齐备，可以审批。
- `HOLD` 是可恢复状态，例如 Context 已更新或缺少审批。
- `PROMOTED` 是终态；成功后候选及其 Evidence/Approval 快照不可修改。

Output、Evidence 和 Approval 是否齐备由 Promotion Gate 在请求时计算；
`hold` 或 `rejected` 只是当前调用的 `PromotionDecision`，不是持久化 Run
状态。M1 已实现 execution projection；M2 最小 Bot 已接入 Mattermost 身份、Run
状态与 Approval。完整 `REVIEW` 仍需 M3 的可信 CI Evidence，以及更完整的
Diff/Evidence 展示。

## 一致性规则与当前覆盖

Source/worktree 必须位于同一 canonical `AGENT_WORKSPACE_ROOT`。Bridge 仅把
source 与 `<KANDEV_HOME_DIR>/tasks` 两个 subtree 稀疏只读挂载到原绝对路径；
隔离 Git metadata 位于 Agent 不可写的 Bridge 私有 control volume。读取真实
worktree index 并拒绝 unmerged entries 后，Bridge 从 HEAD 重建 content index
生成 raw-byte 状态与补丁，不执行仓库控制的 Git helper。

1. 创建 Run 时冻结 `context_digest`、输入和 Evidence policy。
2. M1 把 Task、唯一 Session、target turn、完整 raw prompt、runtime snapshot、
   worktree 和控制面摘要一起绑定；任一权威回读发生漂移即失败关闭。
3. Output 必须声明 `based_on`；Kernel 对调用方同时提交的内容字节重算 digest。
   M1 Coordinator 直接从共享 worktree 生成 host Git binary patch，把它、Kandev
   Diff 快照与 Candidate manifest 写入本地 CAS，再把 manifest 字节和引用交给
   `recordOutputOnce`。Untracked 文件和 Git conflict 被拒绝。
4. Evidence 必须绑定 output digest 和产生它的外部事实；M0 已校验调用方提交的
   Evidence 字节 digest、结果绑定和 required kind，但受信 CI 来源认证属于 M3。
5. Approval 必须绑定 Context、Output、Evidence 集合和已认证用户；M0 已校验前三项
   和调用方提供的 provider-qualified Actor，Mattermost 身份认证属于 M2。
6. Promotion 事务内重新比较 current Context 与 result head；未来入口还必须在
   Gate 前调用 M1 freshness 校验，证明 seal receipt、远端终态和 worktree 未变。
7. M1 已按 `(adapter_id, event_key)` 在同一 SQLite 事务接收外部观察：
   相同 key/相同 payload 是重放，相同 key/不同 payload 是协议冲突，较旧来源
   时间不能让 execution 倒退。
8. Kernel 会在 Promotion 同一事务写入唯一 outbox 记录；dispatcher、重试和
   `dispatched_at` 确认尚未实现。
9. Kandev notification 只触发 REST 对账；即使提示丢失，每秒轮询也会恢复。
   消息页无法证明完整、目标 turn 未真正完成、权限/澄清未解决或活动尚未停止时，
   execution 保持非候选状态。
10. 权限选项必须由人明确选择；Adapter 只转发消息中持久化的 opaque
   `pending_id`/`option_id`，不自动选择，也不在未知传输结果后盲重试。
11. 启动监督器为启动时已绑定的非终态 execution 恢复订阅、轮询、候选收集与原
    绝对 deadline；它不能找回 pre-bind Task，也不会在运行中接管另一个 CLI
    后来创建的 Run。在线 handoff 需要尚未实现的持久 ownership lease。
12. Mattermost Bot 只处理开头精确 mention；确定性命令保持不变，其他非空自由文本
    经过 user/Channel allowlist 和仓库 alias 路由后直接冻结并启动受限的 Codex
    Agent Turn。Bridge 不预判问答或编码，而是按权威 Session/turn/message 与 Git
    状态分类：最终文本且 worktree 无修改时只写回复 outbox，不生成 Candidate；经
    验证的非空 Diff 才进入 Candidate Gate。`post_id`、run binding 和 outbox 持久化；
    消息编辑或删除不会改写已经冻结的 Context。旧 HMAC Draft 表和 action 端点只结算
    行为变更前已经创建的卡片，默认入口不再写入新 Draft。

当前 seal 是受信控制面上的 receipt，不是 Kandev 的不可逆锁。Bridge 只发送
一次 `session.stop`，并要求 `task.session.status` 的当前 liveness probe 返回
`is_agent_running=false`；该值不是 teardown-complete attestation，持有同一 PAT
的操作者仍必须保证 seal 后不
resume/spawn/mutate。Kandev Task mode 还注册 29 个内建 MCP 工具，覆盖跨 Task
操作、控制面读写、交互和 workflow completion；Bridge 拒绝全部持久化
`*_kandev` 调用记录，并对无法证明 repository-local 的空 shell record
失败关闭，但事后检测不能撤销副作用，生产隔离需要 upstream restricted M1 mode。

## 明确禁止

- 以 Mattermost 消息是否存在判断流程是否完成；
- 以 Kandev `done` 直接写入 `PROMOTED`；
- 以 Session `WAITING_FOR_INPUT` 单独判断目标 turn 已完成；
- 跳过权威 worktree 身份检查，直接在源仓库运行 Agent；
- 让 Bridge 在无法读取同一路径 worktree 时接受 Kandev 自报 Diff；
- 接受 untracked 文件未包含在 Candidate patch 中；
- Coordinator 自动选择权限选项；
- 启用 auto-approve/full access 来绕过 Agent Host sandbox；
- seal 后由同一 Kandev PAT resume、spawn 或修改绑定 Task/Session；
- 接受 Agent 自报的布尔值作为可信 CI Evidence；
- 在 Adapter 中绕过 Kernel 更新数据库；
- 用可变文件路径代替内容 digest；
- 策划更新后让旧候选静默覆盖 current 结果。
