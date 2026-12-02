# v0.6.11 安全审计修复报告

## 已修改

- `src/modules/point-shop.ts`：订单插入语句补上 `credit_cents` 列，与已有参数及快照值对应。
- `src/modules/generate.ts`：生成价格列表等待数据库查询完成后再返回。
- `src/modules/media.ts`：上传配额检查和签发记录放进事务，并锁定用户行，避免同一用户并发申请时同时通过额度检查。
- `src/core/storage.ts` 和 `src/modules/media.ts`：本地上传使用独占创建，S3 预签名附带 `If-None-Match: *` 条件，避免已有对象被同一上传地址覆盖。S3 服务端须支持该条件且跨域配置允许此请求头，尚未实测。
- `canvas-agent/src/server/http.ts`：本地图片读取和定位文件限制在当前 Agent 工作区，先解析符号链接；这会拒绝工作区外的附件路径。尚需完成路径绕过测试及前端体验验证。
- `scripts/security-check.mjs`：检查仓库内实际业务后端目录和已跟踪的业务后端数据路径。
- `scripts/order-http-test.mjs`：通过 Fastify HTTP 注入测试真实订单创建及价格列表响应，使用内存数据库，已通过。
- `doubao-bridge/server.mjs`：生成任务附件限制在选定账号的上传目录内，解析符号链接后校验；已通过语法检查，尚未进行接口回归。
- `doubao-bridge/server.mjs`：检测到账号哈希端口冲突时拒绝复用；这是临时阻断，不是动态端口分配，也不能验证被其他程序占用的端口身份。语法检查通过，缺账号碰撞与真实浏览器回归。
- 根目录 `.dockerignore` 排除整个业务后端构建目录，业务后端 `.gitignore` 和 `.dockerignore` 排除所有 `.env*`（保留示例）。
- `canvas-agent/src/agent/claude.ts`：禁用 shell 并通过标准输入传递提示词；Windows 查找原生程序或 npm CLI。尚需在真实 Windows Claude 安装环境验证。
- `canvas-proxy/index.js`：启动时仅允许绑定 IPv4/IPv6 回环地址；以 `0.0.0.0` 启动时验证已拒绝。鉴权和 SSRF 防护仍未实现。
- `src/app.ts`：请求日志不再记录 URL 查询参数，避免写入媒体签名等凭据。
- `scripts/media-security-http-test.mjs`：SQLite 内存库和临时媒体目录下，并发配额及本地上传地址重复使用回归通过；不代表 PostgreSQL 或 S3 已验证。

本轮后端 TypeScript 检查通过。上传并发仍缺 PostgreSQL 多连接回归测试，S3 条件写入尚未实测。

## 尚未完成

- 其余修改仍缺对应安全回归、集成测试和构建。
- canvas-proxy 的鉴权与 SSRF 防护、插件脚本隔离尚未修复；豆包 Browser Bridge 其他文件访问路径仍需审查。
- 豆包多账号端口和身份校验、跨实例并发限制尚未修复。
- 独立业务后端 Git 历史包含 `.env.docker`。若历史或源码包曾被他人获取，需轮换其中的 `LIHUO_ADMIN_PASSWORD`、`STORAGE_SECRET` 和 `LIHUO_INVITE_CODE`，并检查对应管理员账号及数据库是否已泄露。未核对其他凭据是否也曾出现在源码包中；密钥轮换和历史处理未执行。

当前不应将这次修改视为安全审计完成，也不能据此开放收费内测。
