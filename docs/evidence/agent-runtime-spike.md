# CodeAlta 式自研 Agent Runtime 决策实验

> 日期：2026-07-31
>
> 性质：headless、确定性、仅本机的 P0 决策实验
> 结论状态：P0 实现、故障注入、真实本地 CLI 与确定性基准均已完成

## 1. 要回答的问题

本实验不尝试在一个迭代里重写 CodeAlta、Pi 或 Kandev。它只回答一个更窄、可以
用代码和数据验收的问题：GameStudioFlow 是否值得拥有一个自研的 Agent Runtime
内核，以及这个内核应该替代 Kandev、复用 Pi，还是只作为新的可审计执行后端。

P0 固定以下边界：

- TypeScript、Node.js 24、Apple Silicon Mac；
- 不连接 Mattermost，不调用真实模型，不接 OAuth；
- 每个 Run 只有一个外部 prompt/turn；同一 turn 内允许多次 provider/tool 循环；
- 只有跟踪文件读取、跟踪文本搜索和单次精确文本替换，没有 shell；
- 输出只能进入 Candidate/CAS/Context Kernel，不执行 Approval 或 Promotion；
- Kandev/Codex 仍是默认真实执行路径，本实验不会切换该默认流量。

## 2. 决策门槛

只有同时满足下面条件，P0 才能支持继续投入自研 Runtime：

1. 本地实现可以生成非空、可复验的 Candidate；
2. `prepare -> bind -> start` 顺序不能被绕过；
3. stop 最多接受一次，响应丢失后只读对账，不盲目重发；
4. Session 必须收敛到 `STOPPED`、worker 已终止、无 activity、不可 resume；
5. stop 前后连续三次 worktree fingerprint 必须相同；
6. Runtime mutation ledger、宿主机 Git patch 和 CAS manifest 必须一致；
7. 超时、未知工具、路径逃逸、symlink、二进制、新增/删除/重命名文件全部失败关闭；
8. 对照实验能把框架开销与模型质量分开，不用 mock 数据声称模型效果优劣。

任何一项失败都只表示“该实现不能产出 Candidate”，不能通过放宽 Gate 来制造成功。

## 3. 目标结构

```text
Workflow Bridge / CLI
        |
        v
AuditedAgentRuntimePort
        |
        +-- local-agent-sim        TypeScript + SQLite + scripted provider
        +-- pi scripted adapter    Pi Agent Core 的确定性 provider/tool loop
        `-- kandev fixture adapter Kandev mock-agent 的 ACP lifecycle

Candidate Coordinator
        |
        +-- Host Git inspector     权威 patch / status / fingerprint
        +-- Runtime ledger         预期 mutation 与 journal receipt
        +-- Local CAS              patch / ledger / journal / manifest
        `-- Context Kernel         Run binding + immutable Output
```

`AuditedAgentRuntimePort` 是 Runtime 中立边界。它不把某个厂商 CLI 当作安全边界，
也不允许 Runtime 自报“完成”直接变成 Candidate。Runtime 只拥有 Session、turn、
provider/tool lifecycle 和执行 journal；Git、CAS、Run/Output 与 Promotion 仍由
GameStudioFlow 控制。

## 4. Candidate 封存协议

正常路径如下：

1. `prepare` 创建一个尚未运行的 Session，返回固定 job/session/execution/turn、
   worktree、base commit 和 runtime attestation；
2. Bridge 将这些身份绑定到冻结 Run；
3. `start` 仅能对已绑定的预备执行调用一次；
4. Runtime 完成脚本化 provider/tool loop，Bridge 回读完整 journal 和变更 ledger；
5. Bridge 读取宿主机 Git，要求 runtime 记录与实际 tracked-file 修改一一对应；
6. 取得 fingerprint A，发送一次 conditional `stop(force:true)`；
7. 只读轮询直到 `STOPPED`、worker `TERMINATED`、activity 为零、`resumable=false`；
8. 取得 fingerprint B、C，要求 `A = B = C`；
9. patch、ledger、journal receipt 和中立 manifest 写入 CAS；
10. Kernel execution 进入 `CANDIDATE_READY`，记录一个 Output；流程在这里结束。

