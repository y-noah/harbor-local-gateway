# Harbor 网关只读分析接口 v1

仅供 Dashboard 后端。原 `/v1/dashboard/task-audit/analysis` 统计主动上报的任务。新入口从结束请求和已有录制取数，审计作为归属证据。没有新增表、索引、正文存储或模型请求。

## 调用顺序

| GET 路径 | 参数与用途 |
| --- | --- |
| `/v1/dashboard/analytics/coverage` | 范围与可选 department、module。只查元数据，返回请求数、录制状态、过期数与保留边界，不代表解密成功 |
| `/v1/dashboard/analytics/summary` | 必填 module，返回 rows 和实际解析 coverage。可选 department、model、project、source |
| `/v1/dashboard/analytics/samples` | 沿用 summary 的 module、筛选和返回的 from、to，加 rowRef。limit 默认 20，最大 50。offset 从 0 起，按 nextOffset 继续，null 结束。tools 可加 outcome |

时间用 UTC 毫秒，左闭右开。传 `range=3h|24h|7d|14d|30d` 或 `from=...&to=...`，默认最近 24 小时。to 默认当前，最长 30 天，起点最远回看 31 天。按 usage_at 入窗且 ended 早于截止的请求计数。department 是 Harbor 部门 ID，model 是请求模型，project 用工程汇总返回的别名、匿名引用、unknown 或 conflict。source 可取 ordinary（含普通客户端任务，不含明确的自动化审计）、automation（Review 或自动化）、audited（其余审计）。迟到审计可更新归属。只关联截止前的工具返回。

```js
import {createHmac} from 'node:crypto';

// issuer、user 取自已核实的公司 GitLab 身份。secret 仅在后端加载。
async function read(base, issuer, user, secret, path, params) {
  const target = '/v1/dashboard/analytics/' + path + '?' + new URLSearchParams(params);
  const time = String(Math.floor(Date.now() / 1000));
  const material = ['harbor-dashboard-audit-v3', 'GET', target, issuer, String(user), time].join('\n');
  const res = await fetch(new URL(target, base), {redirect:'error', headers:{
    'X-Harbor-Gitlab-Issuer':issuer, 'X-Harbor-Gitlab-User':String(user),
    'X-Harbor-Audit-Time':time,
    'X-Harbor-Audit-Signature':createHmac('sha256',secret).update(material).digest('hex')
  }});
  if (!res.ok) throw new Error('Harbor HTTP ' + res.status);
  return res.json();
}

const args = [base, issuer, user, secret]; // 由 Dashboard 注入
const {from,to} = await read(...args, 'coverage', {range:'3h'});
const query = {module:'tools',from,to,source:'ordinary'};
const result = await read(...args, 'summary', query);
if (result.scope.canReadSamples && result.rows.length) {
  const page = await read(...args, 'samples', {...query,rowRef:result.rows[0].rowRef,limit:20});
}
```

## 权限

沿用 Harbor 数据目录下的 dashboard-audit.key 和 Dashboard 的 DASHBOARD_HARBOR_AUDIT_SECRET。只接受 v3，原始路径含查询串参与签名，时差不超过 30 秒。走受信 HTTPS 或受保护内网。签名不加密传输。不要给前端共享密钥或录制密钥。

需已安装 dashboard-audit 绑定关系。由管理员确认 GitLab 实例标识（与原签名一致的 64 位小写十六进制）、用户数字 ID 和当前在职员工一一对应。已有审计权限不会自动转授。另在 Harbor 数据目录配置 `dashboard-analytics.json`，服务用户所有、0600、上限 32 KiB。示意如下，替换占位符后使用。

```json
{
  "grants": [
    {"issuer":"<issuer>","user":"101","member":"employee-a","department":"department-default","scope":"self","summary":true,"samples":false}
  ],
  "projects":{"group/repo":"repo","/approved/workspace/repo":"repo","D:/workspace/repo":"repo"}
}
```

