# Movra 安全审计

托管 CodeQL 在提交 6cb843c 通过。发布关闭证据和 Git 历史扫描仍阻断。后续提交以各自作业结果为准。[托管结果](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48273709767)

A20 已按两份候选镜像的原生容器结果关闭。A12 新增 Linux 持久卷回归，Redis 收到 SIGKILL 后重新创建容器，在同一 AOF 卷恢复已确认请求、幂等状态和租约，释放后并发归零。该用例覆盖进程异常退出。Bun 固定版本安装及冻结锁审计已在托管环境通过。参见 [A20 证据](docs/audit/movra-security-evidence/a20-native-images.json)、[Linux 配额恢复](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48267703991) 和 [Bun 作业](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48267703828/job/148177240124)。

当前 A01–A22 判定应结合最新验证记录。A06 已完成本机 MFA 与双人恢复；A17 已完成本机授权及合成高清任务租约检查；A08 的旧 amd64 归档复扫为零高危和严重项。旧表中的早期发现继续保留供追溯。

A17 的服务端、Bridge 和 Web 已集成。SQLite、PostgreSQL 回环 HTTP 各 16/16，集成树 SQLite 再验 16/16。最终生产 UI 在 Edge 显式选择已登记项目并显示 Bridge 在线；同浏览器协议夹具使用真实控制面与 Bridge 完成免费登记、上传及参数校验失败后的再次上传，归属和账本核对通过（5/5）。独立回环与 Windows 私有管道在真实后端上的传输检查共 9/9，覆盖授权上传和创建参数被拒后的再次操作；Bridge 常规套件 27/27。Web 严格类型检查退出 0，按文件回归 26/26、312 项通过。已交付媒体、高清结果、重启接管及上游副作用仍待端到端验收。 从集成树重新构建的 Web 在 Windows Nginx 下原始矩阵连续两轮 15/16，同源 Worker 批准口径连续两轮 16/16。1,068 个生产文件与被测目录逐字节一致；另有 17 个验收辅助及官方插件文件来自隔离夹具，正式插件分发仍待验。

## 当前发布结论

A12 在独立回环 Redis 7.4.11 Windows 移植版完成 AOF 重启实测。业务配额重启前后均为 1 次请求、1 个图片并发；重复请求未重复计数，释放后并发归零。两个先后启动的 Fastify 实例访问真实 HTTP 入口，跨 Redis 重启后同一 IP 窗口计数从 1 变为 2，剩余时间从 59990 ms 降至 57038 ms。未调整生产阈值。Linux 发行镜像持久卷、掉电恢复及正式部署仍待验。

