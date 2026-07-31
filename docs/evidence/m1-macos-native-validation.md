# M1 Apple Silicon Mac 原生验证

日期：2026-07-30

## 结论

GameStudioFlow 的 M1 单 Agent 切片已在 M4、16 GB Mac 上完整跑通，不需要 Linux
VM 或云主机。Kandev 与 Codex 在 macOS 主机原生运行，Codex 使用 Seatbelt sandbox；
Mattermost、PostgreSQL 和 Workflow Bridge 运行在 Docker Desktop。真实 Agent 在独立
worktree 中修改代码、执行测试，Bridge 在不放宽 single-turn Gate 的前提下封存了
非空 Candidate。

该结论适用于可信单用户私有验证，不是多用户生产就绪声明。

## 被测拓扑

```text
Docker Desktop (Apple Virtualization Framework + Rosetta)
├─ Mattermost 11.7.7, linux/amd64, 127.0.0.1:8065
├─ PostgreSQL 17, arm64, container network only
└─ workflow-bridge, arm64, 127.0.0.1:8787

macOS host
├─ Kandev 5b2cd5954566fddf3ae1136f9a8ec2d12bc81324, 127.0.0.1:38429
├─ Codex 0.145.0, Seatbelt sandbox
└─ <AGENT_WORKSPACE_ROOT>
   ├─ repositories/
   └─ kandev-home/tasks/
```

Bridge 通过 `host.docker.internal:38429` 访问 Kandev；source 与 tasks 以完全相同的
绝对路径只读挂载进 Bridge。Kandev 数据库、master key、Codex 凭据和其他目录没有
挂载给 Bridge。

## 历史代码路径验收 Run（统一 Agent Turn 改造前）

以下结果是直接 mention 曾被固定路由为 Coding Run 时完成的真实验收。保留这些
状态和计数用于证明 Mac/Seatbelt、Kandev、同路径挂载与严格 Candidate Gate，
但它不证明后续“文本回复 / Candidate”统一 Agent Turn 已验收：

- 当时入口：Mattermost 中发送 leading `@gamestudioflow-agent` 加非空自然语言，旧
  Bridge 行为直接创建 Coding Run；没有生成 Draft、确认/取消按钮或第二次交互；
- Kernel execution：`CANDIDATE_READY`；
- Kandev Session：`CANCELLED`，Agent 不再运行；
- turn：恰好一个 pinned turn，且已完成；
- Candidate：2 个修改文件，38 行新增，非空 binary-capable Git patch；
- Agent 内测试：5/5 通过；
- Kernel Output：`bytes_verified=1`；
- Candidate manifest 与 host Git patch 均通过内容摘要校验；具体本机标识和摘要不写入
  公共仓库；
- Promotion：未自动执行。

该消息以源 Mattermost `post_id` 作为启动 receipt 和 Run binding 的幂等身份；UI
依次显示 `已排队`、`starting`、`running` 和 `candidate_ready` 线程回帖。源仓库保持
clean，修改只存在于 Kandev worktree。独立复跑该 worktree 的 `npm test` 仍为 5/5
通过。

同一环境另有两个更早的 `CANDIDATE_READY`、`bytes_verified=1` Output，因此当前
持久 Kernel 共保留三次成功的 Mac Candidate。

Agent 内测试结果是 Candidate 的运行观察，不是可信 CI Evidence。当前还没有 CI
ingress，所以即使记录人工 Approval，Promotion 的预期结果仍是 `HOLD`。

## 统一 Agent Turn 待实测验收

文档和实现目标已经改为由同一个 Kandev/Codex Agent Turn 决定直接回答或执行仓库
任务，Bridge 只按权威结果分类。以下项目尚未在本节记录实机结果；在真实 Mattermost
验证完成前，不得填写虚构的状态或计数，也不得把本机 Run/Session/message 标识写入
公共仓库：

- [ ] 发送 `@gamestudioflow-agent 你是什么模型`，确认请求直接进入真实 Codex Turn，
  不经过 Bridge 的问答/编码意图分类，也不出现 Draft 或确认按钮；