scope 为 self、department 或 company。company 必须显式授予。samples 单独授权且要求 summary。每次请求前后校验授权和绑定，撤销时移除对应条目，删除文件可关闭本功能。轮换签名密钥需两端协调更新并重启。工程映射只填已确认的根目录或审计工程标识，值用非敏感英文代号。避免父子根目录重叠。

## 统计与缺口

- `tools` 仅计上游发起且具备稳定会话和调用 ID 的调用。先合并分片，再按部门、员工、会话、调用 ID 去重，关联返回后才筛选发起侧。calls = succeeded + failed + cancelled + unknown。returned 是有返回的调用数，crossRequest 是其中跨请求的数量。缺少明确状态或退出码、相互矛盾、只有文本均不能认定成功。failureRate 分母为明确成功加失败，分母为零返回 null。私有工具归 other，exec 只表示外层工具。auditStepsSeparate 单列关联任务的审计步骤，禁止与录制调用相加。
- `projects` 按唯一审计工程或已配置工作目录归属。审计工程未配置别名时匿名化。工作目录只取结构化工具字段和有界热库环境上下文，未识别与冲突分别归 unknown、conflict。metered 为用量已知请求数，tokens = input + output，cached 已含在 input 中。usd 是已确认计价快照合计的十进制字符串，confirmed 标明笔数。缺金额为 null，已确认零元为 "0"。不改变原有计费。
- `topics` 只用本轮客户端用户字段，排除已识别的自动注入、工具和系统内容。同一会话相同文本保守合并，真实重复提问可能少计。known 为可确认轮次，candidates 为边界不明的候选，不能相加当真实提问数。规则见 dashboard-analytics-report.mjs，冲突归 other，样本仅给分类和依据码。审计主题任务数见 auditTopicsSeparate。
- `workflows` 使用可信任务、前序步骤和尝试号，或有任务标识且可验证顺序的录制链。并行歧义排除，重试不增加任务数。至少两个独立任务、两个已识别工程、已知主题且非自动化才标记候选。不命名工作。sessionObservations 只表示会话内已返回调用的相邻顺序，不能用作独立任务。
- 所有引用只作当前授权内定位。rows 每行有 rowRef。样本按相同条件重算，total 是当前行符合 outcome 的明细数。输出不含正文、工具参数、原始路径和真实身份。modelRef 和 billingModelRef 分别为请求模型及已记录计费模型的匿名引用。
- coverage.requests 是时间、部门及身份范围内的全量结束请求。recorded 包含截断。scanned 为实际检查量，selected 为其中符合筛选的量，decidable 排除录制缺口。firstRetained/lastRetained 是元数据边界，firstReadable/lastReadable 是实际解析到的边界，均不保证连续。hot/cold 按读取来源计，gaps 给出缺失原因。projectCoverage、taskCoverage 按 selected 计算。
- metadata_only 仅查状态，empty 为空，complete 表示已检查，partial 有缺口，unavailable 表示来源不可用。**unscanned 大于零时不得把 rows 当整窗总量**。最多扫描 1,024 条，冷库最多 24 条。超过上限的长窗按不超过六小时的时间段轮流抽取，每段从最近的相邻请求开始，最多优先保留 64 条审计关联请求（其中冷库最多 8 条）。冷库名额用完后继续扫描热库。时段稀疏时样本可少于上限，不能据此推算全量比例，另有 32 MiB 和事件预算。相同截止点且数据、授权和配置未变化时，抽样不随执行速度调整。超过 Worker 总时限返回 503，不发布由耗时决定的部分汇总。看 scannedFrom、limitReason 并缩小时间范围。禁止简单累加分窗任务或成功率，跨窗返回可能缺失。
- 独立 Worker，单实例一次一条查询，启动间隔至少 250 ms。热冷各最多一个专用连接，SQL 超时 1.8 秒，Worker 上限 12 秒。400 参数错误，401 签名无效，403 未授权，409 引用失效需重查，429 按 Retry-After 等待，503 暂不可用。均不可显示为零。

