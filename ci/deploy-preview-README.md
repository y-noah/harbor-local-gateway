# 独立 Preview 部署

测试环境使用独立 PostgreSQL、身份和凭据。可以部署到独立宿主，或部署到生产所在宿主的固定测试端口。启用托管订阅定时交接时，在独立测试库运行 `npm run db:migrate -- --company-nightly-handoff-grants`，由库 owner 应用。已安装的旧版网关需先停止。迁移后应使用识别新结构的镜像。主分支使用生产发布入口。其他分支使用 Preview 发布入口。标签流水线只执行验证和构建等适用作业。与 `SERVICE_ORIGIN` 处在同一宿主时，CI 仅接受该宿主的 `http://<host>:18094` 作为 `PREVIEW_DEPLOY_ORIGIN`，生产入口不得使用 18094 或 18095。

所有部署和镜像预装作业通过 `HARBOR_DEPLOY_RUNNER_TAG` 选择执行池，默认 `building-runner`，由 GitLab 分配具备该标签的可用 Docker 执行器。当前 LUMI／Slurm `compute-runner` 只支持不依赖内网的计算、构建和测试，其透明执行器拒绝部署／发布任务，不能用于这些作业。仅改变 CI 作业执行位置，服务目标、端口、审批、凭据与发布锁保持原规则。同一环境发布仍由 resource group 串行，执行池繁忙时也可能等待，不能承诺零排队。测试和镜像构建继续使用原标签。执行器须支持作业声明的镜像、工具安装，以及目标 SSH 和所需镜像仓库网络；实际部署结果须独立核验。需要回退时在新流水线中将该变量设为 `aistrong`，不修改服务配置。LUMI 将来扩展部署能力后，须先验证其准入与网络，再配置部署作业使用；不能通过改作业名称或阶段掩盖实际部署用途。

8092 同库原位升级在镜像、材料和来源预检后暂停新转发，按入口既有 `drainTimeoutMs` 等待原在途请求完成，不再等待全站自然空闲。新请求进入原有有界队列，容量与等待期限保持原配置；不能把排队期间说成无延迟服务。只有入口确认 drained 且在途为零，才设置发布网络门禁和替换业务组合；排空超时在核对旧组合身份、网络与核心就绪后恢复旧转发，不强杀原请求、不开始替换。候选故障沿原恢复流程处理，未知停机或来源改变仍拒绝自动放行。安装更新需同步 root 管理的宿主工具清单摘要与一次性批准，不能从工作区直接热替换；回退恢复前版宿主工具与对应清单／批准，业务数据库格式不变。

本入口只部署 `harbor-scale-preview`／`harbor-scale-preview-worker`，固定目录 `/opt/product-development/harbor-scale-preview`、HTTP 18094 和设备 HTTPS 18095。它用于独立安装与批准后的原位升级，不调用生产 activation、停源、迁移或原部署入口；结果只表示 preview 组合状态，不产生生产迁移资格。

管理员先核两端口空闲、root 配置批准的候选 OCI 已预装，再准备独立 Docker 网络 `harbor-scale-preview-pg`、shadow 数据库、报告 publisher、TLS、`pg-data`、`runtime` 和精选 `secrets`。不使用生产数据库、账号目录、设备私钥或 OAuth 自动刷新材料。同机时专用 wrapper 只接入 `harbor-scale-preview-db` 上的 `harbor_preview`，使用 `harbor_preview_app` 身份，按独立路径校验测试材料。生产材料检查入口保持原有路径。目录和材料遵守现有 `postgres-deploy.py configuration()` 的 owner／mode／TLS 要求。`secrets/postgres.env` 仅连接 shadow runtime 用户，并使用 report 模式及 verify-full。preview 关闭期间保留全部数据，不能拿旧 SQLite 备份替代。

将本目录 `deploy-preview-wrapper.py` 安装为 root 所有、0755 的 `/usr/local/bin/harbor-preview-deploy`；独立复制批准的 `postgres-deploy.py` 到 `/opt/harbor-scale-preview/tools/postgres-deploy.py`（root0644、祖先 root 控制），固定 `/etc/harbor-scale-preview-deploy.json`（root0600）按示例填入实际批准的 digest。示例的占位值会拒绝执行。wrapper 只调用其通用配置／真实镜像预检／停机确认／健康核验函数，不调用生产 `deploy()` 或 activation，也不导入其它生产 wrapper。

