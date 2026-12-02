# P1-2 BYOK 用户自带密钥 · 验收报告

分支：`feature/p1-byok`（后端）
基线：`feature/p1-channel-management@455985d`
提交：`12297e6`（设计）→ `b4a5b5a`（实现）→ 后续提交见 §9
状态：**已完成，暂停等待验收**；未部署、未推送远程，未开始 Agent。

---

## 1. 交付概览

在 P1-1 渠道中心之上增加一条与平台渠道完全隔离的调用链路：

| | PLATFORM | BYOK |
| --- | --- | --- |
| 密钥来源 | `channels.api_key_cipher`（平台） | `user_api_keys.api_key_cipher`（用户） |
| 主密钥 | `LIHUO_CHANNEL_KEY_SECRET` | `LIHUO_BYOK_KEY_SECRET`（生产强制独立） |
| 加密 AAD | `channel:<id>:v<version>` | `byok:<id>:v<version>` |
| 选路 | 优先级/权重/健康/并发 | 不选路，直接用该 Key |
| 故障切换 | 有（按操作分级） | 无 |
| 计费 | 预扣 → 结算，扣平台额度 | 不扣额度，`cost_cents=0` |
| 渠道成本 | 写入 `channel_model_usage_daily` | **不写** |
| 用量口径 | `key_source='platform'` | `key_source='byok'` |

---

## 2. 数据流与数据库

### 2.1 请求字段

```jsonc
// 平台（缺省即 platform，行为与之前完全一致）
{ "model": "gpt-4o-mini", "messages": [...] }

// BYOK
{ "model": "gpt-4o-mini", "messages": [...], "keySource": "byok", "apiKeyId": "uk_xxx" }
```

- `keySource=byok` 且不带 `apiKeyId` → 使用该用户的默认密钥；没有默认密钥 → 400 `byok_no_default_key`。
- `keySource=platform` 却带 `apiKeyId` → 400 `key_source_mismatch`。
- 请求体出现 `apiKey` / `authorization` 等字段 → 400 `api_key_in_request`（禁止客户端提交真实密钥）。

### 2.2 新表 `user_api_keys`

`id / user_id / name / provider_type / base_url / api_key_cipher / api_key_hint / api_key_version /
is_default / last_test_* / last_used_at / last_call_status / call_count / fail_count / deleted_at / created_at / updated_at`

- `UNIQUE(user_id) WHERE is_default=1 AND deleted_at IS NULL`：默认密钥唯一。
- 所有查询都带 `user_id`；删除为软删除并清空密文。

### 2.3 既有表增量列

- `usage_records`：`key_source TEXT NOT NULL DEFAULT 'platform'`、`byok_key_id TEXT`
- `route_decisions`：`key_source TEXT NOT NULL DEFAULT 'platform'`、`byok_key_id TEXT`

历史数据全部归为 platform，不需要回填。

---

## 3. 密钥安全

| 要求 | 实现 |
| --- | --- |
| 认证加密 | AES-256-GCM，密文 `v1.iv.tag.ct` |
| 与平台密钥隔离 | 独立主密钥 + 独立 KDF 盐 + 独立 AAD 命名空间（单测交叉解密必失败） |
| 不读明文 | 接口只返回末 4 位；无任何读取明文的接口 |
| 不进日志/响应/任务详情 | 请求体不落日志；上游错误经 `sanitizeUpstreamMessage` 脱敏；任务详情不含密钥 |
| 版本与元数据 | `api_key_version`、`api_key_updated_at`、`last_test_*`、`last_used_at` |
| 主密钥来源 | `LIHUO_BYOK_KEY_SECRET`，生产必填、≥32 位、禁止与渠道主密钥相同 |
| 更新/删除/失效 | 换钥版本 +1 并覆盖旧密文；删除清空密文并标记 `deleted_at`；失效后调用返回 404 |
| 管理员不可读 | 没有管理员读取用户密钥的接口；管理员用量列表只有 `byok_key_id` |
| 测试接口限制 | 8s 超时、单密钥最小间隔 10s、每用户最多 10 个密钥、目标 URL 复用渠道 SSRF 客户端 |

