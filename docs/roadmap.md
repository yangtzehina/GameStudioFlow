# 开发路线

路线以可运行切片为单位，不以组件数量为目标。

## M0：协议与 Context Kernel

状态：**已完成首个可运行版本**。

- 定义 ContextRef、RunEnvelope、OutputEnvelope、Evidence 和 PromotionDecision。
- 使用 SQLite 实现不可变 revision、冻结 Run、Promotion 命令幂等 receipt、
  原子 Promotion 和同事务 outbox 记录。
- 删除实验原型中的所有 `unsafe...ForAblation` 接口。
- 覆盖正常、过期、重复、缺少 Evidence、审批失效和重启恢复测试。

完成标准：不连接 Mattermost/Kandev，也能通过 Contract 测试证明旧 Context 的结果无法晋级。

当前证据：

- Draft 2020-12 JSON Schema 与协议摘要测试；
- SQLite Kernel 的事务、重启和并发测试；
- 覆盖 stale context、缺失 Evidence、审批重绑定、幂等、single-winner CAS、
  result drift、数据库重开和 promoted Run 不可变；
- 生产 Kernel 没有消融实验中的安全绕过参数。

当前仍保留的边界：

- 权威 Run 只持久化 `running` 和 `promoted`；M1 的 Agent 生命周期是独立
  execution projection，不与 Promotion decision 混为一谈；
- Kernel 会重算 Output/Evidence 字节 digest 并校验绑定，但尚未认证 Evidence
  是否真的来自受信 CI；
- Approval 绑定 provider-qualified Actor，但尚未验证其是否来自 Mattermost
  认证会话；
- Promotion 事务会写入唯一 outbox 记录，但尚无 dispatcher、重试或投递确认。

## M1：Kandev + 单 Agent

状态：**私有单 Agent 的真实代码修改和非空 Candidate 已验证；生产安全完成标准
尚未达到**。

已实现：

- 独立 `@gamestudioflow/kandev-adapter`，以精确审计 commit
  `5b2cd5954566fddf3ae1136f9a8ec2d12bc81324` 为契约锚点；
- `codex → codex-acp` 能力协商以及严格的 HTTP/WS 枚举、字段、Git OID、Diff
  结构校验；
- Task、唯一 Session、目标 turn、原始隐藏 prompt、runtime snapshot、
  `exec-worktree`、Run 和冻结 Context digest 的持久绑定；
- Agent/profile/MCP、executor、Workflow、Repository 与 Task 控制面摘要及持续
  回读；
- 外部事件 inbox 幂等、旧快照不回滚、持久绝对 deadline，以及服务启动时对已
  绑定 execution 的重新订阅、持续轮询/候选收集和超时取消；
- 每秒 REST 权威对账，WebSocket 只作提示；缺字段、消息分页不完整、未决权限/
  澄清、活动子 Agent、额外 turn/message、空或截断 Diff 均失败关闭；
- Bridge 直接检查共享 worktree 的 Git status，以冻结 base 生成 binary patch，
  拒绝未跟踪文件和冲突；Kandev cumulative Diff 仅作为佐证；
- 记录 Output 前只发送一次 `session.stop(force:true)`，不取消已结束 turn；随后
  只读确认远端 `CANCELLED`、`is_agent_running=false`、静默状态和连续 Git
  指纹，并保存 seal receipt；
- Coordinator 端口不暴露 `promote()`，候选不会自动晋级；
- 人工权限响应只转发已持久化消息中的 opaque ID，不自动选择、不盲重试。
- `AGENT_WORKSPACE_ROOT` 现在是强制真实路径边界。source 与 prepare 后的 worktree
  必须是该目录的严格子目录、准确 Git top-level、无 symlink 别名、起始 clean，
  且 worktree HEAD 必须等于冻结 base commit，验证完成后才能 `start_created`；
- host Git 候选读取改用 Bridge 私有 control volume 中的隔离 metadata；它先
  复制真实 worktree index、拒绝 unmerged entries；启动 clean gate 要求其 tree
  等于 HEAD，候选封存则把 index digest 纳入指纹。随后从 HEAD 重建 content
  index；raw-byte 读取不执行仓库配置的
  fsmonitor/filter/textconv/external diff；M1 暂时拒绝 staged-but-uncommitted
  新文件、gitlink/submodule 与 Git LFS/filter worktree。

实机结果：

- 2026-07-30 在 M4 Mac 上以原生 Kandev、Codex Seatbelt sandbox、Docker Desktop
  Bridge 和同绝对路径只读挂载完整跑通；两次 Run 均进入 `CANDIDATE_READY`，Kernel
  保存了两个 `bytes_verified=1` 的非空 Output/CAS Candidate；
- Candidate 封存不再对已完成 turn 发送 `agent.cancel`，每次只发送一次
  `session.stop(force:true)` 并只读等待收敛，single-turn Gate 保持不放宽；