为 `harbor_preview_deploy` 创建独立 SSH 身份，authorized_keys 使用 `restrict,command="sudo -n /usr/local/bin/harbor-preview-deploy"`；sudoers 仅允许该用户无密码执行这一固定命令，不授 Docker 组或任意 sudo。私钥按项目固定入口保存，不复用原部署 Key。项目 CI 变量为 masked `PREVIEW_DEPLOY_KEY_B64`、`PREVIEW_DEPLOY_HOST`、`PREVIEW_DEPLOY_KNOWN_HOSTS` 和 `PREVIEW_DEPLOY_IMAGE`；后者为root 配置中 `image_prefix:approved_revision` 的完整 SHA tag，预装镜像的 config／manifest 强身份和实际预检还会再次交叉核对。私钥、数据库密码及完整环境文件不进入日志或 CI artifact。

非主分支的手动作业 `deploy_gateway_preview_testing` 等待本次候选验收通过，仅允许发送当前提交对应的镜像。作业只发送 action/image 到测试专用账号。Root 配置不能由 CI 请求覆盖，端口／挂载／命令均不能从请求注入；wrapper 在执行前再次核端口占用。部署锁和 CI resource group 均独立。

非主分支会在新流水线中显示该手动作业。启动时需要上述四个 `PREVIEW_DEPLOY_*` 变量，同机部署还需在 `harbor-preview` 环境设置 `PREVIEW_DEPLOY_ORIGIN`。机密变量归到 `harbor-preview` 环境。撤销测试部署时应同步撤销服务器端专用账号授权。

正常初次部署先实际预检，才创建 preview 网关／Worker，并验证健康、Worker 新进展、管理鉴权及 Host 拒绝。`approved_revision`、`approved_manifest_digest`、`approved_config_digest` 与 `source_digest` 由管理员在 root 配置中精确批准，CI 只能请求这一候选，不能自行批准版本或传入旧版许可。镜像须预装，wrapper 不 pull／load。

升级时，管理员可在同一 root 配置增加一个 `previous_preview_release` 对象，字段仅为 `revision`（40 位 SHA）、`manifest_digest`／`config_digest`（带 `sha256:` 的 OCI 摘要）及 `source_digest`／`schema_digest`／`database_digest`／`device_ca_digest`（64 位十六进制）。它描述当前已安装的旧 preview，不是额外可部署版本。旧版的 schema、数据库和设备 CA 摘要必须与新批准版本完全相同；不支持通过本入口做数据库迁移或更换设备信任根。示例默认不配置旧版，不能替换未知版本。

旧版升级要求网关与 Worker 同属这一个旧 release 且完整存在；混代、缺失成员、未知镜像、额外挂载、材料路径或端口变化均拒绝。wrapper 核对两成员的归属、精确挂载、固定端口／网络、受控环境及现有关闭合同，再分别执行旧版和候选实际预检，精确核对各自源码与共享数据库／schema／CA。全部通过后才按原关闭合同停止两成员；两者停稳并再次核身份后，仅删除这两个旧 preview 容器，使用原独立数据启动新批准候选。健康复用仅限两成员均为当前新批准版本。

失败保留本 preview 容器与材料供诊断：预检失败不停止旧版；停机无法确认时不删除成员；替换过程中失败保留当时现场，不自动回退、不卸载数据，也不触碰原服务。同版失败重试仅接受归属和精确配置已证明的 preview 成员。变更 root 批准配置需管理员独立核准，不能借此启动旧生产服务。

### 合成账号和定时权重验收

有测试库管理权限时，从本地受控配置加载 `HARBOR_PREVIEW_FIXTURE_DATABASE_URL`，需要自签 CA 时另设 `HARBOR_PREVIEW_FIXTURE_CA_FILE`，然后运行 `node ci/preview-subscription-fixtures.mjs --apply`。脚本要求 TLS 连接到 `harbor_preview`，并验证数据库和会话身份是 `harbor_preview_owner`。重复执行只刷新两个已停用的合成订阅账号的模拟额度。账号用于管理页验收，无官方凭据。

定时权重的验收用独立 PostgreSQL 和合成会话执行规划与应用。运行 `node --test --test-name-pattern='下一时段' tests/postgres-department-nightly.test.mjs`，并通过 `HARBOR_TEST_DATABASE_URL` 指定可创建临时数据库的测试实例。测试覆盖两个时点，并核对新计划应用前后的比例与时间戳。

## 原服务的静态页面发布（独立窄入口）

`deploy-static` 只更新当前 SQLite 服务的页面，不能代替 PostgreSQL 完整迁移或后端发布。旧 `server.mjs` 每次请求读取 `/app/public`，返回 `Cache-Control: no-store`，没有 ETag。后端镜像、容器、PID、数据库及 runtime 均保持原样；发布记录分别保存 `static_revision` 和原 `backend_revision`／`backend_image`，不能把它登记为整镜像更新。

