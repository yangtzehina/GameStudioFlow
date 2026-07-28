# Contributing

感谢参与 GameStudioFlow。项目仍处于早期阶段，优先接受能缩短真实端到端闭环、强化 Context 一致性或增加 Agent 兼容性验证的改动。

## 开始之前

1. 对架构、协议或状态机的较大修改，先创建 Issue 说明动机、边界和迁移方式。
2. 一个 Pull Request 只解决一个清晰问题。
3. 不要提交 Token、Agent 登录目录、游戏项目私有数据、运行数据库或生成的 worktree。
4. 不要把 Mattermost、Kandev 或 Agent CLI 源码复制进本仓库。

## 架构约束

贡献必须维护以下不变量：

- Context revision 不可变，Run 必须引用精确 revision 与 digest。
- Output、Evidence 和 Approval 必须绑定确定的候选结果。
- Kandev 的 `done` 不能直接等价为 GameStudioFlow 的 `promoted`。
- Promotion 必须重新验证 current Context，并使用原子比较更新。
- Mattermost/Kandev 的重复或乱序事件必须可幂等处理。
- 外部适配器不能绕过 Context Kernel 直接修改 Promotion 状态。

参见 [docs/architecture.md](docs/architecture.md) 和 [docs/state-ownership.md](docs/state-ownership.md)。

## Pull Request 要求

- 新协议字段需要版本策略、JSON Schema 和兼容性测试。
- 状态机改动需要覆盖正常、重复、过期、失败恢复路径。
- 外部 API 适配使用 contract fixture；真实凭据不得进入测试仓库。
- 行为变化同步更新 README 或 `docs/`。
- 新增依赖需说明必要性、许可证和可替代方案。

开发环境需要 Node.js 24+：

```bash
npm install
npm run check
npm run build
```

提交前至少保证整仓类型检查和测试通过。需要真实凭据、Mattermost 或 Kandev 的
E2E 将使用独立的显式脚本，不能混入默认单元测试。

## 许可证

除非提交时明确另行说明，主动提交并被项目接收的贡献将按照本项目 [Apache-2.0](LICENSE) 许可。提交者必须有权提供相关代码、文档和资产。
