# GameStudioFlow

GameStudioFlow 是一个面向游戏研发全流程的开源编排层。它把策划上下文、人员协作、AI Agent 执行、代码与测试证据串成一条可追溯的工作链。

## 愿景

GameStudioFlow 的愿景是最大化地释放人的创造力。它希望把重复的流程、上下文搬运、证据整理和执行协调交给可靠的系统，让创作者把更多精力放在想象、判断、表达和打磨真正重要的游戏体验上。

项目当前处于早期搭建阶段，目标不是重做聊天系统或 Agent Runtime，而是提供一个小而可靠的 `workflow-bridge`：

当前交付级别是 **Kandev + ACP Private Preview**：真实 Codex/Seatbelt 链路已在
可信单用户、loopback 部署中验证；它不是多用户生产就绪声明。

```text
Mattermost Topic / Thread
          │
          ▼
GameStudioFlow workflow-bridge
  Context · Run · Evidence · Approval · Promotion
          │
          ▼
       Kandev
  Codex via ACP（当前验证）
  其他 Agent（后续适配）
          │
          ▼
       Git / CI
```

## 核心原则

- 一个策划项拥有稳定的 `proposal_id`，讨论、执行和产物都引用它。
- Context revision 一经发布即不可修改；Agent Run 在启动时冻结输入。
- Agent 的完成状态只代表生成了候选结果，不代表结果已被采纳。
- Output、Evidence 和 Approval 必须绑定同一个候选版本；Evidence 来源可信度和审批者身份由后续 Adapter 验证。
- Promotion 前重新检查当前 Context；过期结果的请求返回 `HOLD`，不能覆盖新版本。
- Mattermost 和 Kandev 保存工作视图，GameStudioFlow 保存流程事实，Git/CI 保存代码与验证事实。

详细边界见 [架构说明](docs/architecture.md) 和 [状态所有权](docs/state-ownership.md)。

## 仓库范围

当前仓库按以下边界组织：

```text
apps/
  workflow-bridge/                 可部署的编排服务
    src/
      application/agent-runs/      Runtime 中立契约与共享 CAS/Git/workspace 规则
      application/conversations/   频道索引、Attention policy 与冻结会话快照
      features/mattermost/         Mattermost ingress、命令、回帖与持久化
      integrations/kandev/         Kandev 执行策略、封存、恢复与 readiness
      integrations/local-agent/    严格本地 Runtime 实验接入
      cli/                          显式验证入口
packages/
  protocol/                        跨系统协议与 JSON Schema
  context-kernel/                  Context、Evidence、Promotion Gate
  agent-runtime/                   严格审计 Runtime 契约（实验）
  local-agent-runtime/             SQLite/Worker 确定性参考实现（实验）
  kandev-adapter/                  Kandev HTTP/WebSocket 与 wire 校验
benchmarks/                         Runtime 对照与故障夹具
deploy/                             本地与单机部署配置
docs/                               架构、路线和运维文档
examples/                           可运行的游戏研发工作流示例
```

Bridge 测试位于 `apps/workflow-bridge/test/`，各 package 测试位于自身的
`test/`；不存在顶层 `tests/`、`mattermost-adapter` 或 `git-adapter` package。
Bridge 使用两层 Runtime 边界：应用层的中立执行契约统一 Mattermost、Kandev 与
Local coordinator 的交互；底层 `AuditedAgentRuntimePort` 仍保留完整 journal、
mutation ledger、attestation 和不可逆停止证明，只允许真实满足这些保证的 Runtime
实现。Kandev 不伪造这些严格能力，其专属 fail-closed 状态机位于
`integrations/kandev/`。

Mattermost 和 Kandev 是独立部署的外部服务。本项目不会复制、vendor 或链接它们的源码；集成通过 HTTP、WebSocket、Webhook 等公开接口完成。

## 第一阶段目标闭环

第一版只验证一条真实路径：

1. 在 Mattermost Topic 中创建 Proposal。
2. 发布不可变 Context revision。
3. 通过 Kandev 启动一个真实 Agent。
4. 收集输出、Git patch/commit 和测试 Evidence。
5. 修改 Context，验证旧 Run 无法 Promotion。
6. 对当前候选执行人工审批与原子 Promotion。

