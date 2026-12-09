# Movra 安全验证记录

## 当前安全候选实测

| 范围 | 实际结果 |
|---|---|
| Web | 冻结依赖的生产构建与 TypeScript 通过。提交 2c6a6ad 的 26 个测试文件，312 通过、0 失败。旧官方插件迁移补充 26 项完整性单测，独立 Edge 通过 18 项注册表、5 项升级状态和 1 项跨来源迁移场景。 |
| 后端与账务 | 更新依赖后的独立 HTTP 回归 133/133。SQLite 与 PostgreSQL 商业后台各 23/23，合法查单重复提交只入账一次，注销管理员后继续查单返回 403，订单及权益状态保持不变。生产出站 TLS 配置 33/33。 |
| Canvas Agent、MCP | TypeScript 构建通过。127 通过、2 个 POSIX 权限场景在 Windows 跳过、0 失败。MCP 实际回环转发和跳转拒绝包含在内。 |
| Bridge | 专项 27/27。实际独立 Bridge 与 SQLite 控制面配合合成媒体，高清重启和子任务授权通过 10/10，覆盖旧租约、跨会话、篡改拒绝及零收费。真实第三方服务未接入。 |
| Windows | Node 专项 6/6。系统签名测试文件验证发布者与签名版本，错误版本、错误发布者和无签名文件被拒。使用清洁 npm 锁文件安装 Electron 45.6.1 和 electron-builder 26.18.0，并复用匹配的本地 Electron 运行时及系统浏览器模式。d0f6087 的无签名 x64 目录包验证 214 项外置资源及 fuses，其中 11 项官方插件资源。可信签名安装两版及升级回退仍待验。 |
| 依赖 | Web、后端 npm 锁文件公告均为零。Agent、代理、插件构建目录此次 npm 只读核对为零。桌面构建树有 11 条中危计数、0 条高危或严重。 |
| Docker 与 Nginx | 2c6a6ad 的本地 linux/amd64 以 Git 归档为上下文构建。Windows 归档入口脚本原有 CRLF 导致退出 127。固定 LF 后重建，HTTP 200、CSP、nginx -t、UID/GID 101:101、不可写首页、可写运行配置和五个插件摘要均通过。对同一归档以 Trivy 离线库执行漏洞与密钥扫描，退出 0，并生成 CycloneDX。库更新时间为 2026-12-07 UTC。 |

本地 amd64 归档 SHA-256 为 `2f6caac30baa6d1fbe0abfe3718f310889584133b82cbadf036349fd728d1cab`。扫描 JSON SHA-256 为 `1ce216f2108356052cdde1d100332e4e91e32814208bf2341217ad4c65b172fe`，SBOM SHA-256 为 `d8caf8b9b2edea23af197915e8af524ae9c1bea57a69312f6a58e30e84c3df9f`。目录包主 EXE 和 ASAR 的 SHA-256 分别为 `a36b4cae7586be9d4f79b349d16de788cb1d6ddf1715894d7fa03839fe41b988` 和 `7601001d3ef154e1adefa0ce7e6e609ca893de1b6a68113f03ed88029d900735`。

### 托管镜像证据

d0f6087 的两个原生架构均通过 Nginx、CSP、非 root、官方插件交付和 Trivy 高危/严重扫描。CodeQL、Owner 目录及开发打包边界通过，发布关闭证据和全历史扫描仍失败。以下摘要来自各作业上传的镜像 ID 和 CycloneDX 原始文件。[托管运行](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48296239917)

| 架构 | Docker 镜像 ID | CycloneDX SHA-256 |
|---|---|---|
| amd64 | `sha256:db6de4de30dbcec4af4fda12b6cfa792f28bf783f139a9864b625d1b5ec974cf` | `6f17ae8891c88e3fb19e6382a2e8deddc2258e3901b73999fe8df025058d413a` |
| arm64 | `sha256:62f56dc6c2619ad2c55436fe89d020bd939011bf7a44f191b7053afe6bac6517` | `68257e3af02df9aeef782fddbcb8fd58d94077df39fa7dae914c0a0ca4bfbdb2` |

对本轮第一批推送的 12 个提交执行增量 Gitleaks，零命中。托管全历史扫描的关闭条件见风险报告。

[逐项状态](SECURITY_AUDIT.md) · [修复范围](SECURITY_HARDENING_REPORT.md) · [尚未验收](SECURITY_REMAINING_RISKS.md)

## 既有批次记录

隔离部署 b918ef1 已在回环端口 62048（Web）、62047（API）、62049（Bridge）分别复查 200，采用临时 SQLite、模拟网关/支付与空账号目录。Web 沿用构建输入相同的 1c1951d 产物，后端复用直接依赖匹配的测试目录。回滚演练使用另一套同修订副本，核验 PID 与入口路径后停止三项服务，三个副本端口均关闭；原部署三项及前版两项仍返回 200。此结果适用于并行进程部署。

普通媒体重启取回已在 da19c1b 的源码上复验。隔离 SQLite、合成 PPM 生成器及回环 viewer 配合真实后端与 Bridge，TCP 和 Windows 私有管道各 14/14。两次均完成任务创建、交付、终止 Bridge、重启并以所有者的新授权取回相同字节；改动签章索引、仅保留无签章历史索引、替换媒体字节均得到 404，跨用户不可领票、注销后的原票被拒，usage_records 增量为零。设备签章绑定任务、用户、项目、设备、绑定和租约，恢复时校验临时媒体快照的 SHA-256。仓内 delivered-media-receipt.test.mjs 在 257493f 验证了授权维度变化与校验后源文件替换。此结果仅覆盖普通媒体完成后重启读取；未覆盖执行中任务接管、高清升级重启或真实上游副作用。

两个原生架构在提交 001c2a0 启动实际 Nginx，分别通过 HTTP 读取五个插件、命名模块及按摘要命名的模块副本。版本与仓库包声明一致，两种入口的字节相同，清单 SHA-512 与重算值一致。两个架构交付的模块摘要也完全一致。[amd64](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48275216535/job/148203096687) · [arm64](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48275216535/job/148203096623)

A06 退款专项在隔离 SQLite、PostgreSQL 各通过 21/21。使用合成订单、虚拟 WebAuthn 与回环支付网关；查单期间注销后返回 403，网关退款调用数无增量，原订单仍为 paid。正常退款回收权益、积分与额度。实际后端镜像内默认非 root 身份的 Owner 名录读取、写入与替换拒绝、宿主原子替换及容器重建后的新旧身份验证通过。[Linux Owner 验收](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48269817024/job/148184477491)

