# 员工 Key 一键配置

`render.mjs` 的同步函数 `renderSetupScript({platform, baseUrl})` 生成不含员工 Key 的单文件脚本。`platform` 支持 `bat`、`windows` 和 `wsl`。服务器返回独立 PowerShell 文件时加 UTF-8 BOM。员工在交互终端输入 Key，不能通过参数或脚本包提供 Key。

Windows x64 默认从团队的「系统管理 → 接入说明 → 下载脚本」下载并双击 `harbor-codex-setup.bat`。运行时选 Windows 或 WSL。选 WSL 时在所选发行版内配置当前 Linux 用户的 Codex CLI；有多个发行版时按编号选择。恢复及旧目录兼容通过以下 PowerShell 版命令执行。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\harbor-codex-setup.ps1
# 仅明确需要本地目录的兼容模式：附加 -LegacyLocalCatalog
# 恢复：附加 -Restore '完成时显示的私有备份目录'
```

WSL x64（需要 Windows PowerShell 互通与同一 Windows 用户的 DPAPI）：

```bash
bash ./harbor-codex-setup.sh
# 兼容模式：附加 --legacy-local-catalog
# 恢复：附加 --restore '完成时显示的私有备份目录'
```

默认使用当前进程的 `CODEX_HOME`，否则使用当前系统用户的 `.codex`。Windows 和 WSL 配置分别处理。已验证 Windows App `26.1111.2228.0` 内的 `codex-cli 0.169.0-alpha.11.1` 支持 command auth；脚本拒绝低于 0.169 系列或无法确认的客户端。未安装桌面包时同时识别 npm 的 `codex.cmd` 和独立 `codex.exe` 入口。旧目录兼容模式也需要安全 command auth，不能用于绕过此要求。完全退出并从日常入口重启 Codex后，未启用设备接入的客户端可自主读取 DPAPI Key 和远程目录。现代客户端的 `--profile` 会加载 `<name>.config.toml` 独立覆盖层；检测到其覆盖模型、目录或 Harbor provider 时，脚本明确拒绝且保留全部原配置，要求先整理覆盖项或按指定 profile 单独配置，不悄悄写入无效设置。弃用的顶层 `profile` 选择器也拒绝处理；旧 `[profiles.*]` 表原样保留。项目与命令行配置覆盖仍以客户端自身规则为准。

如果已选 provider 与组织发布的完整 Harbor 地址一致，或存在 Harbor 本机设备令牌映射，则沿用该 provider（包括 `company` 等非默认名称）、其 URL、固定会话范围、环境请求头和既有登记；目录和模型调用共用该入口。不同主机、协议、端口或部署路径不会误认为同一地址。本机令牌只发往固定回环地址。不自动登记设备、不创建代理、不改为直连绕过设备策略。必须从已有设备辅助启动链运行脚本和 Codex，以获得本机令牌。缺失时保留配置并提示。普通 Linux 无 DPAPI 互通暂不支持。

`runtime.mjs` 隐藏输入、确认目录完整、保留获准默认模型和兼容推理档位。凭据用 Windows CurrentUser DPAPI 加密，`config.toml` 仅保存 command helper 和加密文件路径。每次更换 Key 创建不可变的凭据代次，验证通过后以配置原子替换作为生效点；写入失败不切换身份。接入脚本默认注册 Harbor 图片工具，调用模型为 `gpt-image-2`，默认等待时间为 600 秒。图片 MCP 使用同一代凭据的子进程启动包装，并将设备入口实际使用的本机令牌变量名去重加入 `env_vars`，不将令牌值写入 TOML；其他 MCP 保持原配置。重复运行先还原原始图片启动命令，避免套用旧凭据包装。

原始 TOML 完整备份到 `CODEX_HOME/harbor-setup/<随机代次>`。Windows 使用仅当前用户的 ACL；WSL 使用 0700/0600。新配置合并采用完整 TOML 1.0 解析，保留其他 provider、MCP、Skill、profile 和自定义字段的语义；注释与排版可能变化。恢复只覆盖仍与本次写入内容摘要一致的配置，人工改动后拒绝覆盖。默认解除顶层 `model_catalog_json`，旧文件保留在原处且配置备份可恢复；只有显式兼容模式写入本地完整目录。

脚本通过 Windows 安装标识生成当前 Harbor 地址专用的摘要，配置到当前 Harbor provider。Windows 和 WSL 使用同一 Windows 安装及 Harbor 地址时，摘要相同。请求记录显示该标识和系统类型；Windows 重装后标识可能变化。原始安装标识保留在本机，采集失败仍可接入，员工无需手填。设备认证仍由原有证书与审批流程管理。

运行时优先复用 Node.js 24；首次缺失时下载并缓存 Node 官方 24.21.0 的用户态便携包，固定 HTTPS 和 SHA256。进度显示「正在配置 Harbor」。脚本无需管理员，系统 Node、PATH 和永久执行策略保持原值；临时解包目录自动清理。

`vendor/smol-toml` 是 BSD-3-Clause 的 1.9.1，来源与完整性见其 `source.json`。模型 schema 来自工程 `codex-model-profile-contract.mjs`（OpenAI Codex rust-v0.167.2，Apache-2.0），保留完整类型校验和许可，不从模型 slug 猜测能力。

验证入口：`node --test tests/codex-setup-core.test.mjs`。真实 Windows 测试使用合成 Key、独立临时 CODEX_HOME 和回环 HTTP 上游，覆盖 DPAPI、配置提交与恢复、桌面内置 CLI 的目录及模型请求、设备自定义请求头和 npm-only 入口。WSL 完整 SH、Windows DPAPI 互通、脚本退出后的凭据加载、实际 Codex 0.169.1 的目录和合成回复及恢复也已通过；完整提示后立即粘贴无回显。没有付费调用，这些结果不替代正式员工 Key 的首次目录与公司池调用验收。本分支按用户要求不部署。

### 普通客户端任务统计

更新接入脚本后，Windows 和 WSL 各自重新配置，重启 Codex，在 /hooks 核对并信任 Harbor 的 UserPromptSubmit、PreToolUse、PostToolUse 和 Stop。使用设备桥时需同步更新桥程序。安装前设置环境变量 HARBOR_TASK_TRACE=0 可移除本脚本的任务钩子，保留原额度提醒。

脚本通过原员工凭据异步发送会话、轮次及调用摘要、Git 工程目录名、主题分类、工具名、时间和结果。不发送提问、路径、工具参数或输出正文。单次输入超过 1 MiB、缺少轮次或凭据、上报失败时跳过，不拦截对话。子代理事件不纳入。未提供重试号时不推算。详见 [Codex Hooks](https://developers.openai.com/codex/hooks/)。