- 这证明 Mac 原生适合本机私有验证，无需为单 Agent 验证购买云服务；它不消除后述
  upstream 和多用户生产边界；
- 2026-07-28 的三次 Linux 嵌套 VM 探针属于较早的失败关闭证据：
  - 精确 pin 的 Kandev 已成功构建，Codex ACP capability probe 成功；
  - 三次真实尝试均创建了 Task/Session，并验证独立 worktree、base commit、原始
    prompt 与 runtime/turn 绑定；
  - 一次停在权限请求，证明未决权限不会被误判为 Candidate；
  - 一次在人工仅转发已检查的 `allow_once` 后，所有命令仍在 Codex 建立
    bubblewrap/user-namespace/host-proxy sandbox 前失败；Kernel 失败关闭且没有
    Output；
  - 提交前默认 prompt 探针又以 `c7cc…` hidden-prompt pin 完成两阶段启动并停在
    `create_task_plan_kandev` 权限请求；deadline 后远端 Session 与 Kernel 均
    `CANCELLED`，Output 为 0。该探针发现的漏项随后已改为拒绝全部结构化
    `*_kandev` 调用，并在可见冻结 prompt 中明确禁用；
  - 该旧 VM 的 `/proc` 与 user namespace 受限，无法建立正常 Linux sandbox；其
    source/worktree 保持干净且 Output 为 0。该环境结论不再代表当前 Mac 验证结果。

仍需解决：

- 持续回归已验证的 Mac Seatbelt 路径，并以 Linux `workspace-write` 作为可移植性
  验证；两者都必须覆盖真实修改、Agent sandbox 内测试和候选收集，不得用 full
  access/auto-approve 代替；
- Bridge/CLI 与 Kandev executor 必须共享同路径 worktree。精确 pin 将其固定在
  `<KANDEV_HOME_DIR>/tasks`；Compose 只稀疏只读挂载 source 与该 tasks subtree，
  不暴露 Kandev `data/`、master key、Agent 凭据或无关仓库。未来跨主机执行
  需要独立 worker API、制品传输和 ownership lease；
- Kandev Task mode 仍注册 29 个内建 MCP 工具。空 profile MCP 不能移除它们；
  其中既有跨 Task 操作、plan/walkthrough/review 和 repository/workspace 写入，
  也有会引入未冻结控制面上下文的读取。Bridge 拒绝所有持久化 `*_kandev`
  调用记录，覆盖 pinned backend 实际的 `tool_execute` title/content shape，
  无法证明 repository-local 的空 shell record 也失败关闭；但事后检测不能撤销
  已发生的副作用，需要 upstream restricted M1 mode，或者暂时接受同一 PAT 下
  的可信单用户控制面；
- `session.stop` 异步受理后，Bridge 会等待 `task.session.status` 报告
  `is_agent_running=false`；固定 Kandev 可能在 runtime teardown 完成前返回该值，
  因而仍需要 upstream teardown receipt。当前 seal 不是不可逆锁，持 receipt 后
  必须禁止同一操作者 resume/spawn/mutate，并在 Promotion 前调用 freshness 校验；
- 精确 Kandev 源码 pin 仍通过无版本 `npx` 启动
  `@agentclientprotocol/codex-acp`；当前 Run 没有 attestation 它的实际包版本或
  制品 digest。生产 Agent Host 必须锁包，upstream 还需暴露可冻结回读的版本/
  digest；
- unknown `start_created` 已有 95 秒停止 fence；Task 创建结果未知、延迟
  `prepare` 和“已决定清理但尚未发出 stop”时崩溃仍缺少持久 cleanup intent；
- Supervisor 只在 Bridge 启动时接管已存在 execution；没有 ownership lease 时
  不会周期性接管另一进程新建的 Run。异常退出的 Compose CLI 需要重启 Bridge
  触发恢复；单个订阅恢复失败会隔离到该 Run、重新连接并重试 cleanup，不阻塞
  后续 Run，在线 handoff/lease 仍待实现。

详见 [M1 Mac 原生验证](evidence/m1-macos-native-validation.md)、
[历史 Linux VM Runtime Probe](evidence/m1-runtime-probe.md) 和
[M1 Kandev 契约](m1-kandev-contract.md)。

功能标准“真实 Agent 修改示例仓库并产生可追溯候选”已达到。生产安全标准仍为：
可证明执行能力在调用前已被限制、候选封存后不可再变，且 Kandev `done` 不会绕过
Gate；当前 upstream restricted mode/teardown receipt 尚未满足这一部分。

## M1.5：Agent Runtime 决策实验

状态：**P0 已实现并完成确定性实测；不切换默认后端**。

- 新增 Runtime 中立的 `AuditedAgentRuntimePort`，把 Session/turn、journal、mutation
  ledger、attestation、conditional stop 和不可恢复终态变成可校验契约；
- 新增仅本机实验用的 TypeScript `local-agent-sim`：SQLite journal、单 Session
  actor、真实 Worker Thread、scripted provider 和不含 shell 的 tracked-file broker；