A20 已按两份候选镜像的原生容器结果关闭。A12 新增 Linux 持久卷回归，Redis 收到 SIGKILL 后重新创建容器，在同一 AOF 卷恢复已确认请求、幂等状态和租约，释放后并发归零。该用例覆盖进程异常退出。Bun 固定版本安装及冻结锁审计已在托管环境通过。参见 [A20 证据](docs/audit/movra-security-evidence/a20-native-images.json)、[Linux 配额恢复](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48267703991) 和 [Bun 作业](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48267703828/job/148177240124)。

## 托管 CI 镜像验收

GitHub Actions 在提交 `daace511e25036832e2f0c4e97dd8900a2200f92` 上完成两个原生架构的镜像作业。下表的镜像 ID 来自对应制品的 `image-id.txt`，SBOM 摘要是下载后对 `candidate.cdx.json` 原始文件计算的 SHA-256。工作流总结果为失败，development-boundary 通过，findings、sast、scan 失败。[运行记录](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48238879919)

| 架构与作业 | Docker 镜像 ID | CycloneDX SBOM SHA-256 |
|---|---|---|
| [amd64](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48238879919/job/148080725804) | `sha256:17a02f478a8a32cebc913d228f5358e33483aac8671bfddbf4be740873eda26f` | `469bbc6f48913256c0d78ae8de5047b371fe040c75ef43dbd08fe91e9ea4309f` |
| [arm64](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48238879919/job/148080725819) | `sha256:8e37e3c15dc4ef30256f12f9581fd3547b3c0a202d4e1e829e3a76ad1830920d` | `167388d3dba980a90f1ab0cdf0c10e711c9f6c3c28190b27d1b4eddb95eac850` |

推送范围的离线扫描覆盖 32 个提交、32 个命中。逐项核对为 19 个合成后端字段、9 个 Web 测试幂等键和 4 个文件摘要。同一行内有两个字段，按提交、文件、行和规则去重为 31 条。扫描器仍以退出码 1 报告命中；未改变检测规则。

本轮新增 Agent 启动输出 6/6 项断言、Owner 配置 5 项静态断言和高清任务租约合成测试 1/1。旧租约在读取账号前被拒。已补测完整 Agent 进程：使用匹配候选锁文件的依赖夹具、临时 HOME 和随机合成凭据，真实启动 node --import tsx src/index.ts --debug；匿名健康响应 200、no-store，仅含 ok 和 protocolVersion，授权响应确认无画布且 clients=0。stdout、stderr 与调试文件均无测试令牌。Bun 1.3.13 清单正文 SHA-256 为 87416c977a612a204eb54ab9f3927023c2a3c971f4f345a01da08ea6262ae30e，包含两个 Linux 架构。Docker Desktop 启动后 API 返回 500，兼容 API 复查时管道缺失。

A17 的服务端、Bridge 和 Web 已集成。SQLite、PostgreSQL 回环 HTTP 各 16/16，集成树 SQLite 再验 16/16。最终生产 UI 在 Edge 显式选择已登记项目并显示 Bridge 在线；同浏览器协议夹具使用真实控制面与 Bridge 完成免费登记、上传及参数校验失败后的再次上传，归属和账本核对通过（5/5）。独立回环与 Windows 私有管道在真实后端上的传输检查共 9/9，覆盖授权上传和创建参数被拒后的再次操作；Bridge 常规套件 27/27。Web 严格类型检查退出 0，按文件回归 26/26、312 项通过。已交付媒体、高清结果、重启接管及上游副作用仍待端到端验收。 从集成树重新构建的 Web 在 Windows Nginx 下原始矩阵连续两轮 15/16，同源 Worker 批准口径连续两轮 16/16。1,068 个生产文件与被测目录逐字节一致；另有 17 个验收辅助及官方插件文件来自隔离夹具，正式插件分发仍待验。

## 当前集成候选复验

A12 在独立回环 Redis 7.4.11 Windows 移植版完成 AOF 重启实测。业务配额重启前后均为 1 次请求、1 个图片并发；重复请求未重复计数，释放后并发归零。两个先后启动的 Fastify 实例访问真实 HTTP 入口，跨 Redis 重启后同一 IP 窗口计数从 1 变为 2，剩余时间从 59990 ms 降至 57038 ms。未调整生产阈值。Linux 发行镜像持久卷、掉电恢复及正式部署仍待验。

本机 Windows Nginx 1.30.8、Edge 与隔离 Fastify 的两轮原始检查均为 15/16，唯一未通过项是页面创建任意 Blob Worker。同源静态 Worker 的批准口径两轮均为 16/16，FFmpeg 通过。旧版 Web 资源在同一 Edge 配置中返回 401；升级后显示重新配对提示，清除旧凭据并保留无关参数。当前两个积分订单人工操作在数据库事务内复查管理员会话，合成订单确认、退款和注销回归 11/11。

启动提示的首次两轮分别为原始 14/16、等价 15/16。隔离测试 HTML 缺少 UTF-8 声明，Edge 按 windows-1252 解码中文。修正夹具后保留原文断言，还在真实生产入口拦截其入口模块触发固定中文提示。访问日志的 5 条真实 HTTP 请求保留方法、原路径与状态，未写查询或 Referer。该轮 Web 产物清单和 Nginx 配置有独立摘要；最终 Linux 镜像与部署证书链待验。

发布继续阻断。发布门禁退出 1，列出 A01、A02、A03、A05、A06、A07、A08、A11、A17、A20、A21。A12 和 A19 的专项工作也未全部验收。下文较早批次的记录仅适用于各自的测试对象。