本机 Windows Nginx 1.30.8、Edge 与隔离 Fastify 的两轮原始检查均为 15/16，唯一未通过项是页面创建任意 Blob Worker。同源静态 Worker 的批准口径两轮均为 16/16，FFmpeg 通过。旧版 Web 资源在同一 Edge 配置中返回 401；升级后显示重新配对提示，清除旧凭据并保留无关参数。当前两个积分订单人工操作在数据库事务内复查管理员会话，合成订单确认、退款和注销回归 11/11。 各项的制品范围与未验条件见[验证报告](SECURITY_TEST_REPORT.md#当前集成候选复验)。

发布门禁仍阻断 11 个编号。当前候选的逐项结果和未验收条件以[本轮集成复验](SECURITY_TEST_REPORT.md#当前集成候选复验)为准。A03 已完成本机双实例失联与撤销复验，A05 已核对本地平台及 BYOK 两类流水，A06 已集成管理员 WebAuthn 登录、敏感管理写操作的请求绑定验证、独立 Owner 恢复及旧会话和已登记设备撤销。A12 完成两种数据库的孤儿对账。A19 两库的历史命中仍待处置，旧 amd64 归档的扫描结论仅适用于该摘要。桌面构建依赖 minimatch 9.0.9 与 10.2.6 命中 CVE-2026-118764。GitHub 的 npm 评级为中危，CycloneDX 也收录 Alma、Oracle 和 Rocky 的高危评级。已核实的稳定父包不接受修复版 11.0.1，A08 维持阻断。 当前管理员商业链与撤销竞态复验见测试报告。以下记录保留各批次的适用范围。

**初次审计的冻结基线。** 当时分支 `feature/lihuo-v1.0-integration`，HEAD `127f6ddc82a4c979380591c7d4fccf409be94aae`。审计对象包含当时工作树中的未提交和未跟踪源码。单独检出 HEAD 无法复原这个版本。以下为第一阶段发现，均未作为修复交付。

第一批修复复测见 [安全验证记录](SECURITY_TEST_REPORT.md)，本表保留改前风险和证据。

第二批服务端改前发现继续保留；A07、A09、A10、A16、A18 的本地复测及 A11 的部分修复见 [测试报告](SECURITY_TEST_REPORT.md)。

第三批已复测 A14、A15、A21、A22。官方 SVG 和 Markdown 插件 1.1.1 已在隔离浏览器通过渲染验证，Node 静态服务已验证异常处理，匿名 Agent 健康响应仅含 `ok` 和 `protocolVersion`。原表保留改前评级。旧版缓存已验证可经摘要确认升级，用户未升级时仍会加载旧实现。修改前 Nginx 阻断了两个官方插件、Blob Worker 和 FFmpeg Wasm 编译。本轮修复与复测见下表。正式分发与整体验收仍待复核，A21 继续参与发布阻断。[第三批证据](docs/audit/movra-security-evidence/local-batch.json)

## 并行集成后的逐项判定

发布继续阻断。下表按原发现编号核对修复、隔离验证和发布条件。“本地通过”指表内列出的场景，正式成品和外部环境单独验收。[并行验收证据](docs/audit/movra-security-evidence/parallel-integration.json) · [Bridge 运行证据](docs/audit/movra-security-evidence/bridge-workflow.json)

|编号|当前判定|证据与仍需验收的条件|
|---|---|---|
|A01|阻断|Windows 安装、可信签名、升级和回退缺少隔离环境的端到端证据。|
|A02|部分修复，阻断|目录包已验证 Fuses 和额外资源摘要；签名安装成品、安装目录 ACL 仍待验。|
|A03|本地双实例通过，发布阻断|设备绑定、票据、防重放、断连与撤销已有本机证据；本轮移除启动日志中的连接令牌。可信安装升级仍待验。|
|A04|本地发行候选已验收|受限来源与目标、地址解析、重定向、TLS 和 SSE 在打包产物上实测。200 MiB 上传/解码响应、进程并发 4、空闲 120 秒均已执行边界回归，见 docs/audit/movra-security-evidence/a04-proxy-budget.json。|
|A05|SDK 2 与账本已实测，保留发布阻断|第三方声明走受限宿主渲染和既有收费入口；九个历史模板和五个官方插件在 Edge 验证。外部自定义脚本迁移及最终分发见专项报告。|
|A06|隔离环境通过多项控制，发布阻断|WebAuthn、独立 Owner 恢复、会话撤销已验；合成退款在 SQLite/PostgreSQL 各 21/21，Linux 后端容器验证只读名录及重建轮换。生产 Owner 身份与初始化交接未验。[Owner 验收](https://github.com/murongyunwei520-maker/lihuo/actions/runs/48269817024/job/148184477491)|
|A07|隔离 TLS 通过，保留发布复核|目标 CA 正向与不信任 CA 拒绝证据见服务端批次；生产证书链及运维入口待核实。|
|A08|部分通过|原生双架构镜像构建、Trivy、npm 与 Bun 高危门禁、仓库 CycloneDX 已通过。桌面最终制品、历史扫描与整体 CI 仍阻断。|
|A09|本地通过|找回密码按签发事件计数，四次请求只产生三封测试邮件。|
|A10|本地通过|资产项目、封面归属和迁移通过隔离 HTTP 验证；外部存储策略仍需部署验收。|
|A11|部分修复，付费执行阻断|会话仅能登记免费步骤，服务端拒绝非零费用及批准历史收费步骤。两库均无已批准的 SkillVersion 收费映射。[调用链](docs/audit/A11_计费调用链.md)|
|A12|共享配额与进程异常恢复通过|Linux 实测 SIGKILL 后重新建容器，从同一 AOF 卷恢复请求、幂等与并发租约并释放。既有双实例 HTTP 复验已通过。物理掉电及生产部署未验。|
|A13|部分修复|权限检查限定主窗口、主帧与来源，真实 Electron 五项通过。签名包中实际粘贴及用户手势待验。|
|A14|本地入口通过|桌面静态服务与实际 Nginx 验证通用启动提示。Nginx 生产首页保持既有脚本策略。|
|A15|本地通过|畸形路径、流中断、HEAD 和目录边界均经过实际 HTTP 测试。|
|A16|本地通过|生产模式下对登录、注册的来源与 CSRF 约束已走真实后端请求验证。|
|A17|部分通过，发布阻断|普通媒体在实际 Bridge 重启后凭新授权取回，TCP 与 Windows 私有管道各 14/14；跨用户、撤销票据、旧索引和篡改内容拒绝。执行中任务接管、高清升级重启和真实上游副作用仍待验。[专项记录](docs/audit/A17_Bridge归属与隔离.md)|
|A18|本地通过|multipart 生成参数及账务通过隔离服务端验证，真实供应商兼容性待验。|
|A19|历史扫描阻断|历史清单去重后 53 个定位，52 个已归类。共同历史中的第三方 HTML writeKey 待来源方确认；历史 5 个备份路径触发既有门禁。|
|A20|指定镜像已关闭|两种架构均在移除所有 capability、开启 no-new-privileges 的环境下以 UID 101 成功运行，首页只读、nginx -t 与 HTTP/CSP 通过。[证据](docs/audit/movra-security-evidence/a20-native-images.json)|
|A21|随包插件通过，分发待验|SVG 和 Markdown 1.1.1 在真实 Nginx 下经现有安装器运行，摘要不符时拒绝。旧版持久缓存到实际分发成品的验收仍保留。|
|A22|本地通过|匿名、错误来源和仅查询令牌只能获得公开健康字段；配对且持令牌的诊断可用。|

## 范围与证据

以客户端可修改、网络请求可重放、本机普通进程与其他用户互不信任为前提。递归盘点业务源文件、脚本、依赖锁和配置，对授权、费用、存储、工具执行、IPC 和发布入口人工追踪。检查了 web（含管理后台）、desktop、lihuo后端、旧 server、canvas-agent、canvas-proxy、doubao-bridge、plugins、vendor、Docker、Nginx、Vercel、GitHub Actions。账号档案、真实密钥及用户浏览器未用于测试。构建副本与原始源码分开，既有安装包单独取证。第三方二进制未逐个逆向；未完成所有入口的动态覆盖。报告内“高”表示在所列前提下可能影响关键资源，“严重”依赖公告沿用扫描器评级。未将依赖命中计成已利用的线上漏洞。

参照 [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/)、[OWASP API Security Top 10](https://owasp.org/API-Security/)、[CWE](https://cwe.mitre.org/) 和 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security)。下表的 API1/2/4/5/6/7/8 分别对应对象授权、身份认证、资源消耗、功能授权、敏感业务流程、SSRF 和配置。本轮未做 ASVS 等级认证。

## 已定位问题及修复方向

|编号及评级|基线位置与证据|影响范围及成立条件|建议修复与验收|
|---|---|---|---|
|A01 高 · CWE-494/347|实际 Windows 安装包 NotSigned。desktop/package.json 的发布配置未强制签名。desktop/main.mjs:273 从环境取更新地址，未限定 HTTPS。electron-updater 的 NsisUpdater.verifySignature 在缺 publisherName 或缺 app-update.yml 时返回 null|分发来源受污染或启用缺乏身份约束的更新源时，无法依赖发布者身份判断安装内容；无线上更新服务取证|用受信任证书签名安装包和程序；将许可发布者及更新源绑定到签名版本，缺配置即拒绝更新。用隔离测试证书验证信任、轮换和撤销|
|A02 高 · CWE-353|实读 movra.exe 的 ASAR Integrity、OnlyLoadAppFromAsar 均关闭；NodeOptions、Inspector、RunAsNode 开启。desktop/package.json 的 extraResources 单列 Bridge、服务脚本、网页、浏览器及 ffmpeg|本机资源被替换后可进入有 OS 权限的辅助进程。仅翻转 ASAR fuse 覆盖不到外置资源|先迁移依赖 RunAsNode 的两条启动链，再启用兼容 fuses；外置可执行资源绑定已签名清单、安装目录 ACL，启动及更新前验证|
|A03 高 · API5 / CWE-269|canvas-agent/src/server/http.ts:355、475 接受页面指定权限模式；canvas-agent/src/agent/codex-client.ts:791、808 将 full 映射到无沙箱、无需审批。http.ts:447、546 输出连接 token 且接受查询参数凭证|已配对页面或持有可复用凭证的主体可要求提升本地执行能力。stdout 收集、URL 日志可扩大影响|权限上限保存在本机受信任控制面；敏感能力单次本机确认；配对码与短期能力票分离。事件流独立短期授权，保留消息三元归属|
|A04 高 · API7 / CWE-918|canvas-proxy/index.js:9、26、77 接受 HTTP(S) 目标并跟随重定向，通配 CORS，请求体拼入内存，日志含 target|启动过渡代理的主机；回环监听仍允许本机调用。具体网页可达性取决于浏览器本地网络策略|受信任目标与来源分别授权，逐跳校验并固定地址，丢弃无关凭证，流式计量；保留合法代理工作流|
|A05 高 · CWE-829 / 94|web/src/lib/canvas/plugin-loader.ts:12、57、72 在页面执行插件，预期摘要可选；web/src/services/api/model-plugin.ts:118 的脚本参数含 apiKey|用户装入不可信插件或模型脚本，且部署 CSP 允许执行时，可接触 DOM、会话内数据或脚本参数。未证明默认安装即触发|签名发布目录，隔离插件 origin，能力代理逐项授权；密钥只在服务端使用。对现有合法插件和 CSP 做共同验收|
|A06 高 · API2/5|lihuo后端/src/http/context.ts:46 只按管理员会话与角色放行。未在后端认证入口找到二因素或敏感操作的新鲜认证约束|单个管理员会话失陷可波及渠道管理、账务和用户权限。不能据此断言未登录者可访问后台|管理员 WebAuthn / 企业身份系统，角色拆分；退款、提权、改渠道与二次认证绑定，一次性消费并记录操作者|
|A07 高 · API8 / CWE-295/319|lihuo后端/src/env.ts:494、573 对 PG 不验签和 legacy 网关 HTTP 有生产例外；src/dal/postgres.ts:64 根据配置关闭验证或 TLS|启用对应配置时数据库身份或上游凭据缺少传输保护。实际生产参数未知|生产网络连接强制验证证书和 TLS 1.2+；内部 CA 注入信任库；数据迁移、worker 和运维 CLI 走同一约束|
|A08 高 · CWE-1104|Web、桌面、Agent 和文档依赖锁有严重或高危命中。四个发布 workflow 未发现 SCA/Secret/SAST 准入依赖；Docker、Pages 和插件路径存在非冻结安装|构建器、CI 或运行时代码，具体可达性随安装路径变化。详见测试报告逐包公告|按真实入口统一冻结锁，隔离评估直接与传递依赖升级。自动扫描失败或有严重/高危即禁止出包及推送制品|
|A09 中 · API6 / CWE-799|lihuo后端/src/modules/auth.ts:197 起，找回密码按 password_resets 现存行数统计过去一小时，随后删除未用记录再插入新记录|连续申请时未用记录被替换，无法稳定落实注释中的 3 封/小时；还有独立 IP 限流。未实际发邮件|独立保留发送事件，事务内锁账号或邮箱后计数；外部统一返回并保持账号不可枚举|
|A10 中 · API1|lihuo后端/src/modules/asset-center.ts:115 创建时核对项目归属，150、277 更新及迁移直接取 projectId；若干封面引用只检查字符串|可写入不一致的对象关联。媒体签发独立检查用户，未证实可读取其他账户内容|所有写入口复用项目与媒体归属校验；覆盖 create、patch、迁移和恢复，保持资产格式|
|A11 中，接付费执行器前按高危阻断 · CWE-807|lihuo后端/src/modules/agent-skill.ts:193–218、255–262 允许 run 所有者上报 costCents、requiresApproval 和终态，包含 waiting_approval 的完成分支。另有独立的 movra-agent 后端状态机|可破坏旧 run 表的费用和审批记录可信度；该路径是否能触发真实模型调用、扣款或资源交付未获证实|worker 独立身份和任务票；成本依服务端价格，审批依服务端策略。将展示回执与权威状态分开，条件更新并校验受影响行数|
|A12 中 · API4|lihuo后端/src/app.ts:60 默认进程内 IP 限流；modules/generate.ts:45 进程内同步并发 Map。multipart 在平台并发准入前读入内存。下载签发缺少独立字节预算|多实例容量不能由单实例数字推算；大请求可能在业务入场前消耗内存，下载直链另涉及对象存储流量|入口流式计量和集群原子准入，按操作区分读取、轮询、提交和下载。具体建议见下表|
|A13 中 · CWE-862|desktop/main.mjs:138 会话级权限处理仅查权限名称，含剪贴板读取，没有按请求来源授权|依赖渲染器、iframe 的浏览器权限策略。未读取用户剪贴板|同时核对发起窗口、实际请求 origin 和必要用户手势。需覆盖合法导演页、粘贴和全屏|
|A14 中 · CWE-209/693|scripts/serve.mjs 实际首页响应缺 CSP、nosniff、Referrer-Policy；web/index.html 的内联启动异常显示完整 URL 与堆栈。nginx.conf.template 的 script-src self 与内联脚本不匹配|桌面、本地静态服务和 Nginx 的保护不同；错误截图可能包含验证/重置链接|启动提示不含查询参数、凭证和堆栈，提取为外部脚本；按部署入口验证策略、图片/视频、Worker 和插件|
|A15 中 · CWE-248|scripts/serve.mjs:134 在请求回调直接解码路径，无异常处理；文件流错误也没有监听|本地静态进程的可用性，外部可达性取决于监听配置。静态判定|错误路径返回 400、流异常释放资源；正常页面、SPA 回退和 Bridge 回归|
|A16 中 · CWE-352|lihuo后端/src/core/csrf.ts:73 和 env.ts:205 允许关掉 token 检查；登录注册的无 cookie 分支也未要求 originOf 有结果|部署降级风险，是否能跨站写入还取决于 Cookie、Origin 及浏览器；未认定跨账号漏洞|生产 fail closed，按路由显式区分无状态签名及会话操作；对登录 CSRF 补服务端绑定|
|A17 中 · CWE-345|doubao-bridge/server.mjs:218、1643 独立 HTTP 模式依赖回环 Host、Origin 和来源地址，允许配置公共网页来源；恢复产物按 jobId。桌面托管模式另有私有管道与启动密钥|多本机主体共享账号态时，回环地址不能代表任务所有者。未发现本次跨账号实读证据|独立模式也做用户配对和短期任务授权，资源访问绑定用户、账号、操作；保留现有任务与产物协议|
|A18 中 · CWE-20|lihuo后端/src/modules/generate.ts 的 legacy multipart 回退使用原始 fields 构造上游表单；前面已生成 enforcedFields|只影响走 legacy 的 multipart 路径，强制值与传给上游的值可能不同。未证明产生额外费用|所有 adapter 及 fallback 共用经校验的参数，文件另走明确的白名单|
|A19 中 · CWE-252|scripts/security-check.mjs:29 在 Git 枚举错误时返回空串；ls-files 按行解析且未禁止非 ASCII 路径转义。主要后端目录含中文|规则扫描可能漏掉文件；既有 Git 历史还包含 .backup 路径|用 NUL 分隔并让读取失败阻断；单测中文及特殊文件名；发布制品与完整 Git 历史分别扫描|
|A20 高（配置扫描评级）· CWE-250|根 Dockerfile 最终 nginx 阶段没有声明非 root 用户；Trivy DS-0002 命中。compose 的 web 端口为 3000，无特权端口依赖|镜像默认启动身份有过多权限，实际容器覆盖、挂载权限及 worker 身份未经验证|使用非 root 运行镜像；为模板渲染、config.js 和缓存单独分配可写目录；以最终镜像检查 UID、能力集与启动健康|
|A21 高 · CWE-79|plugins/canvas/svg/src/index.tsx:70 将节点或上游内容直接写入宿主 DOM；plugins/canvas/markdown/src/index.tsx:61 将 marked 输出直接赋给 innerHTML，解析器从仅锁主版本的 CDN 加载|已启用相应插件时，导入或共享的节点内容可成为持久化活动标记；运行影响取决于宿主页 CSP。这一输入边界与插件文件本身的摘要是否正确无关|SVG 用惰性图片上下文或专用 SVG 白名单净化；Markdown 输出用成熟 HTML 净化器后渲染，解析器纳入锁定构建。验收常规图形、链接、表格、代码块及受限属性|
|A22 中 · CWE-200|canvas-agent/src/server/http.ts:133 在 token 中间件前开放 health，setCors 对该路径允许任意来源；canvas-agent/src/canvas/session.ts:81 返回 conversation 快照|能访问本地服务的调用者可获得线程标识、MCP 启动状态、失败原因等元数据；未确认可读聊天正文|匿名健康信息仅含服务标识与存活状态，详细诊断须认证。测试仍能完成发现与配对，详细状态只在已授权会话可见|

Gitleaks 在 476 个历史提交中报告 54 条候选，当前抽取的文本中报告 38 条。当前候选有 33 条位于测试源码、4 条位于文档、1 条位于临时生成的 JS。路径分类只用于安排复核。尚无证据确认生产凭据泄露。请在内部由凭据所有者核对指纹和签发记录，确认真实凭据后先撤销、轮换并核查使用日志，再单独决定历史处置。本报告随附仅含路径、行号、规则和提交号的索引。[候选位置](docs/audit/movra-security-evidence/secret-scan-index.json)

## 现有限流与拟议默认值

以下是代码默认值。未读取用户私有环境文件；实际部署值需由运维以脱敏方式核对。普通业务路由使用 Fastify 全局 240 请求/分钟/IP，health 例外；路由自定义配置会覆盖对应限制。可信代理配置决定 IP 的意义。下表建议仅供确认，无配置变更。

|业务|当前策略和证据|建议的起始值、超限响应|
|---|---|---|
|注册|auth.ts:105，10/分钟/IP，注册开关、邀请码，注册事务后发信；可配置赠额|保留分钟阈值，增加 20 次/小时/IP 观察阈值；共享 NAT 先挑战；拒绝时 429，不建号、不发赠额|
|验证码与密码找回|注册、重发共用账号 3 封/小时的验证邮件事务；验证提交 10/分钟/IP，找回 5/分钟/IP，重置 10/分钟/IP；找回发信见 A09|账号或邮箱 3 封/小时，60 秒重发间隔，先修计数生命周期；匿名发信统一成功文案，IP 超限 429。验证错误不给出已注册信息|
|登录|20/分钟/IP；用户名＋IP 失败 8 次/300 秒，429。生产仍需可信代理|保留已有窗口，另按账号累计 10 次失败/15 分钟触发挑战，避免按用户名永久锁号；设备标识只作信号|
|图片生成|平台同步每用户每进程并发 3；余额与权益检查；日消费上限默认 0（不限）。BYOK 独立默认 QPS 5、突发 10、图片并发 3、图片 100/日；生产 Redis|平台先维持 3 并发，改为集群总计；新增提交 12 次/分钟/用户观察，轮询另计。超限 429，准入失败不占权益、不预扣|
|视频生成|tasks.ts:185 按用户行锁、活跃状态数限 3，事务内先占位；Bridge 同账号 DOUBAO_MAX_PARALLEL 默认 1，不同账号可并行|保留既有租约及并发 3，新增提交 6 次/分钟/用户观察；超过返回 429，不创建上游任务；重复同一业务请求返回原任务|
|Agent|movra-agent.ts:119 单用户运行中数量上限 3，单轮费用及模型调用数由管理端配置；初始为 0。旧 run 与本地 Agent 不共享此策略|保留已有轮预算，额外发起新轮 10 次/分钟/用户；审批/取消不消耗新轮名额；超限 429，服务端记录规则、费用维度|
|下载|media.ts:187 所有者校验后签 URL，默认 900 秒；签发上传 60/分钟/IP、200/日/用户并非下载限额。S3 直链不经过 Fastify|下载签发 60 次/分钟/用户，初始 4 个并发传输/用户作为观察值；大视频按实际输出字节监测，Range 续传合并计量，需在 CDN/对象存储侧执行；命中硬限时 429|

建议由可信入口输出 Retry-After（秒），匿名邮箱路径维持一致外观；Redis 原子计数区分 IP、用户、操作和成本。高成本写操作在计数器不可用时返回可重试 503，不发起上游请求；登录恢复和只读下载按业务影响单独确认降级策略。先在隔离环境检查共享出口、移动网络、批量创作、视频 Range 和监控误报，再确认硬限。WAF、DDoS、Bot Management 只使用已有环境或自建规则评估。

## 已有控制与尚待验证的边界

- **A08 补充。** `scripts/install-director.cjs:12` 与 `scripts/install-director-3d.cjs:12` 拉取可变 main 分支的 ZIP，直接解包后执行外部项目的安装和构建，子进程继承构建者环境。这个风险独立于锁文件中的 npm 公告。固定经评审的 commit 与源码摘要，在无生产密钥的临时构建环境执行，验证最终嵌入网页的资产清单。
- **会话生命周期。** `lihuo后端/src/core/session.ts:109` 在剩余期限小于一半时延长数据库到期时间，沿用相同令牌。对仍活跃的被盗会话，默认 168 小时不能视为绝对截止期。建议单独设置管理员会话绝对期限、敏感操作的新鲜认证与轮换，先确认时限及恢复体验。

- 后端由 Cookie 加载服务端会话，角色取自数据库，随机令牌仅保存哈希；默认会话 168 小时。签入和撤销路径已存在。需要验证轮换、管理员恢复、会话盗用后撤销时间及并发失效。
- 支付通知在 core/alipay.ts 校验 RSA2、重复字段、app_id 与 seller_id，订单模块核对金额与状态；跨营运环境有模式记录。余额、预扣、退款与租约用真实数据库做了回归；真实支付沙箱、异常回滚对账尚缺整链路验收。
- media 签发、提交、下载检查归属、大小、类型和有效期；S3 签 PUT 使用 IfNoneMatch。discovery 已发布媒体走案例所有者和 MIME 核对。S3 策略、备份恢复和 CDN 缓存隔离须在隔离基础设施验收。
- 新业务后端 Provider Adapter 校验并固定解析后的地址，HTTPS 保留原域名校验，拒绝携凭证跟随重定向；对旧 server、legacy gateway、canvas-proxy 必须分别判定。部署不能将新后端鉴权结论套用到旧服务。
- 渠道及 BYOK 用 AES-256-GCM 与不同 AAD 绑定。仍需验证主密钥轮换、旧密文解密、最小授权及灾难恢复。未验证 TLS 边缘配置、证书续期、数据库角色与网络 ACL。
- Electron 已开启 sandbox、contextIsolation，关闭 nodeIntegration；preload 暴露指定的 status/retry，IPC 有窗口及 frame 检查。须验收签名更新与外部资源，含合法升级、回退、被撤销证书及国产网络环境。
- 数据库语句抽查使用参数绑定；动态排序、过滤和批处理须逐调用点确认。没有将关键字扫描阴性作为全项目无注入、XSS、原型污染或 RCE 的依据。
- 对客户端混淆、Rust/WASM、证书固定和 DPoP 的取舍及发布条件见加固方案。外部网页、模型文本、工具响应与 Skill manifest 均需按不可信数据处理。已签名 Skill 仍需运行时能力授权。
## 本轮发布审计补充

当前候选逐项原因、已修复范围和剩余风险见 [发布遗留风险](SECURITY_REMAINING_RISKS.md)。该清单与[本轮测试](SECURITY_TEST_REPORT.md)一起阅读。A11 的实际收费执行器、两套价表、本地已发布版本清册和绑定缺口见[计费调用链](docs/audit/A11_计费调用链.md)。禁止用客户端步骤费用、项目所有者或本机 Bridge 任务 ID 替代服务端收费、恢复审批或跨用户任务授权。

A17 的四个实际入口、历史隔离范围与待评审登记流程见 [Bridge 归属与隔离](docs/audit/A17_Bridge归属与隔离.md)。A11 的收费防线已集成，旧 Run 当前获准的付费动作数量为零。

## 本轮收口记录

A04 的代理流量预算已由负责人批准，并在本地 npm 归档重新核验。设备根信任、SSE 撤销和新版插件 SDK 获准实施，仍须以候选的端到端验证核销。管理员恢复设计已批准，当前集成与实测范围见本轮报告。见 [平台 Owner 与恢复审批](docs/audit/A06_平台Owner与恢复审批.md)、[Bridge 登记与 fencing](docs/audit/A17_Bridge归属与隔离.md) 和 [旧 Run 计费链](docs/audit/A11_计费调用链.md)。