- 新增严格协调路径：`prepare -> Kernel bind/pin -> start`，Runtime ledger、宿主机
  Git 与 CAS 三方对账，stop 只接受一次，连续稳定指纹后才能输出
  `gamestudioflow/agent-candidate@2`；纯文本只记录回复，不生成 Candidate；
- 用相同的确定性 text/edit/fault workload 对照本地 Runtime、Pi Agent Core 和固定
  Kandev ACP mock-agent。该数据只衡量控制循环与审计成本，不衡量模型质量，也不把
  Kandev mock-agent 当成完整 Kandev；
- P0 的结果支持保留中立端口和本地 reference runtime，但不足以替换已经跑通真实
  Codex/Seatbelt 的 Kandev。下一决策点应是把一个真实 provider（优先 Pi-backed
  adapter 或 Codex）接入同一端口并做 shadow run，再评估凭据、sandbox 与恢复成本。

设计、冻结基准、代码规模和工作量估算见
[自研 Runtime 决策报告](evidence/agent-runtime-spike.md)；浏览器版见
[交互式架构与对比](evidence/agent-runtime-spike.html)。

## M2：Mattermost 协作闭环

- 已实现独立 Bot、频道修订元数据索引与线程回帖，不开发自定义前端。
- 已实现确定性 `run/status/cancel/candidate/approve/promote/stop`；任意位置 mention
  与 24 小时 Thread 租约内回复经过 allowlist、冻结 Conversation Snapshot 和仓库
  路由后启动独立的 Kandev/Codex Agent Turn，不生成新 Draft 或确认按钮；
- Agent Turn 的有效结果按权威事实分流：最终文本且 worktree 无修改时回帖且不生成
  Candidate；经验证存在非空 Git Diff 时进入现有严格 Candidate Gate。显式 `run`
  继续要求代码 Candidate；无有效文本或无法证明安全收敛时失败关闭；
- 已持久化 metadata-only 修订、agent/channel 与 offered/committed cursor、Thread
  lease、`post_id` inbox 幂等、Thread ↔ Run 绑定、legacy Draft 与回复 outbox；
  正文仅在唤醒时进入有保留期限的 CAS Snapshot。
- 签名 action 端点、配置和 Draft 表仅为旧部署已经创建的卡片保留兼容，不属于默认
  新请求流程；
- 已显示 Run 状态与 Candidate digest，并使用已认证 Mattermost 用户执行 Approval。
- Promotion 只调用 Kernel Gate，不执行 Git 副作用；M3 的可信 CI Evidence 接入前
  正常结果保持 `HOLD`。
- 待完成：Summary Host Utility 的强制 hard read-only/no-MCP 证明、通用 Topic ↔
  Proposal 策划版本流、完整 Diff/Evidence 展示、多人端到端验收、多实例 transport
  ownership lease，以及可选 Slash Command。

完成标准仍为：两个人可以只通过 Mattermost 完成创建、执行、审查、策划更新和
Promotion。当前实现是可运行的 M2 最小闭环，尚未宣称达到完整完成标准。

## M3：Git/CI Evidence

- 将 commit、测试、构建和 PR 状态转换为验证过的 Evidence。
- 校验 webhook 签名、来源、commit 绑定与重放。
- 实现服务端 Promotion Gate，不依赖开发者本地自律。

完成标准：Agent 自报测试通过无法晋级；只有受信 CI 对当前 commit 的结果可以满足策略。

## M4：多 Agent 兼容矩阵

按能力而不是品牌适配：

| 能力 | 验收内容 |
|---|---|
| discover/install | 可确定版本并诊断缺失依赖 |
| structured events | 输出、工具调用、权限请求可解析 |
| file changes | 改动限制在分配的 worktree |
| cancel/timeout | 终止后状态和进程一致 |
| resume | 支持则恢复；不支持则明确降级 |
| credentials | 不跨 Agent profile 泄漏 |
| context binding | 所有候选都能回绑 Run 与 Context |

依次验证 Codex、Claude Code、Kimi 和 Pi；不承诺所有 Agent 拥有相同能力。

## 后续触发式扩展

只有满足实际触发条件才引入：

- SQLite 写入或 HA 成为瓶颈后迁移 PostgreSQL；
- 大型 PSD、视频和 Build 需要生命周期管理后增加对象/资产存储；
- 工作流跨天补偿和并发规模超出简单状态机后评估专用引擎；
- Slash Command 与消息卡片不足以完成交互后开发 Mattermost Plugin；
- 规范规模与跨项目复用确有需要后评估 OpenSpec 或独立 Context Hub。

## 当前非目标

- 替代 Mattermost、Kandev、Git 或 CI；
- 一开始支持所有游戏引擎和所有 Agent；
- 自动接受 AI 生成结果；
- 构建通用项目管理、资产管理或知识库平台；
- 在尚无负载数据时拆分微服务。
