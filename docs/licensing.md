# 许可边界

本页说明项目预期的工程边界，不能替代针对具体发行方式的法律意见。

## GameStudioFlow

本仓库中的自研源码、协议、文档和部署配置采用 Apache License 2.0，除非某个文件明确标注其他许可证。

Apache-2.0 允许使用、修改和商业发行，并包含明确的专利授权与 Notice 保留要求。

## 外部服务

推荐部署保持进程和仓库边界：

```text
GameStudioFlow (Apache-2.0)
       │ HTTP / WebSocket / Webhook
       ├────────────────────────── Mattermost（独立服务）
       └────────────────────────── Kandev（独立 AGPL-3.0 服务）
```

本项目不：

- 复制 Mattermost 或 Kandev 源码；
- 将其编译或静态/动态链接进 workflow-bridge；
- 以 Git submodule 或 vendored package 方式重新发行其代码；
- 宣称 Apache-2.0 覆盖这些外部产品。

通过公开网络接口调用独立服务，通常能建立清晰的工程和许可边界。边界是否足以满足某个司法辖区、修改方式或商业发行模式，仍应由项目方评估。

## Kandev

Kandev 上游当前声明 AGPL-3.0。使用未修改的独立服务与修改、嵌入或重新分发 Kandev 是不同场景：

- 本地运行原版：保留上游许可证和版权信息。
- 修改后让用户通过网络交互：核对 AGPL-3.0 的网络源码提供义务。
- 分发修改版镜像或二进制：提供对应源码及许可证信息。
- 如果需要长期修改：建议维护独立的 AGPL Fork，不把 Fork 合并进本仓库。

GameStudioFlow 的策划案、游戏代码、Prompt 和 Agent 输出不会仅因经过 Kandev 就自动采用 AGPL。

## Mattermost

Mattermost 对官方编译发行版、不同源码目录和自行构建版本可能采用不同条款。部署者必须检查所固定版本附带的 `LICENSE`、`NOTICE` 及商标要求，不能只根据项目名称推断许可证。

GameStudioFlow 默认只使用 Mattermost 的公开集成接口，不修改或重新分发 Mattermost。

## Agent 与模型

Agent CLI 和模型服务可能包含：

- 开源许可证；
- 商业服务条款；
- 按席位或按调用计费；
- 对凭据、遥测、生成内容或再分发的限制。

GameStudioFlow 只描述适配能力，不为用户授予这些工具或模型的使用权。部署者应自行安装、登录并接受对应条款。

## 发布检查

每个正式版本至少应：

1. 固定所有镜像与工具版本，避免使用不可复现的 `latest`。
2. 生成 SBOM 和第三方许可证清单。
3. 确认仓库中没有误提交上游源码或不兼容资产。
4. 随发行包保留 Apache-2.0 LICENSE、适用 Notice 和第三方声明。
5. 若分发 Compose，标明镜像由用户独立取得并受各自条款约束。
6. 若维护 Kandev/Mattermost Fork，在独立仓库和镜像中履行对应许可证义务。
