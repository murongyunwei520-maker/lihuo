# P1-3 渠道配置与 BYOK 合并 · 验收报告

分支：`feature/p1-unified-channels`（基线 `feature/p1-byok@a1d3a0f`）
状态：**已完成，暂停等待验收**；未部署、未推送，未开始 Agent。

---

## 1. 合并结果

| 项目 | 合并前 | 合并后 |
| --- | --- | --- |
| 用户渠道入口 | 配置→渠道（本地）+ 侧栏「我的密钥」（BYOK） | **配置→渠道**（平台渠道 + 我的渠道 BYOK） |
| Key 来源选择 | 全局开关（localStorage） | **模型编码决定**：`lihuo-cloud::m` / `byok:<渠道>::m` |
| BYOK 模型列表 | 用户不可见，依赖平台映射 | **渠道内可见可改**（平台目录 + 自定义上游名） |
| `/keys` 页面 | 独立页面 | 移除；`/keys` 重定向 `/config` |
| 本地渠道 | 配置→渠道 | **保留**（切换本地模式），编辑器与直连调用未改 |

界面标签直接标注来源：平台渠道名为「平台额度」，BYOK 渠道名为「我的 Key · <名称>」，
模型下拉显示为 `模型名（来源渠道）`，选择模型即选择计费来源。

---

## 2. 数据模型与迁移

### 2.1 新增

- `user_key_models`：`key_id + model_id + provider_model + enabled`，`UNIQUE(key_id, model_id)`。
- `user_api_keys.models_migrated_at`：标记「已做过一次兼容补齐」，避免用户删空后又被自动补回。

### 2.2 兼容迁移

1. 启动后首次读取 `/api/me/channels` 或旧 `/api/me/keys` 时，对每个未删除的 Key：
   若 `models_migrated_at IS NULL`，从平台 `channel_models JOIN channels` 中取同 Provider 的映射补齐一次；
   没有映射的 Key 保持空列表，前端提示「请添加模型」。
2. 补齐后写 `models_migrated_at`；之后用户删除映射**不会**再补回。
3. `user_api_keys` 结构与 `/api/me/keys` 接口全部保留；旧数据不搬迁、不删除。
4. 本地渠道：不自动迁移（Key 从未落盘，迁移只能得到空 Key）。原配置原样保留。

---

## 3. 后端改动

### 3.1 渠道接口（新增）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/me/channels` | 渠道列表（含模型映射、脱敏 Key、最近状态） |
| GET | `/api/me/channels/catalog` | 平台可选模型 + Provider 目录 |
| POST | `/api/me/channels` | 新建（名称/Provider/BaseURL/Key/模型[]/默认） |
| PATCH | `/api/me/channels/:id` | 改名/BaseURL/设为默认 |
| PUT | `/api/me/channels/:id/key` | 换 Key（版本 +1） |
| DELETE | `/api/me/channels/:id` | 删除（清空密文、默认顺延） |
| POST | `/api/me/channels/:id/test` | 测试连接（限流/超时/SSRF） |
| GET/PUT | `/api/me/channels/:id/models` | 读取/整体替换模型映射 |
| GET | `/api/me/channels/:id/usage` | 最近调用 |

旧的 `/api/me/keys` 全套保留（deprecated），响应不带明文。

### 3.2 调用协议

```jsonc
{ "model": "demo-text", "keySource": "byok", "byokChannelId": "uk_xxx" }
```

- `byokChannelId` 为正式字段；`apiKeyId` 保留为兼容别名（解析顺序 `byokChannelId ?? apiKeyId`）。
- 上游模型名只取 `user_key_models.provider_model`；没有映射返回 400 `byok_model_not_configured`，
  **不再回退平台映射**（旧 Key 已由迁移补齐一次）。
- 能力位来自平台模型注册表，流式/视觉/工具/视频校验与平台一致。

### 3.3 计费隔离（未变）

BYOK 不 reserve / 不 settle，`cost_cents=0`，不写 `channel_model_usage_daily`；
平台渠道按原定价扣费。合并只改变入口与模型来源判定，不碰定价。

---

## 4. 前端改动

| 文件 | 改动 |
| --- | --- |
| `lib/cloud-channel.ts`（新） | 模型编码/解析、来源推导、请求载荷归一化（纯函数） |
| `components/layout/byok-channels.tsx`（新） | 「我的渠道（BYOK）」列表 + 新建/编辑抽屉 + 测试/换钥/删除/默认/用量 |
| `components/layout/app-config-modal.tsx` | 云模式渠道页改为「平台渠道 + 我的渠道」；移除全局密钥来源卡片 |
| `stores/use-config-store.ts` | 同步平台 + BYOK 渠道；`byok:` 编码；本地渠道快照 `localChannels`，模式切换不丢配置 |
| `stores/use-auth-store.ts` | 登录/刷新同时拉取 BYOK 渠道 |
| `services/api/cloud-generation.ts` | 按模型编码携带 `keySource/byokChannelId`（含 multipart） |
| `services/api/lihuo-server.ts` | 请求层归一化模型编码；移除全局 key-selection |
| `services/api/byok.ts` | 改为渠道 API |
| `router.tsx` / `app-sidebar.tsx` / i18n | 移除「我的密钥」入口；`/keys` 重定向 |
| 删除 | `pages/keys/*`、`key-source-card.tsx`、`key-selection.ts`、`use-key-selection.ts` |

