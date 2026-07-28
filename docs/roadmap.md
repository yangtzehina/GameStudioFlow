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

- 6 个 Draft 2020-12 JSON Schema；
- 11 项协议、摘要和 Schema 正反例测试；
- 17 项 SQLite Kernel 测试；
- 覆盖 stale context、缺失 Evidence、审批重绑定、幂等、single-winner CAS、
  result drift、数据库重开和 promoted Run 不可变；
- 生产 Kernel 没有消融实验中的安全绕过参数。

M0 的实现边界：

- Run 表当前只持久化 `running` 和 `promoted`；`CANDIDATE_READY`、`REVIEW`、
  `HOLD`、`REJECTED`、`FAILED`、`CANCELLED` 是后续端到端状态机目标；
- Kernel 会对调用方提供的 Output/Evidence 字节重算 digest 并校验绑定，但尚未
  认证 Evidence 是否真的来自受信 CI；
- Approval 当前绑定调用方提供的 provider-qualified Actor，尚未验证其是否来自
  Mattermost 认证会话；
- 幂等 receipt 当前只覆盖成功的 Promotion 命令；尚未实现通用外部事件 inbox；
- Promotion 事务会写入唯一 outbox 记录，但尚无 dispatcher、重试或投递确认。

## M1：Kandev + 单 Agent

状态：**下一步**。

- 实现 Kandev Adapter 和能力协商。
- 首先接入一个真实 Agent（建议 Codex 或 Claude Code）。
- 绑定 Task、session、worktree、Run 和 Context digest。
- 验证流式事件、取消、超时、重复事件和候选收集。

完成标准：真实 Agent 修改示例游戏仓库并产生可追溯候选，Kandev `done` 不会绕过 Gate。

## M2：Mattermost 协作闭环

- 实现 Bot/Webhook/Slash Command，不开发自定义前端。
- 建立 Topic ↔ Proposal 映射。
- 显示 Run 状态、Diff、Evidence 与过期提示。
- 使用已认证用户执行 Approval。

完成标准：两个人可以只通过 Mattermost 完成创建、执行、审查、策划更新和 Promotion。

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
