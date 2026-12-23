# Windows 与 WSL Codex 接入

Harbor负责发放和验证员工Key、选择已登录的订阅账号、转发模型协议及统计用量。客户端可以安装在其他电脑上；不需要复制服务器订阅凭据，不要求客户端登录服务器上的ChatGPT账号。上下文管理、压缩策略、文件操作、终端命令和工具调用均由客户端控制。客户端通过Responses发来的压缩结果及相关参数由网关转发，不主动压缩、生成摘要或接管客户端工作流。

## 共同配置

将 [harbor.example.toml](harbor.example.toml) 合并到客户端用户配置，不覆盖已有规则或工具配置，不重复定义同名键和表。`model`、`model_provider`、`web_search` 放在第一个表头之前。`model_catalog_url` 放在 `[model_providers.harbor]`，设置为与 `base_url` 同源的 `/v1/codex/models`。若以前设置了顶层 `model_catalog_json`，删除或注释该设置，否则会继续优先读取旧文件。模型按实际可用名称填写，`codex` 是旧聊天接口的提供方别名。

使用远程目录时，Windows 桌面端启动时会带员工 Key 从 Harbor 取得目录。应用运行期间可能沿用该次目录，若上游更新后菜单仍未变化，完全退出并重新打开 Codex 即可重新拉取，无需下载目录文件。

示例默认使用 `gpt-6.1-sol`，可在 Codex 中切换；推理强度也按客户端选择透传。示例保留原联网搜索配置，关闭记忆生成和使用。

使用 `wire_api = "responses"` 和HTTP完整历史重放，关闭WebSocket。网关保留工具调用、调用结果及流式事件，不把工具操作放到服务器执行。MCP、插件及工具权限由客户端独立配置。

## 使用设备辅助入口时

管理员启用设备策略后，按[Windows／WSL设备说明](harbor-device/README.md)登记并运行辅助程序。模型请求、模型目录下载和图片MCP都使用该本机入口；不能只改模型provider而让图片工具继续直连服务器。Windows默认为 `http://127.0.0.1:43128/v1`，WSL桥默认为 `http://127.0.0.1:43129/v1`，以实际监听端口为准。

将辅助程序输出的本机令牌安全加载到 `HARBOR_DEVICE_LOCAL_TOKEN`，员工Key仍使用 `HARBOR_API_KEY`。下载模型目录／MCP脚本时，向本机入口同时发送 `Authorization: Bearer 员工Key` 和 `X-Harbor-Local-Token: 本机令牌`；令牌通过环境变量读取，不粘贴进配置或命令历史。下文普通接入地址在设备模式下替换为本机入口，下载路径和原模型权限不变。

图片MCP的 `env_vars` 改为 `["HARBOR_API_KEY", "HARBOR_DEVICE_LOCAL_TOKEN"]`，其 `HARBOR_BASE_URL` 使用对应本机 `/v1` 地址。新版脚本只向固定回环IP的HTTP辅助入口发送本机令牌，拒绝将其带到远程地址；普通未启用设备的接入不设置此令牌。模型配置工具默认保留已有MCP配置，因此这两处需分别核对。辅助程序停止、令牌缺失或设备被停用时明确失败，不自动直连或重发。

## Windows 桌面应用与原生命令行

用户配置位置为 `%USERPROFILE%\.codex\config.toml`。不要误放到工程的 `.codex` 目录；如果自己设置了 `CODEX_HOME`，以该目录为准。

用PowerShell在自己的电脑中录入员工Key，输入不回显且不包含在命令历史中：

```powershell
$secureKey = Read-Host "Harbor 员工 Key" -AsSecureString
$harborKey = [System.Net.NetworkCredential]::new("", $secureKey).Password
$env:HARBOR_API_KEY = $harborKey
[Environment]::SetEnvironmentVariable("HARBOR_API_KEY", $harborKey, "User")
Remove-Variable harborKey, secureKey
```

完全退出并重新启动桌面应用，使进程读取新的用户环境变量。已运行的应用或启动器可能保留旧环境；必要时重新登录Windows。原生命令行可直接在上述PowerShell窗口运行 `codex`。不要在TOML、工程或命令行参数中填写明文Key。

使用 Harbor 的 Windows 桌面应用按上面的远程目录方式设置一次，完全退出并重启后新建任务。之后 Codex 会带当前员工 Key 读取 Harbor 按权限和上游可用性返回的完整模型目录，无需反复下载文件。官方账号模式由官方服务提供目录，继续使用原有配置。HTTPS 或启用设备辅助的本机入口优先使用。当前 HTTP 地址用于受信网络。

