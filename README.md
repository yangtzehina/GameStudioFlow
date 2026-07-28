# GameStudioFlow

GameStudioFlow 是一个面向游戏研发全流程的开源编排层。它把策划上下文、人员协作、AI Agent 执行、代码与测试证据串成一条可追溯的工作链。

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

当前进度和非目标见 [开发路线](docs/roadmap.md)。

## 开发

要求 Node.js 24+。安装并验证当前 M0：

```bash
npm install
npm run check
npm run build
```

当前整仓包含 34 项测试：6 项 Bridge 配置/HTTP 测试、17 项 Context Kernel
事务与 Gate 测试、11 项协议、摘要和 JSON Schema 测试。

本地 Compose 入口和环境变量见 [deploy/README.md](deploy/README.md)。Bridge
目前只开放健康端点，尚未对 Mattermost 或 Kandev 执行写操作。M0 Kernel
当前只持久化 `running` 与 `promoted` 两种 Run 状态；它会校验调用方提交内容的
digest 和绑定关系，但可信 CI 来源、Mattermost 认证身份、通用外部事件去重以及
outbox 投递都要由后续 Adapter 实现。

提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

GameStudioFlow 自研代码使用 [Apache License 2.0](LICENSE)。

Mattermost、Kandev、Agent CLI、模型服务及其他外部组件分别受其自身许可证或服务条款约束。它们不是 GameStudioFlow 的组成代码，详见 [许可边界](docs/licensing.md) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。

## English summary

GameStudioFlow is an open-source orchestration layer for end-to-end game development. It preserves immutable context across planning, AI-agent execution, code, tests, review, and promotion.

The project owns the workflow protocol and promotion gate. Mattermost remains the collaboration surface, Kandev remains the external agent runtime, and Git/CI remains the source of code and verification evidence. Neither Mattermost nor Kandev source code is vendored into this repository.

The current M0 kernel implements immutable context, frozen runs, digest/binding checks, and atomic promotion. Trusted CI provenance, authenticated approvals, external-event ingestion, and outbox delivery are later adapter milestones.

GameStudioFlow is licensed under Apache-2.0. External services and tools retain their own licenses and terms.