异常路径若 turn 仍可能运行，可以发送 turn cancel；已经结束的正常 turn 不发送 cancel。

## 5. P0 工具面

| 工具 | 允许范围 | 关键拒绝条件 |
|---|---|---|
| `list_tracked_files` | `git ls-files` 得到的文件 | Git 不可读、返回路径不规范 |
| `read_tracked_file` | 单个 UTF-8 跟踪文件 | 绝对路径、`..`、`.git`、symlink、binary |
| `search_tracked_text` | 跟踪文本文件中的字面量 | 空查询、预算超限、非跟踪文件 |
| `replace_exact_text` | 一个文件中恰好一次匹配 | 0 次或多次匹配、新文件、删除、重命名、binary |

P0 不提供 shell、任意进程、网络、MCP、外部 hook、环境变量透传或 workspace 外读写。

### 5.1 运行实验 CLI

`workspace-root` 必须预先存在；source 是其 clean Git 子目录，worktree 是尚不存在的
严格子路径。`control-root` 也必须预先存在、位于 workspace 和系统临时目录之外；
两个 SQLite 文件与 CAS artifacts 必须放在它里面。CLI 会在任何 mkdir 或
`git worktree add` 前完成全部路径/realpath/symlink 校验。

```bash
npm run local-agent:slice -- \
  --repo /absolute/agent-root/repositories/example \
  --worktree /absolute/agent-root/worktrees/run-001 \
  --workspace-root /absolute/agent-root \
  --control-root /absolute/private-bridge-control \
  --kernel-db /absolute/private-bridge-control/local-kernel.sqlite \
  --runtime-db /absolute/private-bridge-control/local-runtime.sqlite \
  --artifacts /absolute/private-bridge-control/artifacts \
  --scenario edit \
  --edit-path tracked.txt \
  --old-text before \
  --new-text after
```

输出是 `local_agent_run_launched` 和 `local_agent_outcome_recorded` 两行 JSON；
`candidate:true` 只表示严格 Candidate 已写入 Kernel/CAS，始终伴随
`promotion_attempted:false`。CLI 不自动删除 worktree。纯文本验证改用
`--scenario text` 并移除三个 edit 参数。

## 6. 对照基线（已验证）

为了避免只读 README 作结论，本机在 ARM64 隔离环境中复现了三个上游的可构建部分：