- [ ] 回读目标 Session/turn/message，证明 Thread 中的答案来自目标 Codex turn 的
  权威最终 Agent 文本；
- [ ] 证明该问答 Turn 的 worktree 无修改、Candidate 数量为 0；随后调用
  `candidate/approve/promote`，确认不会创建 Approval、Promotion 或 Git 副作用；
- [ ] 发送真实代码修改请求，确认同一入口产生经现有 M1 Gate 验证的非空 Candidate，
  single-turn、Diff、seal、测试和不自动 Promotion 约束均未放宽；
- [ ] 重放相同 Mattermost `post_id`，确认复用原 Turn/Run，不第二次调用 Codex；
- [ ] 记录两次验收的脱敏状态、worktree 校验结果和必要计数，并明确区分文本结果与
  Candidate 结果；具体 Run/Session/turn/message ID 留在本地审计存储。

## 统一改造后的 Candidate 路径回归

统一 outcome 实现完成后，使用与部署相同的 Workflow Bridge 生产镜像重新执行一次
`m1:slice:prod`。这次回归只证明严格代码路径未被文本回答分支削弱，不替代上面的
Mattermost 直接 mention 验收：

- Run、Session、Output 与 Candidate manifest 均完成一致性校验；具体本机标识和摘要
  不写入公共仓库；
- 独立 worktree 中仍为 2 个修改文件、38 行新增；复跑测试 5/5 通过；
- Session 经 stop-once 封存，Candidate 记录成功；未记录可信 CI Evidence，Promotion
  按预期保持 `HOLD`，原因是 `evidence_failed_or_missing`；
- 回归结束后 Workflow Bridge 重新启动，`/readyz` 的 configuration、ContextKernel、
  Kandev、Codex profile 与 Mattermost 检查全部为 `ok`。

## 封存协议验证

正常 Candidate 封存不再对已经结束的 turn 调用 `agent.cancel`。每次封存只发送一次
`session.stop(force:true)`；如果响应丢失，Bridge 只读回读权威状态，不发送第二次
stop。只有同时满足以下条件才写入 Output：

1. Session 为 `CANCELLED`；
2. `is_agent_running=false`，且没有 foreground/subagent/pending action；
3. turn 集合仍严格等于唯一 pinned turn；
4. 连续两次 worktree fingerprint 相同；
5. host Git patch、Kandev Diff、frozen Context/Run 和 runtime provenance 全部匹配。

这解决了固定 Kandev 在 idle Session 上收到 cancel 时创建空 turn、继而触发
single-turn Gate 的兼容问题。异常 deadline/人工取消路径仍会先读权威 activity，
仅在 Agent 确实可能运行时 cancel turn，然后 force-stop 并回读收敛。

## 仍然存在的生产边界

- 固定 Kandev 的 Task mode 仍注册内建 MCP 工具；Bridge 是事后失败关闭，不是执行前
  的完整 capability removal；
- `session.stop` 和 `is_agent_running=false` 不是不可恢复的 teardown receipt；持有
  PAT 的操作者仍可能再次 resume/spawn/mutate；
- Kandev 通过无版本 `npx` 启动 ACP bridge，缺少运行制品 attestation；
- 默认 Mattermost mention 入口不再使用 action callback；私有 Compose action
  ingress、精确内部连接 allowlist 和 HMAC 仅为行为变更前已创建的 Draft 卡片保留
  兼容，仍没有跨主机 mTLS/service identity；
- SQLite transport 只支持单 Bridge 实例，尚无跨进程 ownership lease；
- 没有可信 CI ingress，因此 Promotion 保持 `HOLD`。

Mac 的普通 sandbox 由 Codex 内建 Seatbelt 提供；Linux 可用
`workspace-write`/bubblewrap 路径做可移植性验证。两种平台都不能用 full access 或
auto-approve 代替安全配置。参见 [Codex sandbox 文档](https://learn.chatgpt.com/docs/sandboxing)。
