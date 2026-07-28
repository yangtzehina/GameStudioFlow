# 状态所有权

同一信息可能显示在多个系统中，但必须只有一个权威写入者。否则断线、重试和并发更新会制造无法解释的状态。下表描述目标端到端架构；尚未接入的部分按路线图逐步实现。

| 状态 | 权威系统 | 其他系统中的形式 |
|---|---|---|
| 用户、团队、Topic、Thread | Mattermost | Bridge 保存外部 ID 映射 |
| Proposal、Context revision、digest | GameStudioFlow | Mattermost/Kandev metadata 投影 |
| Run、Evidence policy、Promotion decision | GameStudioFlow | Mattermost 状态卡片、Kandev metadata |
| Agent profile、session、executor、worktree | Kandev | Bridge 保存引用与事件游标 |
| 源码、branch、commit、Diff | Git | Bridge/Kandev 保存 commit SHA |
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

## 目标端到端状态机

完整协作闭环的目标 Run 状态：

```text
CREATED → RUNNING → CANDIDATE_READY → REVIEW
                    │                 ├─ PROMOTED
                    │                 ├─ HOLD
                    │                 └─ REJECTED
                    └─ FAILED / CANCELLED
```

- `CANDIDATE_READY` 只说明 Kandev 已产生候选结果。
- `REVIEW` 说明所需 Output/Evidence 已齐备，可以审批。
- `HOLD` 是可恢复状态，例如 Context 已更新或缺少审批。
- `PROMOTED` 是终态；成功后候选及其 Evidence/Approval 快照不可修改。

M0 Kernel 目前只在 Run 表中持久化 `running` 和 `promoted`。Output、Evidence
和 Approval 是否齐备由 Promotion Gate 在请求时计算；`hold` 或 `rejected` 只是当前
调用的 `PromotionDecision`，不是已持久化的 Run 状态。其余状态需要 Kandev、
Mattermost 与 Git/CI Adapter 接入后才能获得可靠的状态来源和转换事件。

## 一致性规则与当前覆盖

1. 创建 Run 时冻结 `context_digest`、输入和 Evidence policy。
2. Output 必须声明 `based_on`；M0 对调用方同时提交的内容字节重算 digest，
   尚未从外部制品存储独立取回验证。
3. Evidence 必须绑定 output digest 和产生它的外部事实；M0 已校验调用方提交的
   Evidence 字节 digest、结果绑定和 required kind，但受信 CI 来源认证属于 M3。
4. Approval 必须绑定 Context、Output、Evidence 集合和已认证用户；M0 已校验前三项
   和调用方提供的 provider-qualified Actor，Mattermost 身份认证属于 M2。
5. Promotion 事务内重新比较 current Context 与 result head。
6. 目标是所有外部事件按来源 ID 幂等接收；M0 只对成功 Promotion 保存幂等
   command receipt，通用 inbox 尚未实现。
7. M0 会在 Promotion 同一事务写入唯一 outbox 记录；dispatcher、重试和
   `dispatched_at` 确认尚未实现。
8. 目标是外部系统失败不回滚已经提交的权威事实，并通过重试恢复投影；该行为需在
   Adapter 和 dispatcher 完成后验证。

## 明确禁止

- 以 Mattermost 消息是否存在判断流程是否完成；
- 以 Kandev `done` 直接写入 `PROMOTED`；
- 接受 Agent 自报的布尔值作为可信 CI Evidence；
- 在 Adapter 中绕过 Kernel 更新数据库；
- 用可变文件路径代替内容 digest；
- 策划更新后让旧候选静默覆盖 current 结果。
