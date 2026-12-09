# 第三方源码与资源声明

本文件记录离火中**实际并入**的第三方源码、来源、许可证与修改说明。只列真正复制或改编过的内容；
仅在阅读阶段参考、没有代码进入本仓库的项目不在此列（记录在 `docs/upstream-sync/`）。

离火自身基于 Infinite Canvas 二开，`LICENSE` 保留上游 MIT 版权声明。New-API（AGPLv3）作为底层模型网关，
其署名与源码提供义务独立履行，不因本文件而减少。

## 1. Infinite Canvas（上游二开基线）

- 来源：https://github.com/basketikun/infinite-canvas
- 许可证：MIT（Copyright (c) 2026 basketikun），见根目录 `LICENSE`
- 基准：`9cd3dea`（等价 v0.20.0）；本次参照 `a848b46`
- 并入内容（2026-12-02 批次 A）：

| 本仓库文件 | 上游路径 | 修改说明 |
| --- | --- | --- |
| `web/src/components/canvas/infinite-canvas.tsx` | `packages/workbench/src/components/canvas/infinite-canvas.tsx` | 手工合并空格持有与事件边界判定；保留离火本地改动与 antd 类选择器兜底 |
| `web/src/lib/media-size.ts` | `packages/workbench/src/lib/media-size.ts` | 直接套用预设与任意比例换算；未改视频比例枚举 |
| `web/src/lib/canvas/plugin-integrity.ts` | `packages/shared/src/plugins.ts` | 按离火 URL 直装模型重写，只保留摘要计算与比对语义 |
| `web/src/lib/canvas/plugin-loader.ts` | `packages/workbench/src/lib/plugins/*` | 在离火既有加载器上补校验，不引入上游存储层 |
| `web/src/hooks/use-copy-text.ts` | `packages/workbench/src/hooks/use-copy-text.ts` | 保留 antd + i18n，只补失败提示与卸载保护 |
| `web/src/hooks/use-version-check.ts` | `packages/workbench/src/hooks/use-version-check.ts` | 只补请求可取消；仓库地址仍指向离火 |
| `desktop/main.mjs` | `apps/desktop/main.mjs` | 加载目标改为离火 `scripts/serve.mjs` + `web/dist` |

### 1.1 本轮（v1.0 整合）说明

- **未新并入任何上游源码**。US-03（悬停预览）/ US-04（多选框）经核实离火已有等价实现，按"保留现有节点行为"不做替换；曾尝试的适配版本已撤回，仓库内无残留。
- 本轮新增的资产中心 / 短剧 / 案例广场 / Agent-Skill 后端均为离火自有实现，领域建模参考 AID Studio 的表设计思路（MIT），**未复制其 Java 源码**。

### 1.2 3D Director Desk 子应用 v2 改造（2026-12-02 收尾）

- 来源：https://github.com/xiaozangao/3d-director-desk，MIT（`web/public/director-3d/NOTICE.txt`）。
- 修改：`web/public/director-3d/assets/main-*.js` 的截图回传调用改为优先走 `lihuo-v2-bridge.js`，新增 `web/public/director-3d/lihuo-v2-bridge.js`，`index.html` 增加脚本引用；桥接故障时回退原 v1 消息。
- 说明：上游源码下载超时，改动直接在已部署构建产物上完成，已用真实浏览器验证 v2 载荷（7/0）。

## 2. AID Studio

- 来源：https://github.com/shijue-aid/aid-studio
- 许可证：MIT（Copyright 2026 光子讯息(杭州)科技有限公司）
- 并入内容（2026-12-02）：

| 本仓库文件 | 上游路径 | 性质 |
| --- | --- | --- |
| `lihuo后端/src/core/model-params.ts` | `aid-interface/.../model/definition/ModelParameterValidator.java` | **语义移植**：只沿用「能力声明即唯一真相、执行前按约束收窄归一化」的原则；Java 规则引擎未复制，按离火 `constraints` 结构重写为 TS |
| `lihuo后端/scripts/model-params-unit-test.mjs` | 无对应文件 | 新增测试 |

## 3. 桌面端与 3D 子应用

| 组件 | 许可证 | 分发形式 | 义务 |
| --- | --- | --- | --- |
| Electron 45 | MIT | `desktop/out/Lihuo-win32-x64/`（含 `LICENSE`、`LICENSES.chromium.html`） | 保留 Electron 与 Chromium 的许可文件，不删除打包目录内 `LICENSE` / `LICENSES.chromium.html` |
| @electron/packager | BSD-2-Clause | 仅构建期依赖，不进产物 | 无需随产物分发 |
| xiaozangao/3d-director-desk | MIT | `web/public/director-3d/`（构建产物） | 需补上游 LICENSE 原文到该目录；已加 `NOTICE.txt` 说明现状，**对外分发前必须补齐** |
| three.js | MIT | 打包进 `director-3d/assets/three.module-*.js` | 保留 MIT 声明（由 `director-3d/NOTICE.txt` 承载） |
| MediaPipe（如打包） | Apache-2.0 | `director-3d/assets/semanticBodyTracking-*` | 需核对实际打包内容后补 NOTICE |

> 3D 子应用目录内的 `models/`、`local-assets/` 没有来源标注，**不得**当作离火自有素材对外授权；正式分发前逐项核对。

## 4. 未并入但需留意的第三方资源

以下资源存在于 AID 仓库，**没有**被复制进离火。若后续需要引入，必须先单独核对授权：

- `frontend/web/public/studio/emotion/head.glb`（ICT-FaceKit，MIT，需附 `ICT-FaceKit-LICENSE.txt`）
- MediaPipe wasm/tflite（Apache-2.0，需附 NOTICE）
- 阿里妈妈书黑体（商用条款需自行确认）
- JetBrains Mono（OFL-1.1）
- `references/` 图片、产品截图、品牌 Logo（未标注许可，**不得复制**）
- `model-catalog/tokendance`（品牌归属 TokenDance，仅格式可参考）

## 5. 维护约定

1. 新增「复制自上游」的文件，必须在本表登记：本仓库路径、上游路径、修改说明。
2. 复制超过 100 行的上游文件，在文件头写明来源与上游提交号。
3. 不复制任何未标注许可的图片、字体、截图、品牌资产。
4. 移除或重写已登记文件时，同步更新本表，避免声明与实际不符。
5. 插件安全不依赖"算过哈希"这一件事：摘要必须来自注册表等独立声明渠道，安装时同时核对清单（id/版本），
   未声明摘要的安装标记为"未校验"。新增安装来源时不得绕过这条链路。

## 6. 上游同步限制 vs AID 业务扩展

| 方向 | 允许 | 禁止 |
| --- | --- | --- |
| Infinite Canvas 上游 | 按 `UPSTREAM_SYNC.md` 清单选择性移植，保留离火品牌、存储、i18n、主题、豆包桥接、Agent 归属 | 全量 merge/rebase、覆盖式 checkout、替换浏览器存储、删 i18n、引入赞助位 |
| AID Studio | 复用其领域模型、供应商协议知识、后台组件与业务流程，按 Node/TS 重写 | 复制其 decimal 账本、明文密钥、长期令牌、绕过校验的资料接口；引入 RuoYi 系统表与高权限升级器 |
| 数据库 | 新增兼容性迁移（可回滚、带索引/外键/唯一约束） | 未经双跑验证的破坏性迁移、改旧字段语义而不写迁移 |