| 路径 | 固定 revision | 本机结果 | 解释边界 |
|---|---|---|---|
| CodeAlta | [`d605e4e`](https://github.com/CodeAlta/CodeAlta/commit/d605e4e2eb901afbccb242284bcf992030c3afde) | Core 构建通过；筛选的 Runtime/Session/Tools/Journal 测试 133/133 通过；CLI `0.19.6` 可运行 | 证明其自研结构可运行，不代表已复刻全部能力 |
| Pi | [`c13ffe1`](https://github.com/earendil-works/pi/commit/c13ffe1877c3a47ce9f2fc98d9880447d64a0e87) | `ai` 与 `agent` 构建通过；240 通过、1 跳过 | 证明 Agent Core 可作为库嵌入，不含 GameStudioFlow Candidate Gate |
| Kandev | [`2f84e8f`](https://github.com/kdlbs/kandev/commit/2f84e8f3b1849e0361bc18911492fe806bbb14ce)；当前部署固定 [`5b2cd59`](https://github.com/kdlbs/kandev/commit/5b2cd5954566fddf3ae1136f9a8ec2d12bc81324) | 上游包含可复现的 ACP `mock-agent`；当前 Mac 原生 Kandev/Codex 路径已经产生过 byte-verified Candidate | Kandev 是当前基准路径；mock-agent 只用于协议/生命周期开销，不代表模型质量 |

当前仓库在本实验前的回归基线：Kandev Adapter 37/37、Workflow Bridge 216/216。

## 7. 基准方法

基准固定两个确定性 workload：

- `text`：一个外部 prompt，provider 返回最终文本，不改 worktree；
- `edit`：一个外部 prompt，经过 tool call 对一个已跟踪 UTF-8 文件执行唯一精确替换。

每个 adapter 的 text/edit 各执行 10 个 fresh-process cold 样本和同一进程中的 30 个
warm Session；provider/prompt-error fault path 各执行 5 次。进程内 lifecycle 只记录
`prepare`、`turn`、`stop/close` 和 `total`。另外记录 cold process wall，但它包含模块
加载、harness、fixture 准备和 teardown，只作本路径诊断，不能跨 adapter 排名。

严格 Candidate coordinator、Kernel/CAS seal 不在三路径性能计时内，而由集成测试和
真实 CLI 单独验收。未知工具、路径逃逸、symlink、二进制、重复替换、deadline、
stop receipt 丢失、额外 turn、stop 后 mutation 和 Runtime/Host Git 不一致也属于
单元/集成故障注入，不应误写成每种场景都运行 5 次性能样本。

冻结结果写入同目录的 `agent-runtime-benchmark.json`。本表不是三个完整候选系统的
横向性能排名：Local 测完整本地审计 Runtime 生命周期；Pi 测进程内 Agent Core
循环；Kandev 测 mock-agent ACP 会话循环。功能范围、停止语义、持久化和文件工具
均不等价，因此不计算跨路径倍率，也不据此比较模型质量或决定替换关系。

统计使用 nearest-rank；cold `n=10` 和 fault `n=5` 的 p95 实际就是最大样本，warm
样本也非独立进程。RSS 只在边界采样，Kandev 合计 RSS 可能重复共享页；进程数不含
瞬时 Git 子进程，Worker Thread 也不是独立进程。代码行数和制品大小只描述各 harness
选择的 scope inventory，不能直接推导长期维护成本。

## 8. 工作量口径

下面是决策用工程量，不是交付承诺；范围包含测试、可观测性和失败恢复，而不仅是能跑的
happy path。

| 方案 | 可决策原型 | 单一真实 provider 可用 | 生产化 |
|---|---:|---:|---:|
| CodeAlta 式自研 | 9–15 人周（严格三路径 spike） | 累计 14–30，人周 PERT 约 21 | 累计 55–115，PERT 约 80 |
| Pi Agent Core 嵌入 | 6–14 人周，PERT 约 9 | 包含在原型到生产过渡 | 24–52，PERT 约 35 |
| Kandev + ACP 加固 | 已有路径 | 12–30 人周，PERT 约 20 | 多 Agent/多 provider 20–45，PERT 约 30 |

自研方案的主要成本不在模型 HTTP 请求，而在凭据生命周期、流式协议差异、tool
authorization、可恢复 journal、并发/取消、sandbox、升级兼容和长期 provider 测试矩阵。

## 9. 最终结果

### 9.1 功能验收

P0 已通过，而不是停留在接口草图：

- `agent-runtime` 契约测试 5/5、`local-agent-runtime` 测试 16/16、Bridge 本地
  coordinator/CLI 边界测试 12/12；仓库全量为 336/336，typecheck 与 build 均通过；
- 真实实验 CLI 的 edit Run 产生非空 `gamestudioflow/agent-candidate@2`，text Run
  只产生 `agent_response`；两者都明确记录 `promotion_attempted:false`。加固后的最终
  edit Run 输出 digest 为
  `sha256:233a3517afb109c6224a78259a11c0e20878479b0dc76aa53511d77309a444b0`；
  最终 text Run 输出 digest 为
  `sha256:78ef8c02099641b8b52baccfca544cceeb6f5e3a41376c2601e691e22b84dc92`，
  且 `candidate:false`；
- 正常封存只发一次 stop；stop 响应丢失后依靠权威读取成功收敛，不发第二次；
- 额外 turn、ledger/Git 不一致和 stop 期间迟到写入均使 Output 保持为 0；
- Runtime 额外覆盖 provider error、deadline、stale revision、重启不恢复、未决 mutation
  intent、intent 后并发写入、路径逃逸、symlink、binary、重复替换和 ledger 外部漂移；
- CLI 在任何目录或 worktree 副作用前验证 workspace/control 边界；attestation 工具、
  schema、runtime/provider/artifact 必须精确命中 allowlist；CAS 保存可离线重算
  outcome fingerprint 的脱敏 preimage、完整 journal receipt 和 canonical attestation。

这证明“CodeAlta 式自研严格 Candidate 内核”在当前 TypeScript/Mac 技术栈上可行。
它没有证明真实 provider、凭据、OAuth、生产 sandbox、并发恢复和升级兼容已经解决。

### 9.2 冻结观测值

以下来自 2026-07-31 Apple M4 / Node 24 的 255 个确定性样本。单位均为 ms；数字只
描述表中列出的 harness scope，不计算跨行倍率。

| Harness scope | Warm text lifecycle p50 / p95 | Warm edit lifecycle p50 / p95 | Cold text process wall p50 / p95 | Cold edit process wall p50 / p95 |
|---|---:|---:|---:|---:|
| Local：审计契约 + SQLite + Worker + Git/ledger + irreversible stop | 77.49 / 84.00 | 121.93 / 127.95 | 249.36 / 269.79 | 295.36 / 298.10 |
| Pi：进程内 Agent Core + 内存 scripted tool | 0.01 / 0.34 | 0.06 / 0.52 | 128.64 / 138.09 | 129.84 / 132.36 |
| Kandev：mock-agent ACP session loop only | 0.27 / 0.46 | 0.30 / 0.60 | 59.50 / 63.77 | 62.72 / 77.67 |

Pi 没有 stop 生命周期，Kandev `session/close` 也不等价于 Local 的不可恢复 worker
终止；展示中的 `0` 状态字节对 Pi/Kandev 表示未测，而不是零成本。三条 fault path
各 5/5 被 harness 识别，但它们分别位于 Runtime、Agent Core stream 和 ACP prompt
层，延迟没有共同语义。完整原始样本、revision、scope digest 和限制见
[冻结 JSON](agent-runtime-benchmark.json)。

代码 inventory 同样只说明纳入范围：Local contract/runtime 为 4,839 行非空 TS，
Pi `ai+agent` 为 28,444 行，Kandev mock-agent 为 3,401 行 Go；三者范围不同，不能
从这些数字直接推导总体维护成本。

### 9.3 决策

**当前选择：保留 Kandev + ACP 为默认真实执行链路，同时保留自研 Runtime 中立端口
和 `local-agent-sim` 作为 P1 shadow/reference；不在 P0 直接复刻 CodeAlta 或移除
Kandev。**

理由是：Local 已证明 GameStudioFlow 可以拥有比 Kandev 更明确的 journal、mutation
ledger 和 stop receipt 契约，但它尚未承担真实 provider 与生产 sandbox；现有性能
数据又因 scope 不同，不能支持“谁更快所以替换谁”。Kandev 已经在本机通过真实
Codex/Seatbelt Candidate，是当前唯一完成真实模型闭环的路径。

下一步最小投入应是实现一个 **Pi-backed `AuditedAgentRuntimePort` adapter**，复用
Pi 的 provider/tool loop，同时继续由 GameStudioFlow 持有 Git broker、ledger、CAS
和 Candidate Gate。它比继续扩写 provider 协议更快验证真实多模型接入，也不会把
Pi 的内存结果直接当作可信 Candidate。完成一个真实 provider 的凭据、流式、取消、
sandbox、崩溃恢复和 shadow-run 对照后，再决定是否把自研路径提升为可选后端。

若目标只是近期稳定使用 Mattermost + Codex，继续加固 Kandev adapter 的 restricted
mode、teardown receipt 与版本 attestation，投入/风险都低于完整自研替换。
