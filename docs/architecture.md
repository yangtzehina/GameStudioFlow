# 架构说明

## 目标

GameStudioFlow 解决的是“上下文贯穿”，不是聊天、代码托管或 Agent 执行本身。它在已有系统之间维护一条可验证链：

```text
Proposal
  └─ ContextRevision (immutable)
       └─ Run (frozen input)
            └─ Output
                 ├─ Evidence
                 ├─ Approval
                 └─ PromotionDecision
```

## 组件

以下描述目标端到端组件边界。M0 协议与 Context Kernel 已完成，M1 的 Kandev
Adapter、execution projection 和 fail-closed 候选收集基础也已实现；当前 VM 的
嵌套 Linux sandbox 限制仍阻塞真实代码修改切片。当前增量只收紧
source/worktree 路径、Git 基线和 host Git 检查。实际进度以
[开发路线](roadmap.md)和[M1 实机证据](evidence/m1-runtime-probe.md)为准。

### Mattermost：协作面

负责 Topic、Thread、人员、消息、按钮、通知和审批交互。Mattermost 中的消息是用户界面和审计线索，但不是流程状态的唯一真相。

### workflow-bridge：流程控制面

这是 GameStudioFlow 的主要可部署程序，目标组合：

- Context Kernel；
- Mattermost Adapter；
- Kandev Adapter；
- Git/CI Adapter；
- SQLite 持久化与 outbox。

完成后它负责冻结输入、校验绑定关系、执行 Promotion Gate，并把权威状态投影回 Mattermost 与 Kandev。

### Kandev：Agent 执行控制面

负责 Agent profile、session、流式事件、worktree、cancel/resume 以及本地、Docker 或 SSH executor。GameStudioFlow 只依赖声明的能力；某个 Agent 不支持 resume 或结构化事件时必须显式降级，不能伪造等价能力。

### Git/CI：产物和验证面

Git 保存代码、Diff、commit 与历史；CI 产生可信测试和构建结果。Agent 自报“测试通过”不能代替 CI Evidence。

## 核心流程

```text
1. Mattermost 创建 Topic
2. Bridge 创建 Proposal 并发布 ContextRevision
3. Bridge 创建 Run，冻结 context_digest 与 evidence_policy
4. Kandev 启动 Agent session/worktree
5. Adapter 收集 Output、commit 和运行事件
6. Git/CI 提交可验证 Evidence
7. Mattermost 用户审批确定候选
8. Gate 重新读取 current Context
9. 原子 Promotion：PROMOTED / HOLD / REJECTED
```

当策划在第 4～7 步期间产生新 revision，旧 Run 可以继续执行和保留结果，但不得自动 Promotion。

## 最小部署

第一阶段仍使用单 Host：

```text
Reverse proxy / TLS
├─ Mattermost + PostgreSQL
├─ workflow-bridge + SQLite
└─ Kandev + isolated executors
```

Mattermost/Bridge 可以容器化，Kandev 与 Agent CLI 可由同机非特权用户原生运行。
精确 pin 的 Kandev 将 worktree 固定放在 `<KANDEV_HOME_DIR>/tasks`；因此 Bridge
不整体挂载 `AGENT_WORKSPACE_ROOT` 或 Kandev home，而是仅把 source subtree 与
`tasks` subtree 以原绝对路径稀疏只读挂载，并把可信 Git metadata 放在
Bridge 私有 control volume。Kandev `data/`、master key 和 Agent 凭据均不可见。
需要更强隔离时可增加第二台 Agent Host，但必须先实现认证 worker API、制品传输
和 ownership lease，不能用第二套独立 Kernel/CAS 伪装成上下文闭环。本仓库只
提供部署引用和适配器，不包含上游源码。

## 暂不引入

- 独立 Context Hub 或 PostgreSQL 微服务；
- Temporal 等通用工作流引擎；
- OpenSpec 强制流程；
- 资产管理平台；
- 自定义 Mattermost 前端插件；
- 自研 Agent session/worktree/executor；
- 在 Adapter 中分别实现每个 CLI 的完整 runtime。

只有当可观测瓶颈出现时才增加这些组件。

## 信任边界

- Mattermost 提供认证用户身份，但 Approval 必须由 Bridge 验证与保存。
- Kandev 报告执行状态，但无权决定 Promotion。
- Agent 生成候选内容，但不能声明自己的 Evidence 可信。
- CI 可提供测试 Evidence，但必须绑定 commit、Run 和 Context。
- 只有 Context Kernel 可以推进权威流程状态。
