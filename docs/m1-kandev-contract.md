# M1：Kandev 适配契约

## 审计锚点

M1 不是按旧文档猜测接口，而是以 Kandev 源码为准：

- 仓库：`https://github.com/kdlbs/kandev`
- 审计 commit：`5b2cd5954566fddf3ae1136f9a8ec2d12bc81324`
- 源码描述：`v0.82.0-54-g5b2cd595`
- 当前 npm release：`kandev@0.82.0`

Kandev 的 WebSocket API 是内部、未版本化协议。GameStudioFlow 因此只依赖
M1 明确列出的窄接口，对响应做运行时结构校验；缺字段或未知状态必须失败关闭，
不能推测兼容。

精确审计 commit 包含 M1 判定静默状态所需的 `foreground_activity` 和
`active_subagent_count`。`v0.82.0` release 不含这些字段，且早于下文所述的
多用户授权修复，因此不能替代这个 pin 运行 M1 候选收集。

同一 commit 的中性 Task 隐藏 prompt 在 Kandev `prompts.Get` 执行
`TrimSpace`、并把动态 Task/Session ID 归一化为占位符后的摘要固定为：

```text
sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485
```

Bridge 校验完整隐藏字节和可见冻结 prompt 的拼接，而不是只查关键词。升级 Kandev
时必须重新审计并显式更新摘要。

Kandev 继续作为独立 AGPL-3.0 服务运行。本仓库没有复制、链接或修改它的源码，
两者只通过 HTTP/WebSocket 通信。

## 所需接口