| 范围 | 本轮实际结果 | 未完成条件 |
|---|---|---|
| A03 | 两个后端进程共享 SQLite。一次性票跨进程消费成功，重复使用返回 403。控制面停机后 2340 ms 关闭 SSE，恢复后重新领票建连 200。另一进程注销后线程、附件、工具均返回 403，SSE 在 4956 ms 关闭。 四帧分别重验；256 帧及 1 MiB 边界可发，257 帧、单帧或累计字节超限关闭。同一 Edge 用户配置内验证了旧 Web 资源到候选的重新配对提示、URL 与持久存储清理。 | 可信安装包升级、部署拓扑与真实旧桌面进程仍待验。 |
| A05 | Edge 实际调用本地业务后端。平台五项操作共扣 45 分；BYOK 图片生成一张，流水归属正确、费用为零，余额维持 9955 分。九个仓内模板迁移通过。 启用 MFA 后以普通用户复验，六条流水均属该用户。 | 真实供应商、未提供的自定义脚本和正式分发待验。 |
| A06 | 只读 Owner 目录及 5/15 分钟方案已批准。集成后邮件找回只对有效普通用户签发及消费。修复前 5/8，修复后 8/8，管理员旧链接从 200 变为 400。 真实 Edge 虚拟 CTAP2 完成强制登录，修改动作参数 403，正确写入 201，一次性授权重用 403。两个独立身份测试同人审批 403、独立审批 200、旧会话 401、旧设备 403、新因子登录 200。 | 剩余在途写、外部退款的撤销顺序和只读目录的运维交付待验。 |
| A11 | 两份本机数据库以只读方式重新盘点，均为零个 SkillVersion。旧 Run HTTP 实测 44/44，前后账本、资产、任务及模型许可无增量。 | 无已批准的收费动作映射，旧 Run 保持零付费权限。 |
| A12 | SQLite 114/114、PostgreSQL 116/116。覆盖孤儿预扣只退一次、过期任务接管和失效 Worker。配置共享 Redis 而握手失败时，应用拒绝启动。 | Windows Redis AOF 重启已验。Linux 发行镜像持久卷重启与异常停机恢复待验。生产阈值未调整。 |
| A17 | 未验证历史任务隔离复验 22 项。新任务绑定显选项目、设备及免费服务端 Task。 | 已批准用户显选归属项目后的免费任务登记。逐操作跨用户、跨设备、租约撤销和 fencing 尚未端到端通过。 |
| A08/A19/A20 | 对同一旧 amd64 镜像归档重跑 Trivy 与 CycloneDX，高危及严重为零。两 Git 库分别发现 54、26 条历史候选，已逐条定位文件版本并计算文件摘要。 | 两库有重叠，不能相加。候选仍待责任人判定、必要时轮换。Docker API 先返回 500，最近复查 Linux 引擎命名管道缺失。最终候选镜像和 arm64 缺失，托管 CI 未运行。 |
| A01/A02/A21 | 两份现有 Windows 0.1.0 文件的系统验签结果分别为 NotSigned、UnknownError。 | 缺可信两版制品、隔离 Windows、升级回退和安装 ACL、正式插件分发证据。 |
| Web | 严格 TypeScript 检查退出 0。积分商品类型补全后端已返回的 creditCents；发现页按配方类型分别枚举参数。 | 本轮类型检查覆盖当前 Web 源码，不代表安装包或镜像回归。 |