本地渠道编辑器（`channel-editor-drawer.tsx`）、模型能力/脚本、浏览器直连调用**未改动**。
`localChannels` 快照确保「云端 ↔ 本地」来回切换不会覆盖用户原有本地渠道。

---

## 5. 测试报告

后端（真实 HTTP + 真实 SQLite）：

| 测试 | 结果 |
| --- | --- |
| 渠道整合 `channel-unify-test.mjs` | **46 / 46** |
| BYOK 端到端（兼容 `apiKeyId`） | 72 / 72 |
| 渠道中心（P1-1 回归） | 73 / 73 |
| P0 冒烟 / 安全 | 46 / 46、49 / 49 |
| 渠道单元 / BYOK 单元 | 43 / 43、20 / 20 |
| SSRF 重定向 / 迁移 / 请求 ID | 14 / 14、4 / 4、6 / 6 |

合计 **373 项断言全部通过**。

渠道整合覆盖：目录、创建渠道（含模型映射/自定义上游名）、BYOK 调用不扣额度、
用量记录自定义上游名、平台调用仍扣费、删除映射即禁用且不自动补回、
`byokChannelId` 与 `apiKeyId` 兼容、跨用户隔离、换 Key/默认顺延/删除、旧 Key 自动补齐。

前端：
- `vite build` 通过；构建产物包含「我的渠道（BYOK）」「平台额度」「byokChannelId」。
- BYOK 渠道在模型选择器里只暴露 `text/image/audio`（视频任务在服务端仍显式拒绝，embedding 不进选择器）；
  平台模型被删除时该映射显示为 unknown，不会被误选。
- `lib/cloud-channel.ts` 的编码/归一化用 Node 断言验证（10 项通过）。
- 新增 `tests/cloud-channel-source.test.ts`（渠道同步、来源切换、fallback），
  当前环境未安装 bun，**未执行**。
- 通过预览代理按页面真实调用路径验证：目录 → 建渠道 → 改模型 → BYOK 对话（cost=0）→ 平台对话（正常扣费）→ `/config` 200。

未执行：真实 OpenAI/Anthropic/Gemini 调用、浏览器点击级交互。

---

## 6. Git 文件清单

后端新增：

```
docs/P1-unified-channels-analysis.md
docs/P1-unified-channels-acceptance.md
scripts/channel-unify-test.mjs
```

后端修改：

```
src/db.ts                  user_key_models + models_migrated_at
src/core/byok/keys.ts      模型映射 CRUD / 旧 Key 补齐
src/core/byok/model-map.ts 只读 user_key_models，不回退平台
src/core/byok/executor.ts  byok_model_not_configured
src/modules/byok.ts        /api/me/channels 全套 + /api/me/keys 兼容
src/modules/chat.ts        byokChannelId 兼容
src/modules/generate.ts    byokChannelId 兼容
src/modules/tasks.ts       byokChannelId 拒绝视频
scripts/byok-test.mjs      错误码断言更新
README.md
```

前端（仓库有其它会话 WIP，未提交，仅列出）：

```
新增: src/lib/cloud-channel.ts
      src/components/layout/byok-channels.tsx
      tests/cloud-channel-source.test.ts
修改: src/components/layout/app-config-modal.tsx
      src/stores/use-config-store.ts
      src/stores/use-auth-store.ts
      src/services/api/cloud-generation.ts
      src/services/api/lihuo-server.ts
      src/services/api/byok.ts
      src/router.tsx
      src/components/layout/app-sidebar.tsx
      src/i18n/locales/{zh-CN,en-US}.ts
删除: src/pages/keys/*、src/components/layout/key-source-card.tsx
      src/services/api/key-selection.ts、src/hooks/use-key-selection.ts
```

---

## 7. 未完成与风险

1. **本地渠道未提供「一键复制为 BYOK」**：本地模型名可能是平台未注册的，自动复制会生成不可用渠道；
   目前需在「我的渠道」新建并重新输入 Key（原本地配置不受影响）。
2. **BYOK 模型仍限平台目录**：可改上游名，但不能新增未注册模型；完全自定义模型仍走本地渠道。
3. **BYOK 视频仍不支持**：视频模型不会出现在 BYOK 渠道的可选列表里。
4. **`user_api_keys` 表名**与「渠道」语义有偏差，为避免搬迁保留；API 层已统一为 channel。
5. **前端仓库有其它会话 WIP**（studio/drama 类型错误），本次未触碰；前端改动未提交。
6. **未做真实厂商联调**；`/keys` 旧书签会跳到 `/config`，但不会自动展开渠道页签（默认就是渠道）。

---

本阶段到此暂停，等待验收后再讨论 Agent。