原生 Windows 桌面内置 Codex `0.169.0-alpha.11.1` 和 Linux CLI `0.169.1` 已验证远程目录。旧客户端若不支持 `model_catalog_url`，可以升级。升级前可用以下方法临时加载目录：

```powershell
& {
    if (-not $env:HARBOR_API_KEY) { throw '请先在此 PowerShell 中设置员工 Key' }
    $codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
    $catalogFile = Join-Path $codexHome 'harbor-models.json'
    $app = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
    $cli = if ($app) { Join-Path $app.InstallLocation 'app/resources/codex.exe' } else { (Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
    if (-not $cli) { throw '找不到 Codex，请先安装客户端后重试' }
    $version = & $cli --version
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^codex-cli ([0-9]+[.][0-9]+[.][0-9]+(?:-[A-Za-z0-9-]+(?:[.][A-Za-z0-9-]+)*)?)(?: |$)') { throw '无法识别客户端版本，请升级 Codex 后重试' }
    $clientVersion = $Matches[1]
    $catalogUrl = 'http://127.0.0.1:43127/v1/codex/models' + '?client_version=' + [Uri]::EscapeDataString($clientVersion)
    $response = Invoke-WebRequest -UseBasicParsing $catalogUrl -Headers @{Authorization="Bearer $env:HARBOR_API_KEY"} -ErrorAction Stop
    $catalog = $response.Content | ConvertFrom-Json -ErrorAction Stop
    if (-not $catalog.models -or @($catalog.models | Where-Object { -not $_.slug }).Count) { throw '没有可写入的 Codex 模型目录' }
    [IO.File]::WriteAllText($catalogFile, $response.Content, [Text.UTF8Encoding]::new($false))
    $catalog.models | Select-Object -ExpandProperty slug
    'model_catalog_json = ' + (ConvertTo-Json -InputObject $catalogFile -Compress)
}
```

把最后一行放在 Windows `config.toml` 的第一个表头之前（已有同名键则替换），完全退出桌面应用并重启，再新建任务查看模型选择器。目录含 `gpt-6.2-sol` 或 `gpt-6.2-astra` 时才能通过这份目录选择对应型号。若下载结果缺少对应 ID，请管理员按这把员工 Key 的权限、消耗来源和实际可用账号核对目录。目录文件不含 Key。上游模型或 Key 权限更新后重新下载，顶层 `model` 也须属于允许列表。