回滚只需撤销授权并回退应用版本，无数据库迁移。

### 普通请求的推断与核对

服务端仅在普通请求有候选提问，或同一会话较早的工具调用 ID 与本轮返回明确匹配时，给出 inferredTaskRef。缺失、截断、跨会话或多个来源不一致时不延续。相同提问可能合并。样本引用只在相同查询条件下比较。审计 taskRef、independentTasks、linkedRequests 和 knownTurns 保持原义。
coverage 的 inferredTasks、inferredRequests、inferredCalls、inferredOrderedTasks 分别表示推断任务数、关联请求数、工具次数及可排序任务数。推断调用仍属于未关联正式审计的 unlinkedCalls。workflows 中 basis=inferred 的行按 inferredTasks 核对明细，不计入正式任务或 Skill 推荐。
工具结果解析支持多段 input_text 及命令退出码。wrapperCompleted 表示仅确认脚本结束，命令结果仍为 unknown。Windows 工作目录可按已登记工程根目录的完整目录名匹配，多个工程冲突单列。完整任务、真实提问轮次与并行步骤的先后仍需客户端上报。

### 普通 Codex 任务轨迹与未还原原因

新版 Windows / WSL 接入脚本通过异步钩子调用员工 POST /v1/task-audit/events。沿用原审计表 JSON，新增可选的 sessionHash、turnId、callId、parallelGroup，均为 64 位小写十六进制摘要。taskId 为 codex. 加会话与 turn_id 联合摘要。一条用户提问轮次作为一个任务，不跨轮合并项目需求。工具开始、结束按 callId 配对，逻辑步骤由 stepId 标识，显式 attempt 从 1 起。缺少这些扩展信息时无法断定重试，工具名相同不代表重试。时间为本机钩子观测时间。

分析按员工、部门、会话和录制调用 ID 核对，关联发起请求及首个返回请求。已有审计归属优先。普通客户端仍归 ordinary。无工具、无稳定 ID、未录制、未安装或未信任钩子时，不能据此确认请求归属。历史数据不补造。采样窗口内只查匹配任务，超过 8192 条事件时 clientTraceLimit 为 true，本次跳过客户端补充。clientTasks、clientLinkedRequests 和 clientTraceConflicts 均在工程、模型、来源筛选之前统计。

GET /v1/dashboard/analytics/summary?module=workflows&range=7d 沿用原签名和权限。coverage.workflowReasons 示例（仅示意）

```json
{"tasks":{"missing_return":2,"parallel":1},"inferred":{"single_tool":4},"noBoundaryRequests":9,"recordingGapRequests":3,"unscannedRequestsBeforeFilters":120}
```

tasks 各项之和加 orderedTasks 等于 independentTasks，inferred 各项之和加 inferredOrderedTasks 等于 inferredTasks。每个未还原任务仅列一个阻断原因。后三项是未定边界请求、录制缺口请求和筛选前未扫描请求，可能重叠，不能加到任务数上。未抽中的请求无法确定属于几个任务。

| 原因 | 含义 |
| --- | --- |
| sample_gap / no_calls | 样本不全或筛选截断 / 无可用调用 |
| missing_start / missing_return / unknown_outcome | 缺开始 / 缺返回 / 无法确认结果 |
| parallel / single_tool | 并行或无法确定先后 / 只有一种工具 |
| incomplete_task / invalid_time / retry_gap | 未见结束 / 时间异常 / 重试不连续 |
| missing_predecessor / invalid_chain / step_limit | 前序缺失 / 链路不完整 / 步骤超限 |
| conflict / session_conflict / unknown_tool | 证据矛盾 / 会话冲突 / 工具未识别 |

verifiedTasks 只计有审计步骤或经录制核对的客户端链。仅凭录制排列的步骤和推断任务均不能触发 candidate。客户端并行分组或时间重叠会排除，前一步录制返回也必须早于或等于下一次调用。客户端上报属于员工提供的证据，不代表远端命令执行证明。