Provider 白名单：`openai / anthropic / gemini / newapi / custom`（+ `mock` 仅非生产）。
伪造 Provider（`openai'; DROP TABLE...`）一律 400。

---

## 4. 接口清单

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/byok/providers` | Provider 目录（默认端点、是否必须填 Base URL） |
| GET | `/api/me/keys` | 列表（脱敏、默认标记、最近调用/测试状态） |
| POST | `/api/me/keys` | 新建 |
| PATCH | `/api/me/keys/:id` | 改名 / 改 Base URL / 设为默认 |
| PUT | `/api/me/keys/:id/key` | 换密钥（版本 +1） |
| DELETE | `/api/me/keys/:id` | 删除（清空密文，默认密钥顺延） |
| POST | `/api/me/keys/:id/test` | 测试连接（限流 + 超时 + SSRF） |
| GET | `/api/me/keys/:id/usage` | 最近调用记录（无密钥内容） |

---

## 5. 计费隔离

- BYOK 调用**不 reserve、不 settle**，平台余额不变。
- `usage_records` 写入 `key_source='byok'`、`cost_cents=0`、`reserved_cents=0`、`upstream_cost_micros=0`、`channel_id=NULL`。
- **不写** `channel_model_usage_daily`（平台渠道成本口径），端到端测试直接查库校验该表未被污染。
- 第三方实际账单金额不伪造为「已验证成本」：BYOK 行的上游成本恒为 0，平台不据此主张成本或毛利。
- 平台服务费（如将来按 BYOK 调用量收费）必须另设账目，本阶段未收费。

---

## 6. 前端

| 文件 | 作用 |
| --- | --- |
| `web/src/pages/keys/index.tsx` | 我的密钥页：列表、新增、改名、换密钥、删除、设为默认、测试、用量抽屉 |
| `web/src/components/layout/key-source-card.tsx` | 密钥来源选择（平台额度 / 我的 Key + 选具体密钥） |
| `web/src/services/api/byok.ts` | BYOK 接口封装 |
| `web/src/services/api/key-selection.ts` | 密钥来源选择状态（localStorage 持久化） |
| `web/src/hooks/use-key-selection.ts` | React 订阅 hook |
| `web/src/services/api/lihuo-server.ts` | 对话/生成请求自动附带 `keySource/apiKeyId`（只带 ID，不带密钥） |
| `web/src/components/layout/app-config-modal.tsx` | 配置面板云端模式新增「密钥来源」卡片 |
| `web/src/router.tsx`、`app-sidebar.tsx`、`i18n/locales/*` | `/keys` 路由、侧栏入口、中英文案 |

未改动画布布局与节点交互；模型选择器结构不变。

---

## 7. 测试报告

全部在最终代码、真实 HTTP + 真实 SQLite 下执行：

| 测试 | 命令 | 结果 |
| --- | --- | --- |
| BYOK 端到端 | `node scripts/byok-test.mjs <base>` | **72 / 72 通过** |
| BYOK 单元 | `node --experimental-strip-types --experimental-sqlite scripts/byok-unit-test.mjs` | **20 / 20 通过** |
| 渠道端到端（P1-1 回归） | `node scripts/channel-test.mjs <base>` | 73 / 73 通过 |
| P0 冒烟 | `node scripts/smoke.mjs <base>` | 46 / 46 通过 |
| P0 安全 | `node scripts/security-test.mjs <base>` | 49 / 49 通过 |
| 渠道单元 | `scripts/channel-unit-test.mjs` | 43 / 43 通过 |
| SSRF 重定向 | `scripts/redirect-test.mjs` | 14 / 14 通过 |
| 旧库迁移 | `scripts/migration-test.mjs` | 4 / 4 通过 |
| 任务请求 ID | `scripts/provider-request-id-test.mjs` | 6 / 6 通过 |

合计 **327 项断言全部通过**。后端 `tsc --noEmit` 通过；前端 `vite build` 通过。

BYOK 端到端覆盖：用户 A 不能读/改/删/测用户 B 的密钥、用户 B 不能用 A 的密钥调用、
密文入库无明文、接口只返回 hint、默认密钥唯一与删除后顺延、换钥版本递增且旧密文失效、
BYOK 不扣额度、不写渠道成本、平台模式正常扣费、Provider 与模型不匹配报错、
上游 401 → `byok_key_invalid`、测试连接限流、请求体携带密钥被拒、删除后不可再用、
并发 BYOK 不扣额度、不传 apiKeyId 使用默认密钥、管理员无法读取用户密钥。

未执行：真实 OpenAI/Anthropic/Gemini 网络调用（无可用密钥）、浏览器端交互验证（无浏览器环境）。

---

## 8. 前端已知问题（非本次改动）

前端仓库存在其它会话的在途 WIP（`src/lib/studio/*`、`src/pages/drama/studio/*`、`src/stores/use-studio-store.ts`），
存在类型错误与未完成改动；本次仅修复了一个会阻断构建的语法笔误：
`src/lib/studio/ai.ts` 的 `requestImageQuestion(config, messages, (), …)` → `() => undefined`。

---

## 9. Git 修改文件清单

后端（分支 `feature/p1-byok`）新增：

```
docs/P1-byok.md
docs/P1-byok-acceptance.md
scripts/byok-test.mjs
scripts/byok-unit-test.mjs
src/core/byok/{key-box,providers,keys,model-map,executor,usage}.ts
src/modules/byok.ts
```

后端修改：

```
src/db.ts            新表 + 两处来源列增量迁移
src/env.ts           LIHUO_BYOK_* 配置与生产校验
src/app.ts           注册 /api/me/keys、/api/byok/providers
src/modules/chat.ts  keySource 分支：BYOK 走用户密钥，平台逻辑不变
src/modules/generate.ts  BYOK 分支（同步生成）
src/modules/tasks.ts     BYOK 视频任务显式拒绝
src/modules/billing.ts   用量查询带出来源列
src/modules/channels.ts  路由决策返回来源列
README.md  .env.example
```

前端（仓库内尚有大量历史未提交改动，本次未提交以免混入）：见 §6 表格 9 个文件。

---

## 10. 未完成事项与风险

1. **BYOK 视频任务不支持**：`POST /api/generate/video-generations` 返回 400 `byok_video_unsupported`。
   原因是任务轮询要长期持有密钥，密钥删除/失效会让在跑的任务无法收尾；后续可改为「任务创建时快照密钥密文」。
2. **模型映射依赖平台配置**：BYOK 需要 `channel_models` 里存在同 Provider 的绑定，否则报
   `byok_model_unsupported`。运营需要在渠道中心为对应 Provider 补绑定（例如给 OpenAI 渠道绑定同名模型）。
3. **只支持已实现的 Provider**：Anthropic/Gemini 的图片、语音、视频未实现（适配器能力限制），选这些 Provider 时相关端点会报不支持。
4. **未做 BYOK 用量配额/预算**：用户可以用自己的 Key 不限次数调用平台算力（当前限流只有全局 QPS）。
5. **主密钥轮换未实现**：`LIHUO_BYOK_KEY_SECRET` 更换后历史密文无法解密，需要批量重加密流程。
6. **前端未提交**：前端仓库有其它会话的在途改动，本次改动以文件清单形式交付，未提交、未部署。
7. **真实厂商联调未做**：三家 Provider 的线上调用与错误分类需要用真实 Key 复测。

---

本阶段到此暂停，等待验收后再进入 Agent 方向。