### HTTP

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/v1/agents` | 已保存的 Agent profile |
| `GET /api/v1/agent-models/:agent` | ACP 探测状态、模型和模式 |
| `GET /api/v1/agent-profiles/:id/mcp-config` | profile 外部 MCP 配置 |
| `GET /api/v1/executor-profiles` | 操作者发现 worktree executor profile |
| `GET /api/v1/repositories/:id` | 回读权威 Repository |
| `GET /api/v1/repositories/:id/scripts` | 证明无 Repository script |
| `GET /api/v1/workflows/:id/snapshot` 与 steps | 证明 Workflow/step 中性 |
| `POST /api/v1/tasks` | 创建携带冻结 Run metadata 的 Task |
| `GET /api/v1/tasks/:id` | 回读权威 Task 与 metadata |
| `GET /api/v1/tasks/:id/sessions` | 证明 Task 只有绑定 Session |
| `GET /api/v1/task-sessions/:id` | 回读权威 Session 快照 |
| `GET /api/v1/task-sessions/:id/messages` | 断线后对账消息 |
| `GET /api/v1/task-sessions/:id/turns` | 断线后对账 turn |

`GET /api/v1/executor-profiles` 目前用于启动 CLI 前的显式配置；Coordinator
不会根据名称静默选择 profile。其余表中接口由 Adapter 直接调用。

启用 Kandev auth 时，HTTP 使用 `Authorization: Bearer <PAT>`。Token 只来自
`KANDEV_TOKEN`，不得放在 URL、日志、Task metadata 或错误响应中。
`KANDEV_AGENT_PROFILE_ID` 必须显式配置为经审计的非 auto-approve、
非 full-access Codex profile；`/readyz` 与 M1 CLI 强制使用同一 ID，CLI 显式
传入其他 `--profile-id` 会在连接 Kandev 前被拒绝。

### WebSocket

连接地址为 `/ws`；启用 auth 时使用 Kandev 支持的 `?token=<PAT>`。消息 envelope：

```json
{
  "id": "client-correlation-id",
  "type": "request",
  "action": "session.launch",
  "payload": {},
  "timestamp": "optional"
}
```

响应可能乱序，Adapter 必须按 `id` 关联。Notification 没有稳定 ID、sequence、
ack 或 replay，所以它只能作为 invalidation hint，不能作为审计事实。

M1 使用的动作：

| Action | 方向 | 说明 |
| --- | --- | --- |
| `task.subscribe` | 请求 | 接收 Task 变化 |
| `session.subscribe` | 请求 | 接收 Session/turn/message 变化 |
| `session.launch` | 请求 | `prepare` 创建 worktree；`start_created` 启动已绑定 Session |
| `agent.cancel` | 请求 | 仅在当前 turn 仍可能运行的 deadline/人工取消路径中使用 |
| `permission.respond` | 请求 | 转发人已选择的一次权限选项 |
| `session.stop` | 请求 | 终止 Session；正常候选封存只发送一次 |
| `task.session.status` | 请求 | stop 后只读确认 Session 状态与 `is_agent_running` |
| `session.cumulative_diff` | 请求 | 从 executor 拉回候选 Diff |
| `session.turn.completed` | 通知 | 触发 Session REST 回读 |
| `session.state_changed` | 通知 | 触发 Session REST 回读 |
| `session.activity_changed` | 通知 | 触发 Session REST 回读 |

断线重连后必须重新订阅，并通过 REST 回读状态、消息和 turn。仅看到
`session.turn.completed`、Task `REVIEW/COMPLETED` 或 Agent 文本中的 “done”
都不能直接产生权威状态。Coordinator 默认每秒做一次 REST 对账，因此漏掉
WebSocket notification 只会增加延迟，不会丢失状态转换。

## 能力协商

M1 首个别名为 `codex`，解析到 Kandev agent type `codex-acp`。可执行的最低条件：

1. `/api/v1/agents` 中恰好找到显式选择的 profile；
2. profile 为 structured ACP，而不是 CLI passthrough；
3. `/api/v1/agent-models/codex-acp` capability probe 为 `ok`；
4. 操作者显式提供 `exec-worktree` 与非空 executor profile ID；
5. WebSocket 能建立连接，所有 HTTP/WS 响应通过结构校验；
6. Session 回读包含必需的 `active_subagent_count` 和权威 worktree 身份；
   `foreground_activity` 存在时也必须通过结构校验；
7. `task.session.status` 必须返回匹配的 Task/Session ID、受支持的 Session state
   和布尔型 `is_agent_running`。

Adapter 对消息 author/type、Session/turn 状态、Diff/file status、响应字段集合和
完整小写 Git OID 使用闭集校验；新增或未知值不会被自动映射成“安全默认值”。
Profile 必须关闭 passthrough/auto-approve，不能有 config option、启用的 CLI
flag、环境变量、command prefix 或外部 MCP server。这里的“无 MCP server”只指
profile 配置，不会移除 Kandev 在 Task 模式中注入的内建 MCP，详见“当前安全
边界”。

模型和模式按探测结果声明，Adapter 不把一个 Agent 的能力套用到另一个 Agent。
M1 不依赖 resume 完成当前切片；未来加入 resume 时必须独立验证 ACP
`load_session` 和 Kandev 的 Session 恢复语义。

### ACP bridge 供应链边界

精确 pin Kandev 源码还不足以固定实际 Agent runtime。审计 commit 通过
`npx --yes --prefer-offline @agentclientprotocol/codex-acp` 启动 ACP bridge，
没有包版本约束；当前 Session/runtime DTO 也没有让 Coordinator 保存并验证该包的
版本和制品 digest。实机观察到的 bridge 是 `1.1.7`，这只是运行记录，不是
attestation。

因此生产 Agent Host 必须先锁定 ACP bridge 精确版本与制品 digest，Kandev 还需
在 prepare/start/reconcile 回读中暴露这份身份，并由 Kernel 与 model/mode 一起
冻结。在此之前，即使 Kandev commit、profile 和 Codex model 均匹配，M1 仍只能
视为非生产安全基础。

## Run 绑定

Kandev Task metadata 必须携带：

```json
{
  "gamestudioflow": {
    "protocol_version": "1.0",
    "proposal_id": "PROP-...",
    "run_id": "run_...",
    "context_revision": 7,
    "context_digest": "sha256:..."
  }
}
```

Bridge 持久化 `run_id ↔ task_id ↔ session_id`，并再次保存冻结的 Context
revision/digest。每次权威回读都要求该 Task 恰好只有这个 Session。Session 是
稳定身份；Kandev resume 可能更换 `agent_execution_id`，所以 M1 不执行 resume，
并要求首次绑定的 execution ID 后续保持一致。新 Session 启动后必须恰好有一个
匹配 Task/Session 的 turn 和一个初始 user message；
Coordinator 原子固定 target turn ID、完整 raw prompt digest 与 runtime snapshot
digest，后续三者任一漂移都失败关闭。

Raw prompt 必须是单个前置 `<kandev-system>` block、两个换行和精确的可见冻结
prompt；隐藏 block 的 Task/Session ID 以及上述审计模板摘要都必须匹配。Turn
runtime snapshot 的 model/mode 必须等于冻结 profile，Session 不能有 runtime
override。Provider 默认 option 可以存在，但每个 option ID 必须唯一且等于同 ID
的 write-once baseline；未知、缺失或后来变化均被拒绝。

M1 CLI 只接受 `executor_id=exec-worktree` 和显式 executor profile ID。首次权威
Session 回读必须提供非空 worktree path、branch 和 repository ID；worktree path
不得等于传入的源仓库路径。缺失或不一致时先尽力 cancel/stop，再拒绝绑定。
候选收集会对该 path 做 `realpath` 并直接运行宿主机 Git；因此 Bridge/CLI 与
Kandev executor 必须共享同一文件系统和同一绝对路径。source 和 prepare 后的
worktree 都必须是 `AGENT_WORKSPACE_ROOT` 的严格子目录、准确 Git top-level、
无 symlink 别名且起始 clean；worktree HEAD 还必须等于冻结 base commit。这些
检查在 `start_created` 之前完成。Bridge 使用 host-owned 临时 Git metadata、
且该 metadata 必须位于与 `AGENT_WORKSPACE_ROOT`、host temporary directory 均
不重叠的 `BRIDGE_CONTROL_ROOT`；支持的 Compose 拓扑把它放在 Agent 看不到的
私有 volume。Bridge 安全复制 linked worktree 的真实 index，拒绝 unmerged
entries；启动前的 clean gate 还要求其 tree 等于 HEAD。候选阶段把 index digest
纳入封存指纹，再从 HEAD 重建 content index，配合空
attributes source 和只读 object alternate 执行状态与补丁检查；它不加载
repository-local Git config/attributes，避免 Agent 控制的 fsmonitor、filter、
textconv 或 external diff 在 Bridge 权限下执行。该 M1 快照采用 raw-byte
语义，拒绝 staged-but-uncommitted 新文件，并暂不支持依赖 Git LFS/clean
filter 的 worktree；HEAD 或真实 index 中出现 gitlink/submodule 也直接拒绝，
不得用 `--ignore-submodules` 隐藏候选字节。

外部事件通过 SQLite inbox 幂等接收。同一个事件键和相同 payload 是重放；同键
不同 payload 是协议冲突。较旧的 `source_updated_at` 可以留作审计，但不得让
execution 状态倒退。

## 候选与 Promotion Gate

启动后立即回读一次，之后默认每秒轮询；WebSocket 事件只会提前触发同一对账。
每次候选判定流程：

1. 并行回读 Session、turn 列表与最多 100 条 message；
2. message 页仍有后续内容时失败关闭，因为不能证明没有未决动作；
3. 再次证明 Task 只有一个 Session，并确认固定 target turn、raw prompt 和
   runtime snapshot 仍属于该绑定；
4. Session 必须处于 `WAITING_FOR_INPUT`；`COMPLETED` 不作为可封存候选。
   target turn 必须满足 `completedAt > startedAt`，且不存在未完成 turn；
5. `active_subagent_count` 必须为零，`foreground_activity` 不能是
   `generating` 或 `background`；
6. target turn 上不能有未解决的 `permission_request` 或
   `clarification_request`，也不能出现任何结构化的 Kandev 内建
   `*_kandev` 工具调用；
7. 满足以上条件后 execution 才可进入 `CANDIDATE_READY`。Coordinator 在请求
   `session.cumulative_diff` 前后各回读一次权威视图和本地 Git 指纹；
8. Kandev Diff 的 `ready:false`、`success:false`、错误、空内容、未知字段/
   status、非法 OID、`truncated_files_count > 0`、任一 `diff_skip_reason`
   都失败关闭；其 base/HEAD 必须分别匹配冻结 base 和本地 HEAD；
9. Bridge 先在隔离 Git view 中复制并检查真实 worktree index，以
   `git ls-files --unmerged` 拒绝冲突；再用从 HEAD 重建的 content index 执行
   `git status --porcelain=v1 -z --untracked-files=all`，拒绝未跟踪文件，并以
   `git diff --no-ext-diff --no-textconv --binary --full-index <base> --`
   生成权威 raw-byte patch。M1 的新增文件必须先 commit；仅 stage 或
   `git add -N` 仍按 untracked 拒绝；
10. 记录前不再取消已经完成的 turn；只发送一次 `session.stop(force:true)`，
    随后只读轮询，直到权威 Session 与 `task.session.status` 均为 `CANCELLED`、
    `is_agent_running=false`、无活动 subagent/foreground，且连续两次本地 Git
    指纹相同；stop 响应丢失时也不得盲目发送第二次；
11. host Git patch、Kandev Diff 快照和 Candidate manifest 写入本地内容寻址存储
    （CAS），manifest 通过 Kernel `recordOutputOnce` 绑定到原 Run，并保存 seal
    receipt。

Coordinator 使用的 Kernel port 故意不暴露 `promote()`。Kandev 完成后，Proposal
的 current result 仍不变化；只有独立的 Evidence、Approval 与显式 Promotion
命令满足 Gate 后才能晋级。

成功收集后的预期组合是：远端 Session 为 `CANCELLED`，Kernel execution 仍为
`CANDIDATE_READY` 并持有 Output/seal receipt。后续 reconcile 只在 receipt、远端
终态、prompt/runtime/turn 和 worktree 指纹仍一致时接受它。未来 Promotion
入口必须紧邻 Gate 调用 `verifyPromotionFreshness`。

这个“seal”不是不可逆进程封印：Bridge 会要求 `task.session.status` 的当前
Kandev liveness probe 返回 `is_agent_running=false`，但固定版本可能在异步 runtime
teardown 完成前就返回该值；持有同一 PAT 的操作者也仍可能在之后
resume/spawn/mutate。部署方必须把它视为可信单操作者约束，直到 upstream 提供
可等待的 teardown receipt、受限模式和不可恢复/不可再启动的终态。

## 权限与澄清

`WAITING_FOR_INPUT` 同时可能表示 Agent 已空闲、正在等待权限或正在等待澄清，不能
单独当作完成信号。Adapter 提供窄的 `respondPermission(sessionId, pendingId,
optionId)`，但不在 Coordinator 中自动调用：

- 人必须先从已持久化的 `permission_request` 明确选择一次选项；
- Adapter 原样转发 opaque `pending_id` 和 `option_id`，不按文案猜测“允许”；
- 请求固定携带 `cancelled:false`、`rejected:false`；
- 该 upstream 操作会消费 pending request，传输结果未知时不能自动重试；必须先
  回读 message 状态再由人决定。

Kandev 处理响应后可能保留 `requests_input:true`。Adapter 因而先按严格生命周期
status 判断：已完成/批准/拒绝等终态优先于这个陈旧布尔值；未知 status 仍失败
关闭，而不是猜测请求是否已解决。

澄清请求在 M1 仍是阻塞状态；本切片没有自动回答机制。

## 当前安全边界

审计 pin 的 Kandev Task mode 会向 Agent 注册 29 个内建 MCP 工具。除了
`create_task_kandev`、`spawn_session_kandev`、`message_task_kandev` 和
`stop_task_kandev`，还包括可跨 Task 的 plan/walkthrough/review、当前 Task 的
repository/workspace 变更、interaction、step completion，以及可能引入未冻结
控制面上下文的 list/get。Profile MCP 配置为空不会移除这套 surface。
Coordinator 不维护容易漏项的 mutation denylist，而是从
`metadata.normalized.generic.name`、tool metadata 和 MCP permission
`action_details` 检测工具身份。Pinned backend 的真实持久化 shape 还会把 MCP
调用写成 `tool_execute`，以 `metadata.title`/`content` 保存
`mcp.kandev.*_kandev`，同时错误归一化为空 `shell_exec`；这些字段也会被拒绝，
任何无法证明具有非空 repository-local command 的空 shell record 同样失败关闭。
模糊的 `metadata.tool_name` 不能单独构成身份凭据；缺少结构化 non-empty generic
identity 的 opaque `tool_call` 也会失败关闭。
检测发生在调用产生副作用之后，不能可靠撤销已经发生的控制面变更。可见冻结
prompt 也明确要求 Agent 不调用任何 `*_kandev` 工具；这是降低触发概率的指令，
不是能力隔离。

因此当前实现只能用于 Kandev 私网/loopback、同一 PAT 下的可信单用户控制面。
该操作者必须承诺不在本 Run 内使用任何内建 Kandev 工具，也不能在候选封存后手动
resume/spawn/mutate。面向不可信 Agent 或多用户生产部署需要 upstream 提供
restricted M1 task mode：在执行前删除跨 Task/Session 编排能力，并提供可证明
executor 已退出且 Session 不可恢复的终态。事后拒绝 Output 只是失败关闭，不是
完整能力隔离。

## Timeout 与取消

Kandev 当前没有可供 Bridge 依赖的全 Run deadline。Bridge 自己设置 deadline；
到期或手动取消时先回读权威 turn/activity：只有 turn 确实可能仍在运行时才发送
`agent.cancel`；随后最多发送一次 `session.stop(force:true)`，最后只读回读并投影
终态。已完成或没有 active turn 的 Session 不发送 cancel，避免固定 Kandev 创建
额外空 turn。

服务启动时，Supervisor 在 HTTP listener 之前列出所有非终态 Kandev execution：
缺失或已过期的持久 deadline 会被取消；未到期 execution 会重新订阅、按秒
reconcile，并在 `CANDIDATE_READY` 时从 Kernel 重建 RunEnvelope 继续收集。原绝对
deadline 不会因重启延长。单个 Run 的订阅恢复失败不会中止整个启动恢复：
Supervisor 会重新建立控制连接、权威回读活动状态，仅在 Agent 活动时取消 turn，
再执行 force-stop 收敛，并继续处理后续 Run；后台清理失败会在本进程内重试。

Supervisor 只在启动快照中接管已有 execution，不会周期扫描并接管另一个仍在运行
的 `m1:slice` 后来创建的 Run；当前没有持久 ownership lease，双重 collector
可能竞争封存。Compose 内优先使用同一容器的 `m1:slice:prod`；若 CLI 异常退出，
重启 Bridge 容器触发一次 startup adoption。未来在线 handoff 需要显式注册/lease。

任何网络超时只说明结果未知。对已经绑定 Session 的 `start_created` 未知结果，
Bridge 会在完整 95 秒审计窗口内重复 connect/cancel/force-stop，并在结束时要求
唯一 Session 已 `CANCELLED` 且静默。以下 crash/unknown-result 边界仍未闭合：

- `POST /api/v1/tasks` 结果未知时不能按同一 Run 自动找回 Task；
- `prepare` 的短时间发现窗口结束后，后台迟到的 Session 可能没有持久 cleanup
  intent；
- 进程可能在本地决定清理之后、向 Kandev 发出 stop 之前崩溃。

这些情况下不得盲目重试创建。操作者必须先按 Task metadata 中的 `run_id` 对账；
生产化还需要持久化 pre-bind operation/cleanup intent、ownership lease 和独立
Task sweeper。当前清理重试 intent 也只在内存中，Bridge 再次崩溃会丢失。

## v0.82.0 安全限制

`kandev@0.82.0` 除了缺少 M1 必需的 live activity 字段，还在发布后由 upstream
commit
`c3d235b83bdfad7f740779c9a2e567abca6061b8` 才补上多处按用户隔离的
Session/API/WebSocket 权限检查。因而：

- `v0.82.0` 不能通过当前 Adapter 的候选判定，缺字段时抛出兼容性错误并失败关闭；
- 若只为源码对照或探索性探针启动 `v0.82.0`，必须仅绑定 loopback，并视为单可信
  用户环境；
- 不得把 v0.82.0 的写接口直接暴露到多用户网络；
- 当前 M1 使用精确审计 commit 构建；未来升级必须选择同时包含所需 DTO 字段和
  授权修复的正式 release，或重新审计并 pin 一个精确 commit；
- 即使 Kandev 开启 auth，Bridge 仍必须保存自己的 Run/Context 绑定与 Gate。

## 已知 Diff 上限

Kandev 的 cumulative diff 当前有文件数、单文件和总大小预算；超限文件会携带
`diff_skip_reason`，结果也可能包含 `truncated_files_count`。M1 不接受不完整
Diff 作为佐证。Kandev 当前还会漏掉未跟踪文件，所以 Bridge 以宿主机 Git patch
作为候选权威字节并直接拒绝 untracked；这不是允许忽略 Kandev Diff 的理由，两份
视图都必须通过绑定与完整性检查。未来若需大型二进制/美术资产，应让 Candidate
manifest 引用外部内容摘要，而不是提高 WebSocket 内存上限。

## 当前实机验证边界

2026-07-30，精确 pin 的 Kandev 已在 M4 Mac 上由原生非特权进程运行，Codex 使用
Seatbelt sandbox，Mattermost/Bridge 使用 Docker Desktop。真实切片完成 Task、唯一
Session、独立 worktree、base commit、raw prompt/runtime/turn 绑定、代码修改、
测试、一次 stop 后只读收敛和 Candidate 收集；两次 Run 均进入
`CANDIDATE_READY`，Kernel 保存了两个 `bytes_verified=1` 的非空 Output。

这达到私有单 Agent 的功能验证标准，并证明 Mac 不是 sandbox、网络或同路径挂载的
阻塞项。它仍不是生产隔离证明：固定 Kandev 的内建工具能力、无版本 ACP 启动、
异步 teardown 和可再次 resume 的 Session 等限制仍然存在。较早的 2026-07-28
Linux 嵌套 VM 失败关闭记录保留在
[M1 Runtime Probe](evidence/m1-runtime-probe.md)，但其中“需要 Linux Host 才能完成”
的环境结论已被本次 Mac 验证取代。