Private Preview 当前由 Mattermost Conversation Snapshot 冻结 Run/Context 并保存绑定；
独立 Topic ↔ Proposal 策划版本流仍是后续能力，不能从上述目标流程推断为已经实现。

M0 的 Context Kernel 已完成首个可运行版本。M1 已实现 Kandev Adapter、执行投影、
原始 prompt/runtime/turn 冻结、宿主机 Git 候选补丁、恢复监督器和 fail-closed
Gate，并有自动化覆盖。2026-07-30 已在 Apple Silicon Mac 上以原生 Kandev、
Codex Seatbelt sandbox 和 Docker Desktop Bridge 完成真实代码修改，并封存两个
`bytes_verified=1` 的非空 Candidate；这满足私有单 Agent 的功能验证，不代表
多用户生产边界已经闭合。实机证据和剩余信任边界见
[M1 Mac 原生验证](docs/evidence/m1-macos-native-validation.md)、
[历史 Linux VM Runtime Probe](docs/evidence/m1-runtime-probe.md) 与
[M1 Kandev 契约](docs/m1-kandev-contract.md)。

Raft 的 Agent 成员模型、消息唤醒/读取、Runtime Driver 与记忆分层研究见
[Raft Agent 原生协作架构深度解析](docs/evidence/raft-agent-architecture-analysis.html)；
该页面来自对官方发布包的静态审计，不是原始 TypeScript 源码审阅，也不是本项目的
运行依赖。GameStudioFlow 从中吸收的 Channel-aware 设计与安全取舍见
[Conversation Agent 架构](docs/conversation-agent-architecture.md)。

仓库另含一个不接真实模型、不接 Mattermost 的 CodeAlta 式自研 Runtime P0。
它已经验证 Runtime 中立契约、受限工具、可恢复 journal 和严格 Candidate 封存，
用于判断长期自研成本，不替换当前 Kandev/Codex 默认链路。实现与 Pi、Kandev ACP
夹具的冻结对照见[决策报告](docs/evidence/agent-runtime-spike.md)和
[浏览器架构图](docs/evidence/agent-runtime-spike.html)。

## Channel-aware Agent

Mattermost Agent 的频道可见性、消息投递、唤醒和模型上下文是四个独立阶段：

```text
allowed channel messages
        → metadata-only index
        → mention / 24h thread lease
        → immutable conversation snapshot
        → frozen Context + Kandev Run
```

普通消息只更新按 Agent 隔离的 metadata index，不直接调用模型；该索引只保存 ID、修订、
游标和正文 digest，不保存环境消息正文。编码 Agent 被授权 mention 或租约内 Thread 回复
唤醒时，Bridge 才使用该 Bot 的频道成员权限拉取有限历史，把正文冻结为内容寻址
Snapshot，并将其摘要绑定到 Run。新 Channel-aware Run 的 Bridge SQLite 行不再保存触发
`title`/`instruction`；升级前的 legacy 行原样保留，Bridge 的 Agent response/outbox 和
Kandev Task/Session 中的冻结 Prompt 仍会形成独立持久副本。因此不能把“metadata-only”
理解为系统全局不留正文。
Mattermost Token 不会进入 Snapshot、Kandev、日志或 Context。

Bridge 会在启动和 readiness 探测时验证 Bot membership 与 allowlist。增量 REST `since`
达到不可分页的 1000 条上限时，返回内容只按历史元数据隔离索引，不唤醒 Agent、不推进
cursor，且 `/readyz` 返回 503。WebSocket `seq` 缺口或断线会形成 sticky continuity gap；
Bridge 分开检查事件的 received 与 durable-applied 序列，解析或 handler 失败也会 sticky
degrade；普通重连不会自动恢复 ready，因为 REST 无法证明断线期间旧 Post 的编辑或删除
没有遗漏。正文 revision 使用 `edit_at`/`delete_at`，回复计数等 bookkeeping 导致的
`update_at` 变化不会单独使 Candidate stale。运行期间的每个 wake 都保存精确 durable
offer；当前 Run 结束后，连续有效 offers 按序合并为下一个 Snapshot 的 mandatory
`requests`，cutoff 取覆盖全部请求的最大 `(create_at, post_id)`，Prompt 保持 offer 顺序。
只有接收回帖成功后才精确 commit-through 最后一个 offer，较新的消息失败时不会跳过更早
的有效 wake。Run binding 的 `conversation_consumed_through_sequence` 另行记录已绑定/模型
已消费水位，Thread drain 用它过滤重复执行；它不能代替只有 Mattermost 远端 Post ID
确认后才推进的 Conversation committed cursor。