A08 本轮复查 13 份 npm 锁、3 份 Bun 锁与 1 份 pnpm 锁。npm、Bun、pnpm 按各自公告源的高危门槛均退出 0，新 MFA 后端锁有一项中危。17 份锁文件生成的源码依赖清单含 3991 个组件、5 个漏洞条目。桌面构建依赖 minimatch 9.0.9 与 10.2.6 命中 CVE-2026-118764。GitHub 的 npm 评级为中危，CycloneDX 也收录 Alma、Oracle 和 Rocky 的高危评级。已核实的稳定父包不接受修复版 11.0.1，A08 维持阻断。 [GitHub 公告](https://github.com/advisories/GHSA-g3hv-75wg-m249)

CI 的 npm 锁清单现在拒绝 Git 枚举错误和缺失的桌面/本地代理锁。实际执行工作流中的 Bash 步骤，当前索引退出 1、完整 13 锁临时 Git 输入退出 0、非 Git 目录退出 128。此项未在托管运行器执行。

Canvas Agent 常规回归 125 项通过，Windows 上两项 POSIX 权限测试跳过。Bridge 常规回归 27/27。Web、业务后端与 Canvas Agent 类型检查均退出 0。启用 MFA 后，v1 HTTP 130/130，旧 Run 44/44。SQLite 真实浏览器商业后台 40/40、商业 HTTP 与前台 27/27，PostgreSQL 商业后台 20/20。支付渠道使用本地测试响应器。

在已通过 WebAuthn 验证后暂停请求、实际注销会话、再恢复处理。原来的积分变更与按次价格更新均返回 200，修复后均为 403，积分和价格的增量均为零。渠道密钥轮换、人工结算和退回预扣也从三个 200 变为三个 403，密钥版本不变、两笔待处理记录保留、余额增量为零。该在途测试使用 SQLite、真实 HTTP 和 Edge 虚拟 CTAP2，仅在隔离源码副本加入暂停点。未插入暂停点的正常业务入口分别通过 10/10 和 11/11。首次直接从工作树启动 Agent 缺少 tsx，复验使用同摘要源码的独立运行目录。

原始命令、执行日志、文件和制品 SHA-256 见 [本轮证据索引](docs/audit/security-round-evidence.json)。历史 Nginx 两轮原始口径各 15/16、同源 Worker 等价口径各 16/16。当前源码尚无对应最终镜像。超限后在同一真实 Agent 上复验，旧票 401，重新鉴权后建连 200，权威历史中的用户消息文本、threadId、turnId、itemId 均相同。该次使用单个合成越界业务事件。支付商业 HTTP、Movra Agent 的受控上游回归均退出 0，任务分派 13/13、媒体关联 7/7、模型参数 11/11。

**发布结论：继续阻断。Web 集成回归连续两轮通过；完整修补镜像、Windows 签名升级回退和托管 CI 验收仍待完成。** 下文的基线表记录审计阶段；各批次修复后的验证分别列出。本地测试使用临时数据库、本地模型响应和测试密钥。未发起生产支付或真实付费生成。

## 并行集成复测

**Nginx 在批准的业务等价口径下连续两轮 16/16。原验收口径两轮均为 15/16。** 原测试实际调用 Blob Worker 并观察到浏览器拒绝。新增用例启动随包同源 FFmpeg Worker，将一帧 WebM 转为 PNG，解码后核对 32×16 像素尺寸。两轮运行于本次注册表修复之前的同一镜像。新增插件校验已在 Edge 复测，最新源码的完整镜像仍待重建后另验。[逐项结果及响应 CSP](docs/audit/movra-security-evidence/parallel-integration.json)

- **Nginx 和 Docker**。使用打包的生产 Web 产物、同源官方插件、镜像入口脚本及项目模板，在真实容器中运行。两次独立 Edge 会话均通过页面挂载、插件安装渲染、Worker、图片、视频和启动错误检查。额外替换模块字节的隔离夹具触发浏览器 SRI 拒绝。只有构建时生成的 FFmpeg Worker 精确路径返回专用策略，Wasm、核心脚本、主页和大小写变体均沿用页面策略。
- **权限与 Bridge**。本地 Agent HTTP 18 项、Electron 权限 5 项、MCP 初始化和工具边界通过。Agent 原有 126 项中 124 项通过，Windows 跳过 2 项 POSIX 检查。终端等待确认期间，另一项完全访问请求返回 409；取消后普通请求可继续。Bridge 与代理测试 29 项通过，另在无公网路由的 Linux 网络中验证 TLS 与分块 SSE。[Bridge 明细](docs/audit/movra-security-evidence/bridge-workflow.json)
- **镜像漏洞复扫**。上述通过浏览器验收的运行阶段镜像命中 7 条 HIGH、0 条 CRITICAL，共 3 个不同 CVE；更新的固定基础镜像仍有 3 条 HIGH。候选构建中 Alpine 官方签名包固定安装成功，但 Docker 控制面返回 500，WSL 独立调用超时，候选没有完成镜像导出。候选的漏洞数及浏览器结果均未判定。按用户决定保留阻断，等待引擎恢复。[镜像扫描与恢复记录](docs/audit/movra-security-evidence/image-recovery.json)
- **数据库与计费**。V1 HTTP 在 PostgreSQL、SQLite 各通过 124/124；真实 PostgreSQL 迁移 48/48、DAL 40/40。两种数据库的商业后台各 20/20，计费幂等各 89/89。修改包括资产版本及引用的冲突去重、模型注册表缺失列、测试 PG 的启停工具路径。[服务端文件与测试摘要](docs/audit/movra-security-evidence/parallel-server.json)
- **A05 注册表摘要**。Edge 158 通过回环 HTTP 读取测试目录，使用真实安装和更新函数加载随包 SVG 1.1.1。改前，空串、格式错误、null、数字和两个字段冲突均进入下载，两条入口共 10 次接受。改后 10 次均在下载前拒绝，插件源码请求数为零；标准 SRI、裸摘要、等价双字段以及真正缺省的 8 次操作全部成功。另以 1.1.0 和 1.1.1 对照 5 个校验状态：旧代码在用户确认不同字节后仍显示已校验；新代码将其标记为未校验，按新声明重新校验后恢复。同字节更新保留原校验状态。可在仓库根目录运行 `node scripts/plugin-registry-browser-test.mjs` 复测上述 23 项，需先安装 web、desktop 和官方插件目录的依赖并构建插件。插件摘要基础回归另通过 22/22。该结果覆盖目录解析与加载器，第三方插件宿主权限仍开放。[逐项前后结果与源码指纹](docs/audit/movra-security-evidence/plugin-registry-declaration.json)
- **插件请求与本地确认**。两个回环服务验证相对路径、同渠道、跨渠道与显式请求头；完全访问申请的终端互斥和断连释放通过真实 HTTP 验收。[客户端补充证据](docs/audit/movra-security-evidence/client-permissions-followup.json)
- **前端回归**。修正测试夹具的本地存储、渠道模式和音频交接前置状态；为回环 Adapter 用例隔离连接，并在既有超时内完成源文件扫描。最终按文件独立运行，连续两轮各 26/26 个文件、312 项通过、0 项失败。已逐文件比对隔离副本与集成工作树中 521 个文件的摘要，其中 505 个为源码、测试及脚本，另外 16 个含文档、媒体夹具和辅助文件。[两轮逐文件结果及日志摘要](docs/audit/movra-security-evidence/web-integrated-regression.json)
- **最新生产构建**。1,568 个构建输入与工作树匹配。Vite 成功转换 8,336 个模块，产物中公开 Source Map 为 0。Node 静态服务与 Edge 冒烟 4/4，两个随包插件 1.1.0 至 1.1.1 的安装、升级确认与刷新恢复 4/4。Node 静态服务沿用自己的响应策略，最新镜像的 Nginx 验收待引擎恢复。[构建与浏览器证据](docs/audit/movra-security-evidence/plugin-registry-declaration.json)
- **门禁**。本地门禁实测拒绝缺失证据、空证据、失败用例以及缺失历史编号。仓库历史扫描仍返回 1。GitHub 托管 CI、Windows 可信发布者与升级回退缺少运行证据，继续阻断发布。

## Nginx 生产构建入口验收（修改前留档）

**验收未通过。** 两个独立 Edge 会话分别执行 16 项检查，每轮 12 项通过、4 项失败。两轮的 CSP、逐项结果和 FFmpeg 编译错误一致。[Nginx 实测证据](docs/audit/movra-security-evidence/nginx-acceptance.json)

|范围|实测结果|
|---|---|
|配置与首页|Dockerfile 固定的 OCI 索引、linux/amd64 清单及 9 个镜像层按 SHA-256 验证。在 WSL 临时根文件系统内，以 UID/GID 101:101 运行镜像入口和项目运行时配置脚本，Nginx 1.30.8 的 `nginx -t` 通过。生产首页在独立浏览器挂载成功，通过本地回环读取的响应字节，与本次构建的入口、主 JS、启动脚本和 FFmpeg 资源摘要相符。|
|SVG、Markdown 1.1.1|通过项目实际安装入口加载两份本地官方产物。下载后导入 Blob 模块时，Edge 分别报告 `script-src-elem` 拒绝，两种预览均未进入渲染。|
|Worker 与视频处理|同源 JS Worker 成功返回消息。Blob Worker 触发 `worker-src` 拒绝。另行启动生产构建的 FFmpeg Worker 并向其传入随包 JS 和 Wasm，初始化返回 CSP 编译错误，视频合并无法通过该前置步骤。|
|图片与视频播放|同源、Blob 和 data URL 的 PNG 均解码为 32×16。同源和 Blob 的合成 WebM 均解码为 32×16，媒体 Range 请求返回 206 和预期的 16 字节。|
|启动与响应安全|在空根节点页面加载真实启动脚本并触发模块加载失败，提示仅显示通用恢复文案。响应中的脚本策略、首页安全头、运行时配置禁止缓存检查通过；本次构建目录中扩展名为 .map 的文件数为零。|

构建显式设置与 Dockerfile 相同的空后端地址。测试只将模板监听地址改为临时回环地址，并为反向代理设置隔离的回环目标。浏览器收到的 CSP 与仓库模板逐字相同。另复跑插件摘要回归 22 项、私有 Bridge 回归 1 项，均通过。

Docker 引擎未运行，本次覆盖从固定镜像层提取的真实 Nginx 运行时，完整 Docker 构建、容器网络、实际 API 上游及公网 TLS 入口仍待验证。正式分发清单与签名 Windows 安装升级同样保留待验。按用户要求，签名验收延期，当前主机缺少隔离 Windows 信任库与安装环境。发布门禁仍返回 1。

## 第三批隔离复测

Windows、Node 24.22.3、独立无头 Edge 158.0.4370.61。使用临时静态根、空 Agent 工作区、随机测试令牌和回环监听端口；浏览器加载了本次构建的官方插件，组件夹具提供节点元数据和宿主 React。HTTP 服务、解析器、净化器和浏览器图像解码器均为实际实现。对照保留了改前文件和本次对应文件的 SHA-256。[逐项结果与产物摘要](docs/audit/movra-security-evidence/local-batch.json)

|发现|改前证据|改后结果|
|---|---|---|
|A21 SVG|用普通圆形 SVG 运行改前插件，宿主 DOM 出现了 `svg circle`。|两种命名空间写法的绿色矩形均得到预期 RGBA 值，宿主无内联 SVG。编辑可读回原文，切回预览恢复图像。|
|A21 Markdown|改前源码从 CDN 动态导入 marked，然后将解析结果直接赋给 `innerHTML`。|本地构建的插件保留标题、表格、代码块、站内链接和禁用的任务框，过滤测试表单、文本输入框及非允许属性。浏览器渲染两种插件时外部请求数为零。|
|A14|改前实际首页缺少三项响应头；启动回退源码拼入 URL 和堆栈。|回环响应含 CSP、nosniff、no-referrer；带查询参数的空页面触发普通异常时仅显示“页面启动失败，请刷新页面后重试。”，已挂载页面保持可用。Vite 生产构建成功，独立浏览器挂载首页并执行 Blob Worker、Blob 模块。|
|A15|改前正常 SPA 和静态 GET 可用；代码直接解码 URL，流未挂接请求级错误处理。|验证了 400、404、405、缺失入口的通用 500、HEAD、目录联接边界与中断下载后的服务存活。临时目录中实际存在的大写扩展名源映射也返回 404。|
|A22|在空工作区启动改前 Agent，普通发现请求即可取得 conversation、clients 和 codexBusy。|匿名、错误令牌、未配对来源和仅查询参数令牌都只得到两个公开字段。本机有令牌以及已配对来源并有令牌时获得详细状态。各响应均禁止缓存，变体路径探测后配对列表保持原值。|

7 项改前观察、26 项改后专项检查、4 项生产 Web 构建冒烟和 4 项持久缓存升级检查通过。升级夹具调用当前 Web 安装、更新和启动加载入口，使用真实浏览器存储与本地插件文件。两个 1.1.0 插件均在摘要变化时要求确认，确认后可升级，刷新后恢复 1.1.1 并注册对应节点。另运行桌面私有 Bridge 回归 1 项、插件完整性回归 22 项，均通过。Agent 原有套件 126 项中 124 项通过，2 项 POSIX 文件权限断言在 Windows 上跳过。插件和注册表隔离安装时 npm audit 均报告 0 项已知漏洞。独立浏览器覆盖 Node 静态入口，签名安装包升级、正式分发清单与实际 Nginx 入口仍待验收。

复核时，在隔离副本按注册表锁文件安装依赖并执行 `node plugins/canvas/registry/build.mjs`。用 `node scripts/serve.mjs <临时静态根> <回环端口>` 加载产物，并用独立用户目录启动 `canvas-agent/src/index.ts`。上表的字段、状态码和像素检查可与 JSON 清单逐项对照。发布门禁实测退出码 1，仍列出 A01、A02、A03、A04、A05、A06、A07、A08、A11、A20、A21。

## 第二批修复后复测

以下结果取自无生产凭据的隔离副本。与首轮审计原始证据对照见 SECURITY_AUDIT.md 的对应编号。[运行摘要及源文件摘要](docs/audit/movra-security-evidence/server-batch.json)

- **A07、A16**。配置套件 30/30。实际 PG 连接经项目 DAL 查询 pg_stat_ssl，信任测试 CA 时为 TLSv1.3，移除 CA 返回 DEPTH_ZERO_SELF_SIGNED_CERT。按生产模式创建 Fastify 应用，登录与注册的无来源、无令牌请求均被来源检查拒绝，可信来源进入正常参数验证。
- **A09、A10**。四次普通密码找回请求获得相同成功响应；本地 webhook 收到三封，真实 SQLite 内仅一个签发记录仍有效。检查了项目关联、无效封面拒绝、迁移预览及部分成功结果。v1 旧用例的虚构封面键令 8 个迁移断言失败，改为经签发、上传、确认流程取得的真实媒体键后通过。
- **A11、A18**。v1 HTTP 整合 112/112，含待审批不得成功结束断言。生成用例通过 HTTP 提交 multipart 到后端，并在本地协议接收端读回参数 n=2、图片字段和文件名；业务字段未转发，SQLite 余额从 10 分变为 5 分。本地接收端测试仅验证转发协议及记账。
- **回归范围**。SQLite 并发 114/114，内置 PostgreSQL 并发 116/116；模型参数 11/11；已确认订单入账与退款用例通过；后端 TypeScript 检查通过。PG 并发套件与 TLS 握手分别运行。管理员 MFA、权威付费 Agent、生产边缘、真实支付升级验收及全产品回归仍开放。此处结果不替代第一批遗留项。

## 第一批修复后复测

[锁摘要、扫描计数、产物 SHA-256 与逐文件测试结果](docs/audit/movra-security-evidence/release-batch.json)。基线对照见后文。

- **依赖与兼容性。** 三份 Web 锁、两份 Agent 锁、桌面及文档锁均未再命中严重或高危。Web 的 Bun/pnpm 各余 1 项中危，npm 余 4 项；桌面 npm 余 6 项中危。Agent 隔离 npm ci 后类型检查通过，126 项测试中通过 124、跳过 2。Web 按文件运行，26 个测试文件中通过 21 个，剩下五个与基线清单一致。隔离 Web Vite 构建成功（静态素材另行复制），文档冻结安装与 Next 构建成功，生成 69 个静态页面。
- **Windows 目录包。** 原产物对比见基线。先用缓存 45.6.0 验证启动链，再按新 npm 锁隔离安装，以 Electron 包附带的 SHA-256 核验 Windows 45.6.1 分发包，使用 45.6.1 重新打包并启动，加载隔离用户目录，渲染进程返回 [200,200,"ready"]。成品的 RunAsNode、NodeOptions、NodeCliInspect 已关闭，EmbeddedAsarIntegrity 和 OnlyLoadAppFromAsar 已开启。正常资源通过，修改内容、额外文件、缺项被拒绝。锁定版本再次通过同一冒烟检查。[Windows 目录包 SBOM](docs/audit/movra-security-evidence/desktop-directory.cdx.json) 包含实际 PE/ASAR 文件摘要及从包内 package.json 识别的组件，库条目的哈希对应其 package.json。压缩 JS 内联入的依赖仍需结合构建锁分析。
- **签名。** Windows 实际接受 OpenJS Foundation 签名的 Node 文件；将预期 Subject 换为不同发布者后拒绝；未签名目录包的 PE 也被拒绝。另生成内存测试证书并签署临时样本，签名者指纹匹配；Windows 信任检查及更新校验拒绝了该自签证书。尚缺 Movra 测试签名安装包与对应更新服务的端到端结果。
- **发布阻断与容器。** 运行 release-gate.mjs 返回 1，列出十个未关闭高危，以及按高危阻断的条件项 A11。缺失 Git 可执行文件时扫描返回 1；隔离仓库中文样本在索引及历史均被识别。对实际仓库运行检查因历史 .backup 路径返回 1。Trivy 配置扫描中 DS-0002 消失，剩余 DS-0026 为低危；Docker 引擎未连接。五份工作流 YAML 可解析，托管流水线未运行。当前结论仍为禁止发布。

## 制品及部署证据

|对象|检查方式|基线结果|
|---|---|---|
|desktop/release/movra Setup 0.1.0.exe|Get-AuthenticodeSignature 与 SHA-256|NotSigned；哈希 1484573069F66F941D3A4F5EC5BCBF1BA5C3A5AE02C48BA9966CB0CE0BAE187E|
|desktop/release/win-unpacked/movra.exe|已安装的 @electron/fuses 读取真实 EXE|RunAsNode、NodeOptions、NodeCliInspect、file 协议额外权限开启；EmbeddedAsarIntegrityValidation、OnlyLoadAppFromAsar、CookieEncryption 关闭|
|桌面静态服务|独立回环端口启动 scripts/serve.mjs，用标准 GET 读取首页后关闭本轮启动的服务|200；响应未提供 CSP、nosniff、Referrer-Policy。检查时 web/dist 下 .map 文件数为 0|
|业务 API 的 HTTP 基线|独立回环端口、临时 SQLite、普通匿名 GET|health 和 CSRF 签发返回 200，账户、资产中心与 Movra Agent 管理配置返回 401。五个响应均含 nosniff 与 CSP，均未显式声明 Cache-Control。需在部署入口复核敏感响应缓存策略|
|部署配置|Trivy 0.77.0 扫描提取的当前工作树配置，识别三个配置目标|根 Dockerfile 命中 DS-0002（高）、DS-0026（低）；docs/Dockerfile 命中 DS-0026（低）。Compose 或平台另设健康检查会影响低危规则的运行时解释。[结果](docs/audit/movra-security-evidence/configuration.json)|
|AST 静态盘点|TypeScript 解析器递归分析 Web、两套后端、Agent、Bridge、桌面、插件和 vendor 中的 JS/TS|654 个文件。定位到 2 个 Function、3 个名为 eval 的调用、22 个 spawn、274 个 queryOne，再按调用方人工复核。调用名统计用于定位，未作全程序污点分析|
|SAST 规则扫描|隔离安装 ESLint 9.39.5、eslint-plugin-security 3.0.1，用 TypeScript parser 对包含脚本的 665 个文件运行 recommended 规则|1,001 条安全规则候选，其中动态属性访问 561、动态文件名 391、静态正则复杂度提示 24、动态正则 25。另有 12 条 React 规则配置诊断。此计数未折算为漏洞；例如金额格式正则也触发复杂度提示。高风险入口的人工核对结果见审计表。[位置及规则](docs/audit/movra-security-evidence/sast.json)|
|密钥扫描|Gitleaks 8.30.1，全 Git refs 加选取的 1,261 个工作树文本；输出脱敏|476 个提交、54 条历史候选，当前 38 条。历史与当前可能重复，不相加。项目自带检查返回成功，但提示历史 .backup、未跟踪图片。未验证候选密钥是否有效。[候选索引](docs/audit/movra-security-evidence/secret-scan-index.json)|

工作树文本提取包含受版本控制及未忽略的业务代码、配置、锁、脚本与文档；排除账号目录、构建目录、依赖安装目录、大型二进制及交接补丁。对抽取的 1,261 份文本另行核对时，与工作树逐文件字节一致。凭据候选仍需由所有者作真实性判定，运行记录不包含匹配值。

## 依赖扫描与 SBOM

运行 npm audit --package-lock-only、pnpm audit 和 Bun 1.3.13 audit。npm 表示被标记的包数量（含继承风险），pnpm 与 Bun 表示各自输出的公告数。多个锁文件代表不同安装路径，不能把下表直接求和当作独立漏洞数。Bun 锁同时用 npm 公告批量接口按版本区间独立核对。公告对应组件与区间见 [依赖明细](docs/audit/movra-security-evidence/dependency-audit.json)，此次扫描输入见 [锁文件摘要](docs/audit/movra-security-evidence/lockfile-sha256.json)。

|目录与锁|严重|高|中|低|
|---|---:|---:|---:|---:|
|web / pnpm|1|11|18|3|
|web / Bun|2|48|75|14|
|web / npm|2|20|12|2|
|canvas-agent / Bun|2|16|32|5|
|canvas-agent / npm|2|6|3|0|
|desktop / npm|0|3|6|0|
|lihuo后端 / npm|0|0|1|0|
|docs / Bun|6|32|19|4|
|plugins/canvas 下 8 份 npm 锁|0|0|0|0|

Web 和 Agent 的严重公告涉及 cross-spawn，部分安装树还涉及 proxy-addr；文档构建另命中 next。修复时应定位完整依赖链，区分打包工具、服务端运行时与实际进入浏览器的代码。Bun 与 pnpm 锁的数字不能相互代替。Web 的 npm 锁生成 npm SBOM 时缺少清单声明的 ffmpeg 包，另有 peer 冲突；多个插件锁也未能独立生成完整 npm SBOM。它们的 audit 结果不能证明锁与清单同步。

Trivy 从 16 个语言依赖文件生成了含开发依赖的 CycloneDX SBOM，记录 4,316 个组件条目（含不同依赖树）。这是源代码依赖清单。桌面安装包中的 Chromium、ffmpeg、操作系统层及最终容器镜像仍需逐产物补扫。Trivy 漏洞库从两个镜像获取分别遇到连接失败和下载超时，未将该项计为通过。[CycloneDX SBOM](docs/audit/movra-security-evidence/sbom.cdx.json)

## 隔离业务回归

以下路径除桌面、Bridge、Web 与本地 Agent 外均位于 lihuo后端/scripts。退出码和断言仅对应当前工作树及所列环境。

|测试|本轮结果|覆盖边界|
|---|---|---|
|billing-async-test.mjs|45 通过|SQLite 预扣、结算、退款、事务与账本|
|concurrency-test.mjs|SQLite 114 通过；独立本机 PostgreSQL 116 通过|含并发资金操作、任务、配额及实际 PG 连接；无外部支付扣款|
|commercial-http-test.mjs|18 通过|本地 HTTP、临时 RSA 密钥、签名验证、商户与金额检查、通知幂等、媒体可见性；未连接支付宝官方沙箱|
|commercial-admin-test.mjs|20 通过|隔离商户端与模拟渠道，退款确认、权益回收、权限和审计|
|v1-integration-http-test.mjs|111 通过|临时 SQLite、HTTP 路由、资产/案例/Agent/后台与模拟网关|
|movra-agent-test.mjs|退出码 0|登录、CSRF、隔离、费用、流式、审批及恢复；本地协议测试上游|
|task-dispatch-test.mjs、task-media-links-test.mjs|13、7 通过|任务分派、产物以及 fencing；未启动真实媒体任务|
|db-config-test.mjs、sql-placeholder-test.mjs、model-params-unit-test.mjs、audit-log-filter-test.mjs|28、61、11、9 通过|配置、占位符、模型参数、审计查询。配置基线包含显式授权不验 PG 证书，故通过也支持 A07 的存在|
|paid-credit-test.mjs|退出码 0|测试订单的积分、生成额度与退款引用|
|web/scripts/plugin-integrity-test.mjs|22 通过|摘要、版本、身份与错误类型；节点渲染的 XSS 边界仍需单独验收|
|desktop/bridge.test.mjs、doubao-bridge/__tests__|1、23 通过|私有通道、协议、请求参数及任务状态；未连接用户浏览器或账号|
|canvas-agent/src 下本地测试|126 项，124 通过，2 跳过，0 失败|工作树的 tsx 安装不完整；复制源码到隔离目录，按 npm 锁安装并补同版 Windows esbuild 测试二进制后运行。未覆盖真实模型、人工审批或操作系统访问控制|
|dal-async-test.mjs|37 通过，2 失败|断言预期 61 张表、62 个索引，实际均为 63；需要核对迁移清单后更新契约或修复架构漂移|
|Web 的 Bun 测试|整套运行时 Bun 1.3.13 崩溃；分文件重跑，26 个文件中 21 个通过，5 个失败|drama-pipeline 缺 localStorage；model-selection 的模型默认值断言失败；stage5-workbench 的音频 handoff 断言失败；stage5_3_3 的 Adapter 错误分类用例超时；stage5_4_1 的源码契约断言失败。未把这些失败全部归因于业务漏洞|

## 尚未满足的验收条件

|范围|已有基线|仍需要的证据|
|---|---|---|
|客户端身份、付费与重放|服务端登录与账务回归、测试 RSA 签名、事务并发已跑|高风险操作绑定请求摘要；正式方案实现后逐项对比副作用、扣费与拒绝结果；官方沙箱对账|
|跨账号数据|商业 HTTP、资产签发、Agent 隔离部分覆盖|资产更新和迁移全部写入口、真实对象存储策略、签名访问过期及缓存隔离|
|桌面与更新|现成包签名状态、真实 fuse 位以及回环 HTTP 可观察|隔离测试证书签名的安装、升级、轮换和失信拒绝；外置资源完整性、权限及两种 Bridge 模式|
|自动化滥用|已核对七类端点已有控制与窗口|用户批准后的流量预算、多实例一致性和共享出口误伤；仅在专用隔离资源上测量|
|网页、Skill、模型与 MCP|静态执行边界和本地协议回归|隔离插件、按任务授予能力、撤销及恢复的系统级验收，真实模型使用测试渠道|
|发布与基础设施|锁文件审计、历史扫描、源 SBOM、配置扫描|最终镜像及二进制 SBOM、完整 SAST 与部署后的被动 DAST、备份恢复、真实入口 TLS 和最小权限。每一项未解决高危均须阻断发布|

以上业务测试不能作为“全业务回归通过”的证明。项目进度文档已核对，本次审计没有完成或上线业务功能，未移动业务待办。
## 本轮集成候选的实际复验

最终 linux/amd64 镜像索引为 `sha256:2640033c8a1b747f7c0385132f958da1b653e3ba26c66bf43d1483dcec725ced`。原始命令、标准输出、失败输出及机器可读结果保存于本机 MovraReleaseEvidence/final-1796707448142。历史结果仍按原输入和原口径保留。

| 实测对象 | 结果及边界 |
|---|---|
| 完整三阶段镜像、Nginx 与 Edge | 默认 101:101，实际 nginx -t、配置和首页权限验证通过；两个新 Edge 会话按批准口径各 16/16，WebM 经随包 FFmpeg Worker 和 Wasm 转 PNG。历史 Blob Worker 口径各 15/16，CSP 拒绝保留。“/_acceptance/”仅挂载本地测试夹具。 |
| 反向代理、数据库与 TLS | 隔离真实后端 /health 返回数据库正常，匿名 /api/me 返回 401。生产模式真实 PG 协商 TLS 1.3，未信任 CA 被拒；同步和流式网关各验证信任、失信、HTTP 与重定向。没有连接生产。 |
| Web、MCP、Bridge、Agent | Web 两轮各 26 文件、312/312；MCP 通过真实 stdio 完成初始化及 34 个工具的清单读取。独立 A03 实验 20 项 HTTP、3 项浏览器、124 项常规通过，2 项 POSIX 跳过；旧端迁移及身份绑定仍开放。代理发行包、桌面私管与文件隔离有独立实测。 |
| 账务和模型 | SQLite、PG 幂等账务各 89/89。商业 HTTP、管理、movra-agent、媒体关联、模型参数和配置脚本均实际退出 0。支付使用测试密钥和本地接口。没有真实支付或真实供应商媒体生成全链路验收。 |
| 供应链 | 本机扫描 17 项可识别锁文件，以及最终运行镜像内 OS 包。按本地库过滤 HIGH/CRITICAL 无命中；保留 SBOM 和工具版本，此结果仅适用于所扫描对象。 |
| Windows 与托管 CI | 已有测试签名成品重新验签仍不受本机信任。外部目录包检查不代表本次最终前端已做可信安装。外部预检脚本对无授权 CI 输入和不可信 Windows 包均实际拒绝。 |
| 类型检查 | Web tsc 未通过：points.tsx 的 PointPackage.creditCents、discovery/recipe.ts 的 Partial<AiConfig> 索引类型两处错误。后端 tsc 本轮通过（旧 Run 最新修复另行复测）。Vite 构建与运行通过不能替代 tsc 结论。 |

原始记录示例：integrated-run/{pipeline.jsonl,acceptance-commands.jsonl,regression.exit,image-vuln.json,permissions-command.json}、webcheck/candidate.json、mcp-1.json、mcp-2.json、gateway-results.json、shared-tree-restoration.json、external-preflight/commands.json。报告不得作为全部业务或发布验收通过的证明。

## 最终集成后的原始结果

| 对象 | 实测结果 | 原始证据（final-1796707448142 内） |
|---|---|---|
| 旧 Run | 冻结版 SQLite V1 124/124，接受上报并可累计；集成版 SQLite V1 129/129，拒绝非零金额，后端类型检查退出 0。收费副作用核对 44/44，PG 的 Agent 专项 43/43。完整 PG V1 在短剧重复集号用例返回 500，未通过，冻结基线亦出现失败。 | final-policy/v1-sqlite.log、backend-typecheck.exit；legacy-guard-1796710293290 的 before-http、http-effects、after-pg-agent、after-final-pg 和 pg-frozen-comparison 日志 |
| Bridge | 独立 HTTP 与桌面私管共 22 项。历史详情、文件、Range 和高清交付从 200/206 变为 404。文件与索引 SHA-256 一致。集成树 Bridge 常规回归 23/23。 | identity-checks/A17-before.json、final-policy/A17-history.json、final-policy/bridge.tap |
| Nginx 与最终 API | 最终后端重新构建，以隔离数据库运行。Web 镜像不变，真实 Nginx 配置通过；Edge 两轮批准口径各 16/16，历史口径各 15/16。隔离上游健康 200，匿名 /api/me 为 401。 | final-policy 的 api-iid.txt、commands.jsonl、acceptance-commands.jsonl、release1.json、release2.json |
| arm64 | 完成本机仿真依赖安装，Vite 转换 8715 个模块。渲染期间引擎失联，重试未找到 dockerDesktopLinuxEngine 管道；缺最终镜像、权限实测、扫描和 SBOM。 | arm64-02e0321c7ae64a03b18b1fdfee580b8e/build.log、build-resumed.log |

新准入协议、真实供应商媒体调用、受信 Windows 安装升级回退及托管 CI 均缺关闭证据。最终发布门禁和变更摘要见 final-policy/release-gate.log、manifest.json。

## 本轮收口记录

| 项目 | 本轮实测与限制 |
|---|---|
| A04 | 现行打包入口的来源/目标、重定向、TLS 与 SSE 通过。冻结基线四个活动请求时第五个为 200，候选为 429；200 MiB 分块上传成功，201 MiB 为 413；压缩响应在解码后达到 200 MiB 停止，后续请求可用；静默 120 秒为 504，125 秒有心跳的流完整。原始输出与 SHA-256 在 docs/audit/movra-security-evidence/a04-proxy-budget.json。 |
| A11、A17 | 当前本地与冻结 SQLite 各为 0 个 SkillVersion。旧 Run 收费副作用 44/44，历史隔离 22 项，SQLite 并发事务 114/114，任务分发 13/13。任务分发验证包括错误 fencing 不落库。 |
| A06 | 用本机临时账本、测试商户和临时账号重跑商业后台 20 项，匿名 401、普通用户 403。未建立平台 Owner，恢复/新鲜 MFA 仅交付设计。 |
| A07 | 隔离部署用测试 CA 建立根/中间/叶证书链；实际网关普通及流式请求均验证合法 TLS 1.3、缺中间 CA、名称错误和不受信根。实际 PostgreSQL 接受完整链并拒绝缺中间 CA 和不受信根。待提供预发 CA 与域名。 |
| A03、A05 | 老启动链接与旧配置清理、断线后新票（Edge 3/3）在身份专项树实测；插件注册归属 10/10，随包插件升级恢复 4/4。以上不覆盖完整设备协议或第三方 SDK 迁移。 |

Windows 系统验签仍拒绝测试签名成品；托管 CI 无授权作业。开发打包边界检查在集成源码退出 0。证据目录为 final-1796707448142/closure-review-1796725486378 和 artifact-verify-1796725569863，另有 a05-ownership-1796725678204/refined 的 Edge 输出。

## A03、A05 集成候选复验

本轮证据目录为 final-1796707448142/revocation-sdk-1796727042194。

- A03。使用临时业务账户、设备 CLI、独立 SQL 库、真实本地 Agent 和 Codex app-server。授权后创建线程，读取真实保存的附件内容，通过工具查询预期画布状态。修改请求体、重复使用授权及缺少授权均被拒。注销前分别签发动作授权，注销后依次访问线程、附件和工具均为 403；SSE 关闭，真实 Edge 使用生产请求封装再次申请授权为 401。Edge 正向测试经过真实回环网页和 API 上游。原始输出为 edge-ver2.log 与 revocation-recheck.log。测试附件内容为合成字节；模型不访问真实服务。
- A05。Edge 对五个随包 JS 模块逐个安装，九个仓库旧模型模板的文本保留及声明转换通过；非官方 template 声明保留历史文本和编辑能力。图片、文本、音频、图片编辑、视频的业务调用及最终流水见 [逐项迁移与账本](docs/audit/A05_插件逐项迁移与账本.md)。integrated-migrations/migration-results.json、integrated-video-settlement/ledger.json、matrix.json、settlement.json 为浏览器及数据库原始结果。
- 合并后 Web 两轮各 26 个测试文件、312/312。后端类型检查通过。Web 类型检查仍报 points.tsx 的 PointPackage.creditCents 及 discovery/recipe.ts 的 Partial<AiConfig> 索引两处错误。同一候选尚无最终多架构镜像、可信 Windows 安装升级回退或托管 CI 通过证据。
- 首轮浏览器测试夹具虚拟页面触发 Edge 回环地址空间权限拒绝。最终改用独立真实回环网页服务；未停用浏览器安全检查或放宽应用 CSP。首轮图片编辑验证暴露了 fetch(data:) 与 multipart Content-Type 错误，已修复并以同一模型价表结算。
