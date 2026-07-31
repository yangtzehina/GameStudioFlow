# M1 Runtime Probe（历史 Linux 嵌套 VM）

日期：2026-07-28

> 历史记录说明（2026-07-30）：本文保留的是早期 Linux 嵌套 VM 的失败关闭探针，
> 不再代表当前可行性结论。后续在 M4 Mac 上使用原生 Kandev、Codex Seatbelt 和
> Docker Desktop Bridge 已两次生成 `bytes_verified=1` 的非空 Candidate。最新结论
> 见 [M1 Mac 原生验证](m1-macos-native-validation.md)、
> [M1 Kandev 契约](../m1-kandev-contract.md#当前实机验证边界) 与
> [开发路线](../roadmap.md)。

## 结论

截至 2026-07-28，真实 Kandev/Codex 路径已经验证 M1 的两阶段启动、独立 worktree、冻结 Context、
raw prompt/runtime/turn 绑定和失败关闭；“Codex 修改示例仓库、运行测试并生成
非空候选”在该 Linux VM 中仍未完成。当时的 VM 在 Codex 创建嵌套 Linux
bubblewrap/user-namespace/host-proxy sandbox 时失败，而不是 Kandev 能力发现
失败。

三次探针都没有 Output，也没有把 Agent 文本、`WAITING_FOR_INPUT` 或空 Diff
当作成功。全程未启用 auto-approve 或 full access。

## 被测版本与配置

- Kandev 源码 pin：
  `5b2cd5954566fddf3ae1136f9a8ec2d12bc81324`
  (`v0.82.0-54-g5b2cd595`)；
- 中性隐藏 prompt 摘要：
  `sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485`
  （Kandev `TrimSpace` 后，动态 Task/Session ID 归一化）；
- Codex CLI：`0.145.0`，使用本机既有认证；
- 实机观察到 ACP bridge `@agentclientprotocol/codex-acp 1.1.7`；Kandev 当前通过
  无版本的 `npx --yes --prefer-offline @agentclientprotocol/codex-acp` 启动，
  该版本尚未由 Kernel attestation；
- structured `codex-acp` profile：`agent` mode、auto-approve/passthrough
  关闭，无 config option、启用 flag、环境变量、command prefix 或 profile
  外部 MCP；
- `exec-worktree` executor、空 hook/script 的本地 Repository、无 prompt/profile/
  event/auto-advance 的中性 Workflow step；
- Kandev 服务只绑定 loopback。当时的 Linux VM 没有 Docker/Podman/systemd，因此没有
  runtime 验证 Compose。

`kandev@0.82.0` release 缺少本契约需要的 Session live-activity 字段，也早于
upstream 多用户授权修复，不能替代上述 pin。

未记录 PAT、模型凭据、Deploy Key、临时数据库内容或瞬时 Task/Session ID。

## 已验证

### 构建、能力与两阶段绑定

精确 pin 的 Kandev backend 和 `agentctl` 构建成功，`codex-acp` capability probe
返回 `ok`。真实切片随后：

1. 创建携带 `proposal_id`、`run_id`、Context revision/digest 的 Task；
2. 用 `intent=prepare` 创建但不启动 Agent 的 Session/worktree；
3. 回读并校验唯一 Session、真实 worktree path/branch/repository、冻结 base
   commit 和 agent execution ID；
4. 先把这些身份绑定到 Kernel，再用 `start_created` 启动同一 Session；
5. 回读并原子固定唯一 target turn、完整 raw prompt digest 与 runtime snapshot
   digest。

这些 2026-07-28 探针证明当时的 Adapter/Coordinator 可以对真实 Kandev 控制面
建立所需绑定；这组旧 VM 探针本身不证明 Agent 已经成功执行命令。后续 Mac
Seatbelt 实机执行与非空 Candidate 证据见文首链接。

### 三次真实尝试

| 尝试 | 观察 | 失败关闭结果 |
| --- | --- | --- |
| 无人工协助，45 秒 | Session 进入 `WAITING_FOR_INPUT`；固定 turn 上仍有 plan/read 权限请求 | 到期 cancel/stop；Kernel `CANCELLED`，Output 为 0 |
| 人工协助，5 分钟 | 仅转发逐项检查后的 `allow_once` plan/read 选项；Codex 每条本地命令都报 host proxy routing bridge 无法准备 | 没有文件修改或测试结果；候选收集失败，Kernel `FAILED`，Output 为 0 |
| 提交前默认 prompt 探针，无人工协助，45 秒 | 用默认的 `c7cc…` hidden-prompt pin 再次完成 prepare → bind → `start_created`，固定 raw prompt/runtime/turn 后停在 `create_task_plan_kandev` 权限请求 | deadline 触发 cancel/force-stop；远端 Session 与 Kernel 均为 `CANCELLED`，Output 为 0 |

三次结束后 source repository 与 Kandev worktree 都保持干净。第二次的失败发生在
命令真正进入 worktree 之前，不能记为测试执行。

第一条路径验证了 `WAITING_FOR_INPUT` 不能单独表示完成：Coordinator 还要求目标
turn 已完成、无 open turn、无活动 subagent/foreground/background、消息分页完整、
权限/澄清均已解决。第二条路径验证了空/不存在的本地 patch 不会产生 Output。
第三条路径确认最终默认 prompt digest 与真实 Kandev `TrimSpace` prompt 完全一致，
并再次证明未决的内建 Task MCP 权限不会被当成 Candidate。它也暴露了原先只拒绝
四个跨 Task 工具的漏项；随后实现已改为拒绝所有持久化 `*_kandev` 调用，并在
可见冻结 prompt 中明确禁止调用这些工具。这个加固有负面契约测试覆盖，但没有在
该 Linux VM 再做第四次 Agent 探针。

## 截至 2026-07-28 尚未验证的项目与信任边界

- 当时没有成功的 Codex 文件修改、测试、非空 host Git patch、Kandev cumulative
  Diff 或 Candidate manifest 实机样本；这些项目已由后续 Mac 实机验证覆盖；
- 当时没有实机走到候选 seal：cancel/force-stop、远端 `CANCELLED`、连续 worktree
  指纹和 seal receipt 只有自动化覆盖；后续 Mac 验证已经走通正常封存路径；
- Kandev `session.stop` ACK 是异步停止受理，不是权威进程退出证明；
- 精确 pin Kandev 源码并不会 pin 它用 `npx` 解析的 ACP bridge 包；当前
  Coordinator 也没有保存或核验 bridge package 版本/制品 digest。生产化必须让
  Agent Host 锁定包版本，并由 Kandev 暴露可冻结、可回读的版本与摘要；
- Kandev Task mode 仍注册 29 个内建 MCP 工具。Profile MCP 为空不会移除
  跨 Task 操作、plan/walkthrough/review 和 repository/workspace 写入、交互、
  step completion 或控制面读取；Bridge 现在拒绝全部持久化 `*_kandev` 调用
  记录，包括实机数据库中的 `tool_execute` title/content + empty `shell_exec`
  shape，并拒绝无法证明 repository-local 的空 shell record；事后检测仍不能
  撤销已发生的副作用；
- 当前边界只适合 private/loopback、同一 PAT 下的可信单操作者。该操作者不得在
  Run 内使用任何内建 Kandev 工具，也不得在 seal 后 resume/spawn/mutate；
- Bridge 候选收集直接读取 Kandev worktree 并运行 Git。Bridge/CLI 与 executor
  必须共享同一路径文件系统；精确 pin 把 worktree 固定在
  `<KANDEV_HOME_DIR>/tasks`，因此 Compose 仅稀疏只读挂载 source 与该 tasks
  subtree，不暴露 Kandev `data/`、master key 或 Agent 凭据；Bridge 私有 control
  volume 保存 Agent 不可写的隔离 Git metadata；
- startup Supervisor 会恢复启动时已绑定 execution 的订阅、轮询、候选收集和
  绝对 deadline，但不会在运行中周期接管另一个 CLI 新创建的 Run；缺少持久
  ownership lease，异常 CLI 退出后需重启 Bridge 触发 adoption；
- unknown `start_created` 有 95 秒 fence；Task 创建结果未知、迟到的 `prepare`
  和 cleanup-intent 落盘前崩溃仍未闭合；后台 cleanup retry intent 也只在内存；
- 当时没有 CI Evidence、Mattermost 认证审批、Promotion/outbox 投递。当前
  Mattermost 审批与 outbox 已实现，但缺少可信 CI Evidence 时仍按设计 `HOLD`；
  Promotion 不执行 commit、push 或 PR。

因此本文的历史记录只支持“M1 安全基础按预期失败关闭”。2026-07-30 的 Mac
验证已达到可信单用户私有验证标准，但仍不是多用户生产就绪声明。

## 历史 Linux VM 阻塞诊断

Codex 在 Linux 上的普通隔离依赖 bubblewrap、unprivileged user namespace 和当前
运行环境的 host-proxy routing bridge。当时的 VM 已处于外层 sandbox；真实尝试的所有
本地命令都在准备嵌套 bridge/sandbox 时失败。更换 `CODEX_HOME`、清理网络相关
环境变量或移动 cwd 没有改变结果，说明问题不在 fixture、冻结 prompt 或 Kandev
worktree 绑定。

不应以 `agent-full-access` 或 auto-approve 把基础设施限制伪装成 M1 成功；那会
扩大 Agent 对该 Linux VM 的访问范围，并越过本次授权与安全边界。

## 当时计划的下一次验证

当时计划在支持正常 Codex sandbox 的 Host 上执行以下步骤。2026-07-30 的 Mac
Seatbelt 验证已经完成第 1、3～6 步中的功能路径；其余生产加固仍有效：

1. 在 Linux 可移植性回归中用最小 Codex `workspace-write` 命令验证 bubblewrap、
   user namespace 与 host-proxy bridge；这不再是 Mac 可用性的前置条件；
2. 锁定 ACP bridge 精确版本和制品 digest，验证 Kandev 实际启动的就是该制品，
   并把 attestation 固定进 Run；
3. 私网运行精确 pin 的 Kandev，并为 Bridge 以相同绝对路径稀疏只读挂载 source
   与 `<KANDEV_HOME_DIR>/tasks`；不要整体挂载 Kandev home、无关仓库或凭据；
4. 保持 structured profile、auto-approve/full access 关闭，以及中性 Workflow/
   无 hook Repository；
5. 不批准任何 `*_kandev` 调用；如果出现其他权限请求，由人从持久化 message
   选择一次 opaque option；
6. 验证代码修改、fixture tests、非空 host Git patch、Kandev Diff、CAS manifest、
   远端 sealed `CANCELLED` 与 Kernel `CANDIDATE_READY`/Output；
7. seal 后禁止任何 resume/spawn/mutate，并在 Gate 前调用 Promotion freshness
   校验；
8. 验证缺少可信 CI Evidence/Approval 时 Gate 仍返回 `HOLD`。

第 6 步现已在 Mac 成功，因此 M1 可以标记为“可信单用户私有验证可用”；在为内建
Task MCP 与不可逆停止找到 upstream 限制或明确可信部署方案之前，仍不得标记为
生产就绪。