编码 Agent 继续使用现有 Kandev/Codex 单 Turn、隔离 worktree 和 Candidate Gate。
总结 Agent 已实现无凭据且固定关闭的 Bot descriptor/config、严格
`@summary summarize` channel/thread scope parser、默认每日 18:00
`Asia/Singapore` 的确定性 next-run 计算、cursor/分段原语和不持有 timer、WebSocket 或
Runtime 的 disabled scheduler。它没有 Summary Token、WebSocket、真实定时任务、
Thread-close wake 或模型调用，状态保持 `disabled_pending_hard_read_only`：固定 Kandev
尚不能在 Prompt 前以 fail-closed
方式证明 hard read-only、无 MCP、无工具写入，因此不能把手动或无人值守摘要描述为可用。
编码 Snapshot 在 capture 时登记 90 天，并在 Run 进入终态时续期。已登记的新 namespaced
Conversation CAS 按对应 7/90 天 class 清理；旧 root fallback 只读兼容，缺少 reference proof
时 GC 仅 deferred 该对象并保留可能与 Candidate 共享的 blob/live registry，不阻塞同批
其他 namespaced 对象删除。删除失败会在 SQLite 持久化失败次数、最近尝试和下次尝试时间，
按 2 小时指数退避至 24 小时上限；未到重试时间的隔离项在默认 100 条批次截断前即被排除，
重启后也不会反复占满批次。详细数据模型、24 小时 Thread 参与租约、Snapshot 边界、
保留策略和启用门槛见
[Conversation Agent 架构](docs/conversation-agent-architecture.md)，可视化总览见
[Mattermost × Kandev 架构图](docs/mattermost-kandev-architecture.html)。

## 开发

要求 Node.js 24+。安装并验证当前仓库：

```bash
npm install
npm run check
npm run build
```

可选的 `benchmark:agent-runtime` 需要显式提供已构建的 Pi 与 Kandev checkout 路径；
它运行 10 次 cold、30 次 warm 的确定性 text/edit workload
和 5 次 fault fixture；它不调用模型，也不能用于比较 Codex、Claude 或 Kimi 的质量。
完整命令见 [Benchmark 说明](benchmarks/agent-runtime-spike/README.md)。

测试覆盖协议与 Schema、Context Kernel 事务、Kandev 契约、Bridge
协调器、候选制品和失败关闭路径；测试数量由测试运行器输出，不在文档中维护一个
容易过期的副本。

本地 Compose 入口和环境变量见 [deploy/README.md](deploy/README.md)。Bridge
服务开放健康与就绪端点；就绪检查会实际打开 Context Kernel 并探测 Kandev 的
Codex 能力。独立的 `m1:slice` CLI 会创建 Kandev Task/Session，强制使用
`exec-worktree`，回读权威 Session/turn/message，并由 Bridge 所在宿主机直接用
Git 生成完整补丁和 Candidate manifest。这要求 Bridge/CLI 能以同一路径读取
Kandev worktree；source repository 与 worktree 都必须位于同一个窄的
`AGENT_WORKSPACE_ROOT` 中。Compose 只把 source subtree 与 Kandev 固定的
`<KANDEV_HOME_DIR>/tasks` subtree 稀疏只读挂载给 Bridge，不暴露 Kandev
database、master key 或 Agent 凭据。Bridge 使用容器私有 control volume 中的
Git metadata 读取 raw-byte 状态与补丁，安全检查真实 index conflict，且不执行
仓库配置的 filter、fsmonitor、textconv 或外部 diff。
它不会启用 auto-approve 或 full access，也不会自动 Promotion。Mattermost Bot、
认证审批和回复 outbox 已进入 M2 最小闭环；可信 CI Evidence ingress 仍属于后续
里程碑，因此当前 Promotion 的预期结果是 `HOLD`。