远程目录及旧客户端本地目录的配置见 [Codex 官方网关文档](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway#configure-your-model-catalog)。

## WSL 命令行

用户配置位置为WSL内部的 `~/.codex/config.toml`。Windows和WSL默认使用不同的配置与环境变量，需要分别配置。

在WSL Bash中录入员工Key后启动：

```bash
read -rsp 'Harbor 员工 Key: ' HARBOR_API_KEY
printf '\n'
export HARBOR_API_KEY
codex
```

环境变量在当前终端及其子进程有效，新终端需重新加载。长期使用时通过组织批准的凭据工具加载，避免将 Key 写进工程或共享脚本。按共同配置在 WSL 独立设置远程目录。旧客户端无法使用远程目录时，可在 WSL 下载并用 Linux 绝对路径配置：

```bash
if client_output=$(codex --version) && [[ $client_output =~ ^codex-cli[[:space:]]+([0-9]+[.][0-9]+[.][0-9]+(-[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*)?)([[:space:]]|$) ]]; then
  curl --fail --silent --show-error --get --data-urlencode "client_version=${BASH_REMATCH[1]}" -H "Authorization: Bearer $HARBOR_API_KEY" 'http://127.0.0.1:43127/v1/codex/models' -o "${CODEX_HOME:-$HOME/.codex}/harbor-models.json" &&
    printf "model_catalog_json = '%s/harbor-models.json'\n" "${CODEX_HOME:-$HOME/.codex}"
else
  echo '无法识别客户端版本，请安装或升级 WSL 中的 Codex 后重试' >&2
fi
```

把输出的配置合并到第一个表头之前，然后重启客户端。

## 核验与错误定位

新建任务，确认客户端当前提供方为Harbor、模型为配置的实际模型。先发送短消息，再在可恢复的测试目录内读取文件、修改文件并运行断言，最后追问前一轮内容。管理员通过网关记录核对员工归属、模型路由与用量；仅收到文字不能证明工具或续聊可用。

收到 HTTP 401 时检查员工 Key 是否正确传入。收到 HTTP 403 时查看响应正文的 `error.code`，核对 Key 是否停用、到期，模型是否获准（`model_not_allowed`），以及是否触发用量限额。`upstream_authentication` 由管理员检查上游账号认证状态。`upstream_not_found` 需要核对实际可用模型。

Harbor 按同时在途的模型请求计数。默认每个员工最多 8 个在途请求，该员工的所有 Key 共用这 8 路。主 agent 和每个子 agent 经 Harbor 发出的模型请求分别计数。即使只开一个 Codex 会话，主 agent 和 7 个子 agent 的请求同时在途时，第 9 个请求也可能被拒绝。子 agent 在本地执行工具或等待时，如果没有未结束的模型请求，就不占用并发位。增加上游账号不会提高员工的并发上限。

收到 HTTP 429 时，可通过响应正文的 `error.code` 判断触发了哪项限制。

- `gateway_busy` 表示员工并发或网关总并发达到上限。网关总并发默认 200 路。可以等在途请求结束，或减少同时运行的子 agent。入口并发拒绝可能发生在请求明细生成之前。
- `inference_capacity_busy` 表示未取得模型执行位，常见原因是当前会话可用的上游账号执行位已满。单个上游账号默认最多同时执行 32 个请求。
- `upstream_rate_limit` 表示上游返回了限流响应。可用报错时间和响应头中的 `X-Harbor-Request-Id`（如有）在 Harbor 请求明细中核对。

排查时优先保存响应头中的 `X-Harbor-Diagnostic-Id`（如有）。Harbor 将 HTTP 错误和已开始返回的流内错误写入结构化 `harbor_request_error` 日志。流内错误可能伴随 HTTP 200，读取 `error_status` 和 `code`。用已有会话 ID 排查时，按该 UUID 的小写文本计算 SHA-256，再查询 `session_fingerprint`。诊断日志不记录原始会话 ID、请求地址、正文、Key、Cookie 或错误正文。

`harbor_execution_window` 每分钟记录模型执行位、全局峰值、单账号或已核验共享上游身份的峰值、账号容量拒绝次数和实际配置上限。请求完成数与同时占用的执行位是不同指标。严重运行事件和后台管理写操作还有独立的事件类型。日志接收端阻塞时网关保持服务，缓冲达到上限后会在恢复时用 `harbor_diagnostics_gap` 报告遗漏数。

最近 7 天用量可能漏计中断请求。网关不会自动重放失败请求。

本接入不依赖某台开发机或单一版本号。协议兼容与已实测版本分开记录；不将未运行过的历史或未来版本写成已验证。


## 传输边界

平台不再附加8MiB请求/事件限制、2分钟生成时限或缓存模型目录白名单。Responses接收JSON与zstd，按公开API的128MiB传输边界和100倍展开比处理；上游的模型上下文限制、参数要求和429仍可能返回。完整约定、未支持模式及回归要求见[项目转发兼容约定](../README.md#codex-http-转发兼容约定2026-10-08-核对)。

管理页面统一显示最近7个北京时间自然日的Standard参考消耗（USD），按模型官方参考价计算；具体范围与未知数据处理见下方“用量展示口径”。

## 图片能力

本地 MCP 使用 Harbor 员工 Key 生成和编辑图片。无需另填 OPENAI_API_KEY。网关按[图片渠道规则](../README.md#image2-图片适配)选择订阅或已启用的兼容 API。受保护的参考图仅发给内部订阅。网关不拆单或自动重试，未返回图片用量时记录未计量。

图片工具返回的 `actual_size` 来自文件头。指定像素尺寸后，如与原图不符，`size_mismatch` 为 true，文件保持原样。遇到 502 时先用 Harbor 请求编号核对派发和扣费，避免重复生成。更新本地图片 MCP 并重启 Codex 后可见这些提示。

对于没有单独配置费率的 gpt-image-2，图文分项与总量一致且无缓存时，按图文分项估算。只有输入、输出总量时沿用上下界。估算不计入已确认费用。

2026-10-10 已用现有订阅完成 MCP 生图、参考图编辑及用量统计，并通过官方 Codex 0.160.1 在 Linux 中实际调用 MCP 生成和编辑图片。Windows 配置已通过官方 CLI 解析检查，尚未执行 Windows 原生运行验收。

仅平台 Key 登录的官方客户端无法启用原生生图工具，因此使用 MCP 工具入口，不复制订阅凭据、不伪造登录身份。网页版聊天和记忆仍不接入。搜索、模型切换、推理强度和上下文压缩不属于本轮新增，不新增独立搜索或压缩接口。

### 安装图片 MCP

运行新版 Harbor 接入脚本后，完全退出并重新打开 Codex 即可使用图片工具。以下为手动安装步骤。原有员工 Key 未过期、停用或删除时可继续使用。仅部署网关或新开聊天不会自动添加工具。以下路径按默认 CODEX_HOME 编写；若自定义了该变量，下载位置和用户 config.toml 均改到实际目录。目录须事先存在。

客户端需要 Node.js 24。先按前文设置 `HARBOR_API_KEY`，从网关下载与服务端配套的脚本。Windows PowerShell：

```powershell
Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:43127/v1/codex/image-mcp.mjs' -Headers @{Authorization="Bearer $env:HARBOR_API_KEY"} -OutFile "$env:USERPROFILE\.codex\harbor-image-mcp.mjs"
```

WSL：

```bash
curl --fail --silent --show-error -H "Authorization: Bearer $HARBOR_API_KEY" http://127.0.0.1:43127/v1/codex/image-mcp.mjs -o "$HOME/.codex/harbor-image-mcp.mjs"
```

在自己的 `config.toml` 添加以下配置。Windows 将两个路径换成自己的 Windows 绝对路径；WSL 使用 Linux 绝对路径。第二个参数为允许读写图片的工作区，目录须已存在；不建议设为整个用户目录。`command` 可填写 Node 24 的绝对路径，避免桌面应用找不到 PATH。

```toml
[mcp_servers.harbor_image]
command = "node"
args = ['C:\Users\YOUR_USER\.codex\harbor-image-mcp.mjs', 'C:\Work\YOUR_WORKSPACE']
env_vars = ["HARBOR_API_KEY"]
tool_timeout_sec = 600

[mcp_servers.harbor_image.env]
HARBOR_BASE_URL = "http://127.0.0.1:43127/v1"
```

重启 Codex 后确认 `harbor_image` 已连接。直接要求“用 Harbor 图片工具生成一张蓝色圆形图片，保存到 generated.png”，或“将 generated.png 中的圆形改成红色，保存到 edited.png”。改图时工具读取原图并提交内联图片，不依赖服务器文件 ID。结果返回预览和本地路径，输出文件必须尚不存在、父目录必须已存在，避免覆盖已有资产。工具权限仍由 Codex 管理，不自动修改用户审批策略。

完全退出并重启客户端后再新建会话。`codex mcp list` 可检查注册，实际工具列表中应出现 `harbor_image` 的 `image_generate`；仅注册成功不能替代真实调用。若仍提示“没有 image2 工具”或“缺少 OPENAI_API_KEY”，检查 MCP 是否连接、实际 CODEX_HOME、Node 路径、工作区是否存在及进程是否加载 HARBOR_API_KEY；不要误走独立 API 备用调用。

600 秒为客户端等待本次图片工具的上限，可按需要调整；取消或连接中断可能已消耗订阅额度，工具不会自动重发。检查图片是否已生成再决定是否重试。订阅额度用完、账号无权限或上游拒绝时直接返回错误，不切换付费 API。

本适配用于测试验证，技术可用不代表官方认可订阅转供。远程使用应配置 HTTPS，避免明文传输 Key 和图片；正式推广前需另行确认账号授权、平台验收和长期兼容性。

移除 `[mcp_servers.harbor_image]` 及其子表并重启 Codex即可停用客户端入口。服务端回滚上一镜像可撤回图片接口；本轮没有数据库迁移。

## 用量展示口径

Harbor后台、员工Key用量、请求统计、导出及夜间负载统一显示“Standard参考消耗（USD）”：按各模型官方Standard短上下文的普通输入、缓存读取和输出单价分别计算。它用于跨模型对比，不是实际扣款、订阅扣额或余额，不包含平台外调用及速度、长上下文、工具/存储等附加费。缺计量或费率会明确提示，不按0或相似模型猜算。

客户端与上游的`usage`、上下文窗口等协议参数仍采用官方原始单位，不修改客户端配置或把美元写进Token字段。模型元数据优先取上游明确返回值；`codex-auto-review`等别名不被自动视为Sol。后台费率可自动更新，已计价记录保留原费率版本；统计口径与自动同步状态见“上游账号池→费率与口径”。
