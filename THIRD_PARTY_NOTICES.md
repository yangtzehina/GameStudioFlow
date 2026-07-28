# Third-party notices

GameStudioFlow 自研代码采用 Apache-2.0。下列产品是计划中的外部运行时或集成目标，不会被复制或 vendor 到本仓库，也不会链接进 GameStudioFlow 二进制。

| 产品 | 用途 | 集成边界 | 上游许可信息 |
|---|---|---|---|
| Mattermost | 人员协作、Topic、通知和审批界面 | 独立服务，通过 API、Webhook 或 WebSocket 访问 | 官方编译发行版与源码适用不同许可条款；必须以部署版本所附许可证为准 |
| Kandev | Agent session、executor 和 worktree 控制面 | 独立服务，通过公开接口访问 | AGPL-3.0（以固定版本的上游 `LICENSE` 为准） |
| Codex CLI、Claude Code、Kimi CLI、Pi 等 | AI Agent 执行工具 | 由 Kandev executor 单独安装和调用 | 各工具的许可证与服务条款 |
| 模型 API/服务 | Agent 推理 | 用户自行配置凭据并直接使用提供方服务 | 各提供方服务条款 |

外部服务出现在部署示例中，不代表其许可被 Apache-2.0 覆盖，也不代表其代码成为 GameStudioFlow 的衍生代码。

## 部署者责任

- 固定实际使用的镜像或软件版本，并保留该版本附带的许可证与 Notice。
- 使用官方 Mattermost 编译发行版、自行从源码构建或修改源码时，分别核对对应许可路径。
- 如果修改 Kandev 并让用户通过网络与修改版交互，核对 AGPL-3.0 第 13 条的源码提供义务。
- 分发容器镜像或安装包时，补充其中实际包含的所有传递依赖及其 Notice。
- 遵守各 Agent CLI、模型服务及相关商标条款。

本文件记录架构边界，不构成法律意见。项目引入可分发的第三方代码后，应由自动化 SBOM/许可证扫描生成精确清单，并在发布前更新本文件。
