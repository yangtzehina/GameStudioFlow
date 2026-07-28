# Security policy

## 报告漏洞

请不要为未修复漏洞创建公开 Issue。优先使用 GitHub 仓库的 **Security → Report a vulnerability** 私密报告功能。

报告中请包含：

- 受影响的版本、commit 或部署方式；
- 可复现步骤和最小测试数据；
- 可能影响的 Context、凭据、仓库或执行器边界；
- 已知缓解措施；
- 可公开致谢的名称（可选）。

维护者会先确认收到报告，再评估影响、修复和披露时间。项目尚未发布稳定版本，因此当前不承诺固定响应 SLA。

## 安全边界

GameStudioFlow 会接触 Mattermost 用户身份、Git 仓库、Agent executor 和模型凭据。部署时至少应遵循：

- Agent 凭据只挂载到所需 executor，不提供给 Mattermost；
- workflow-bridge 不记录 Token、完整环境变量或敏感 Prompt；
- Agent 无权直接写入 Promotion 数据库；
- Webhook 必须校验签名并幂等处理；
- 人工 Approval 必须绑定经过认证的 Mattermost 身份；
- executor 默认隔离，并限制网络、文件系统和仓库权限；
- SQLite、Mattermost、Kandev 和 Git 凭据分别备份与轮换。

Mattermost、Kandev、Agent CLI 或模型服务自身的漏洞，应同时按照对应上游项目的安全流程报告。