8092 的 root 配置 `availability_policy` 默认 `preserve-current`，原 `deploy` 动作在拉取镜像、activation、停止或重命名之前即拒绝；不能通过把该值改为 `legacy-replace` 重新启用 8092 的旧路径。其他端口默认 `legacy-replace`，保留原部署契约；管理员也可显式设为 `preserve-current` 禁用旧替换路径。请求无法设置或覆盖此策略。恢复旧 wrapper 会重新引入不安全入口，不属于回滚方式。未来完整后端切换必须由新的保活控制器验证并通过独立受控入口实现，当前没有开放此能力。

CI 显式开启 `HARBOR_STATIC_RELEASE=1`，并设置已经核对的 `STATIC_BACKEND_REVISION`。`qualify_gateway_static` 从不可变 Git revision 构建，不读取工作区未提交的源文件；真实旧 SQLite 服务使用临时合成数据库，Chromium 验证旧／新页面、延迟脚本、CSS缓存及逻辑回退，并保持实际 CSP 不变。该作业产物 `.ci-static/release.json` 只有验证通过才包含完整兼容证据。`deploy_gateway_static_testing` 复用原部署 Key 和 resource group，仅发送固定动作、revision 及有界 JSON 产物，不传路径、命令、镜像或端口，也不依赖 OCI 构建和 PG activation。

编译器把原模块分别放入互斥词法块，以 HTML 上的批准 revision 标记选择分支；没有标记的历史 HTML 始终选择原后端版本。各分支从可信同源 JS 中的原 CSS 字符串构造 `CSSStyleSheet`，设置 `document.adoptedStyleSheets` 后移除原 `/style.css` link，不使用 inline、data、eval 或 CSP 放宽。模块必须通过真实 `node --check`；不支持移动后的模块语法、import.meta 或外部 CSS 资源会拒绝构建。适用浏览器必须通过实际门禁，不能只靠能力声明。原 `style.css` 字节始终保留，跨版本页面不依赖它取得自己的新样式。

服务器由管理员核对后独立安装 root 控制的 `/usr/local/lib/harbor/static-release.py` 和新增分派的 forced wrapper，准备 root0700 的 `/opt/product-development/harbor-static-releases`。批准文件 `/etc/harbor-static-release.json` 必须 root0600，包含版本1、候选 `revision`、完整 `bundle_sha256`、兼容证据规范 JSON 的 `compatibility_sha256`、各原始源版本的三文件 `source_hashes`、实际发布前后的三文件 SHA，以及固定 `backend` 对象：`container_id`、`image_id`、`configured_image`、`source_revision`、`pid`、`start_ticks`、`started_at`、`root_device`、`root_inode`、`public_device`、`public_inode`、`server_sha256`。这些值须来自已通过门禁的产物和当前容器的实际只读核对，不能来自客户端请求。停用静态功能时移除该批准文件即可拒绝动作，不影响现有服务或 8092 禁止停源的策略。

helper 核容器强身份、进程代次、精确 data/runtime 挂载及受控进程根，通过固定 `/proc/<PID>/root` 和逐层 `O_NOFOLLOW` 的目录 FD 只写批准的静态文件；拒绝软链接、硬链接、可被普通用户修改的目录及旧字节漂移。它先在独立 root 目录保存旧资产与 receipt，再原子替换兼容 `app.js`，核旧入口正常后才原子替换 `index.html`。过程中不调用 Docker pull/run/stop/restart/rename/update，不向业务 API 写入。HTTP 核验包括健康、管理鉴权、Host 拒绝、完整资源 hash、no-store 及条件请求不会误返回304；导航由绑定这批源及编译摘要的真实浏览器证据覆盖。

失败的**逻辑回退只恢复旧 index，保留兼容启动器**，确保已经获取新 HTML、稍后才请求脚本的页面仍然有效；receipt 明确记录 `restore-index-retain-compatible-bootstrap-v1`，不能宣称全部字节恢复。不得随后单独恢复原 `app.js` 或删除已发布分支。后续 CI 发布同时指定 `STATIC_PREVIOUS_JOB_ID` 和 `STATIC_PREVIOUS_BUNDLE_SHA256`，准备入口只用当前项目 CI Job Token 读取指定作业的 `.ci-static/release.json`，禁止跨源或重定向，核完整 SHA 与已通过的兼容证据后通过 `--previous` 语义继承全部分支；缺一项、摘要不符或产物不可读即拒绝，不退回首次模式。首次不设置这两项。若上次已逻辑回退，另指定当前 HTML 对应的已保留 `STATIC_PREVIOUS_INDEX_REVISION`，服务器仍核实际 before hash，不能靠声明绕过。完整批准 bundle 也以 root0600 保存在独立发布历史中，不能因 CI artifact 到期丢失必要兼容源。到完整后端的版本化资源入口接管之前，这个启动器及其原始源是必要回退材料。中断、进程身份变化或回退无法确认时保留独立备份与 receipt，停止自动写入，不触碰新代次或数据库。
