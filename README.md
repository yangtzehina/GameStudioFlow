# GameStudioFlow

GameStudioFlow 是一个面向游戏研发全流程的开源编排层。它把策划上下文、人员协作、AI Agent 执行、代码与测试证据串成一条可追溯的工作链。

## 愿景

GameStudioFlow 的愿景是最大化地释放人的创造力。它希望把重复的流程、上下文搬运、证据整理和执行协调交给可靠的系统，让创作者把更多精力放在想象、判断、表达和打磨真正重要的游戏体验上。

项目当前处于早期搭建阶段，目标不是重做聊天系统或 Agent Runtime，而是提供一个小而可靠的 `workflow-bridge`：

```text
Mattermost Topic / Thread
          │
          ▼
GameStudioFlow workflow-bridge
  Context · Run · Evidence · Approval · Promotion
          │
          ▼
       Kandev
  Codex · Claude Code · Kimi · Pi · …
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

本仓库计划包含：

```text
apps/
  workflow-bridge/       可部署的编排服务
packages/
  protocol/              跨系统协议与 JSON Schema
  context-kernel/        Context、Evidence、Promotion Gate
  mattermost-adapter/    Mattermost Bot/Webhook 接入
  kandev-adapter/        Kandev Task/Session/Event 接入
  git-adapter/           Git 与 CI Evidence 接入
deploy/                  本地与单机部署配置
docs/                    架构、路线和运维文档
examples/                可运行的游戏研发工作流示例
tests/                   Contract、Integration 与 E2E 测试
```

Mattermost 和 Kandev 是独立部署的外部服务。本项目不会复制、vendor 或链接它们的源码；集成通过 HTTP、WebSocket、Webhook 等公开接口完成。

## 第一阶段闭环

第一版只验证一条真实路径：

1. 在 Mattermost Topic 中创建 Proposal。
2. 发布不可变 Context revision。
3. 通过 Kandev 启动一个真实 Agent。
4. 收集输出、Git commit 和测试 Evidence。
5. 修改 Context，验证旧 Run 无法 Promotion。
6. 对当前候选执行人工审批与原子 Promotion。

M0 的 Context Kernel 已完成首个可运行版本。M1 已实现 Kandev Adapter、执行投影、
原始 prompt/runtime/turn 冻结、宿主机 Git 候选补丁、恢复监督器和 fail-closed
Gate，并有自动化覆盖。当前增量只补上了最核心的 source/worktree 真实路径、
Git 基线与隔离校验；它仍是安全基础，不是可生产发布。真实
Kandev/Codex 探针已经建立 Task、Session、独立 worktree 与冻结 Context 的绑定，
当前虚拟机却不能创建 Codex 所需的嵌套 Linux sandbox/host-proxy bridge，因此
“真实 Agent 修改仓库”仍未完成。实机证据和剩余信任边界见
[M1 Runtime Probe](docs/evidence/m1-runtime-probe.md) 与
[M1 Kandev 契约](docs/m1-kandev-contract.md)。

## 开发

要求 Node.js 24+。安装并验证当前仓库：

```bash
npm install
npm run check
npm run build
```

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
它不会启用 auto-approve 或 full access，也不会自动 Promotion；可信 CI、
Mattermost 认证审批和 outbox 投递仍属于后续里程碑。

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
Git inspection from repository-controlled helpers. It is not production-ready:
a successful code-changing Codex slice still requires a Linux host capable of
running Codex's normal sandbox, and Kandev still needs either a restricted M1
task-MCP mode or a trusted single-user control plane. Trusted CI provenance,
authenticated approvals, and outbox delivery remain later milestones.

GameStudioFlow is licensed under MIT. External services and tools retain their own licenses and terms.