Mattermost 中，授权用户在消息任意位置 mention 编码 Bot，都会立即启动一个仓库绑定、
沙箱受限的 Kandev/Codex Agent Turn，不再创建 Draft 或等待按钮确认。显式 mention
会为所在 Thread 建立 24 小时参与租约；租约内授权用户的后续 Thread 回复无需再次
mention。Bridge 不预判它是问答还是编码：Codex 可以直接给出最终文本，或在隔离
worktree 中执行任务；只有
经权威 Session/turn/message 与 Git 检查确认存在非空修改时，结果才进入现有
Candidate Gate。纯文本结果直接回到原 Thread，不生成 Candidate。确定性
`run/status/cancel/candidate/approve/promote` 命令保持不变，其中显式 `run` 继续采用
严格的代码 Candidate 契约。旧版本已经发出的 Draft 卡片仍可通过兼容 action 端点
完成一次确认或取消，但系统不会再生成新卡片。

提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

GameStudioFlow 自研代码使用 [MIT License](LICENSE)。

Mattermost、Kandev、Agent CLI、模型服务及其他外部组件分别受其自身许可证或服务条款约束。它们不是 GameStudioFlow 的组成代码，详见 [许可边界](docs/licensing.md) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。

## English summary

GameStudioFlow is an open-source orchestration layer for end-to-end game development. It preserves immutable context across planning, AI-agent execution, code, tests, review, and promotion.

The project owns the workflow protocol and promotion gate. Mattermost remains the collaboration surface, Kandev remains the external agent runtime, and Git/CI remains the source of code and verification evidence. Neither Mattermost nor Kandev source code is vendored into this repository.

The M0 kernel implements immutable context, frozen runs, digest/binding checks,
external-execution projections, idempotent external-event ingestion, and
atomic promotion. The M1 safety foundation pins the raw Kandev prompt, runtime,
turn, worktree, and host-generated Git patch and adds restart recovery. The
current increment adds a canonical source/worktree boundary and isolates host
Git inspection from repository-controlled helpers. An Apple Silicon Mac has
completed code-changing slices with native Codex Seatbelt and byte-verified
Candidates; Linux `workspace-write` is now a portability target, not a cloud or
deployment prerequisite. Mattermost authenticated Approval and reply outbox are
part of the M2 minimum loop. The channel-aware increment separates visibility,
delivery, wake-up policy, and frozen model context: ordinary channel messages
only update an ambient-body-free metadata index, while an authorized mention or
active thread lease creates an immutable, content-addressed conversation
snapshot. Trigger instructions, replies, and Kandev prompts remain separately
persisted only in declared boundaries: new channel-aware Bridge run rows omit
trigger title/instruction, legacy rows remain unchanged, and agent responses,
outbox messages, and the frozen Kandev Task/Session prompt can remain.
Bot membership is checked explicitly. Received and durably applied WebSocket
sequences are tracked separately; gaps, disconnects, parse failures, handler
failures, or the non-pageable 1000-row REST limit make conversation readiness
fail closed. Content freshness uses `edit_at`/`delete_at`, not reply bookkeeping
changes to `update_at`, and exact durable wake offers prevent a later failure from
skipping an earlier valid wake. Consecutive valid offers are frozen as mandatory,
ordered snapshot requests under the maximum `(create_at, post_id)` cutoff; the
prompt keeps that order and a successful acknowledgement commits through the last
exact offer. A run binding separately records the highest model-consumed offer;
thread draining uses it to avoid re-execution, but only a confirmed remote post
advances the Conversation committed cursor. The Summary descriptor, strict scope parser, deterministic
next-run calculation, and no-I/O disabled scheduler exist, but there is no
Summary WebSocket, timer, thread-close wake, publishing path, or model invocation. The runtime
remains disabled until hard read-only, no-MCP execution can be proven before
prompting. Coding snapshots are registered for 90 days at capture and renewed
when their run reaches a terminal state. Registered namespaced Conversation blobs follow
their 7/90-day retention class; legacy root fallbacks remain read-only and are
preserved with a live registry when no reference proof excludes Candidate sharing,
without blocking other expired namespaced objects in the same sweep. Deletion
failures persist their count, last attempt, and next attempt in SQLite, with
exponential retry from two hours up to a 24-hour cap. Quarantined entries that are
not yet due are excluded before the default 100-row batch limit, including after a
restart.
The remaining production boundaries include
trusted CI provenance, restricted Kandev Task MCP capability, irreversible
teardown, runtime attestation, and multi-instance ownership leases.

GameStudioFlow is licensed under MIT. External services and tools retain their own licenses and terms.
