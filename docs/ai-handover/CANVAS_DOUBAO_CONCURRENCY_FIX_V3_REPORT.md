# 离火第三轮专项修复报告：豆包回传速度、并发隔离与产物错乱

> 基准：当前工作区（`C:\Users\qq308\Desktop\lihuo`），已在第一、二轮修复之上继续修改。
> 没有回退到 lihuo3.zip 初版、没有覆盖工作区其它未提交改动。
> 本轮**没有**改沉浸布局、节点卡片定位等已完成功能。

## 一、先纠正一个前提

规范里引用的几处「当前代码」与工作区实际不一致，按实际源码核对如下：

| 规范描述 | 工作区实际 | 处理 |
| --- | --- | --- |
| 所有任务共用 `downloads/manual/` | 已是 `downloads/manual/<jobId>/` | 保留，本轮补强唯一性与完整性 |
| `runnerProcesses.set(accountId, child)` 会互相覆盖 | 已是 `accountId -> Set<child>`；但 `stopAccount` 把 Set 当单个 child，等于没杀 | 修 `stopAccount`，另加 `jobId -> child` |
| `doubao-image-node.tsx` / `doubao-video-node.tsx` 用 `files[0]` | 这两个文件已在 2026-11-09 清理（死代码），前端走通用图片/视频节点 | 改通用链路：`video.ts` / `doubao-bridge-adapter.ts` |
| `extractArtifacts` 扫整页就退出 | 已是「回答区优先 + 签名基线 + 归属校验」，但整页兜底仍在、并发时会串 | 兜底加「单任务会话」前置条件 |
| `MAX_JOBS_PER_ACCOUNT = 3` | 上一轮已按用户要求放开（默认不限，可用 env 收紧） | 本轮按用户选择**保持并发**，不做 FIFO |

并发策略：用户明确选择「保持无限并发」，因此**未**引入同账号 FIFO 队列；改为把隔离与归属校验做严，撞会话时明确失败而不是回传错产物。

## 二、发现的问题与代码根因

| # | 现象 | 根因 | 位置 |
| --- | --- | --- | --- |
| 1 | 并发时有任务直接失败「等待标签页分配超时」 | 上一版为防止「挑页」竞态加了跨进程文件锁，并发一多就排队到 90 秒超时 | `run-doubao.mjs` `withPageLock` |
| 2 | 两个节点拿到同一张图 | 豆包会把同账号的多个标签页恢复到**同一个会话**（URL 里的会话 id 相同），两边都挑「最新那条回答」 | `run-doubao.mjs` 会话隔离 |
| 3 | 「豆包已出图，离火还在生成中」 | 轮询固定 8 秒/4 秒；整页兜底要等 5 分钟；下载串行且全量进内存 | `run-doubao.mjs` 轮询、`site.mjs` 下载 |
| 4 | 产物文件名可能撞车 | 文件名 `doubao-<kind>-<毫秒>-<索引>`，同目录同毫秒同索引会覆盖 | `site.mjs` `downloadArtifactsByUrl` |
| 5 | 文件索引可能错位 | 下载结果按「过滤后数组下标」取 URL | `run-doubao.mjs` 下载回填处 |
| 6 | 停止账号时任务残留 | `stopAccount` 把 `Set<child>` 当单个 child 使用 | `server.mjs` |
| 7 | 前端任务队列看不出卡在哪 | 只有 running/queued + 一行日志 | `canvas-task-bar.tsx` |
| 8 | 前端轮询粒度粗 | 固定 3 秒 | `doubao-bridge.ts` `waitJob` |

## 三、修改文件清单

- `vendor/doubao-brain/dbb/src/site.mjs`：下载重写（并发/流式/UUID/防覆盖/SHA-256/原始 index）
- `doubao-bridge/run-doubao.mjs`：删锁、产物归属、动态轮询、索引对齐、整页兜底加条件
- `doubao-bridge/server.mjs`：`jobId -> child` 映射、`stopAccount` 修复、files 记录 `sourceIndex/sha256`、阶段字段
- `web/src/services/api/doubao-bridge.ts`：阶段类型、按阶段动态轮询
- `web/src/components/canvas/canvas-task-bar.tsx`：显示中文阶段
- `doubao-bridge/tests/download-isolation.test.mjs`：新增文件隔离测试
- `CHANGELOG.md` / `VERSION`

## 四、并发任务隔离方案

保持「一个账号一个浏览器窗口 + 每任务一个标签页 + 独立 runner 进程」，并补三道归属校验：

1. **新对话必须干净**：进入后页面已有消息就点「新对话」；再试一次仍不干净 → 直接失败（不再带病执行）。
2. **发送后校验归属**：最新一条用户消息必须包含本次提示词（允许其后一条「确认，开始生成」）。
3. **生成期间持续校验**：每轮轮询都检查「自己的提问后面没有冒出别人的提问」，撞会话立即失败。
4. **整页兜底仅限单任务会话**：只有在「会话里最多两条用户消息」时才允许整页扫描兜底，否则宁可超时失败。

进程侧：`runnerByJob: jobId -> child` 精确管理；`stopAccount` 遍历该账号全部 runner；`finish` 只清理自己的映射。

## 五、文件覆盖修复方案

- 目录：`state/downloads/manual/<jobId>/`（原本就是每任务独立，本轮未改动）
- 文件名：`<kind>-<uuid>.<ext>`，扩展名由文件头决定
- 写入：`createWriteStream(file, { flags: "wx" })`，目标已存在直接报错，绝不覆盖
- 完整性：落盘后 `statSync` 校验大小等于实际写入字节数
- 哈希：流式计算 SHA-256 并写进 `job.files[].sha256`（日志与接口都能追踪）
- 索引：下载结果自带 `index`（原始候选下标）；server 落库时 `index` 用数组下标（前端取文件用它），另存 `sourceIndex` 供排查

## 六、产物识别改进

- 产物来源优先级：回答区（当前任务回答容器）> 本页新抓到的接口地址 > 整页兜底（仅单任务会话）
- 视频仍要求「回答区里真正挂载出的播放器」，8 分钟兜底也加了单任务会话条件
- 图片仍做像素闸（<768 宽视为缩略图跳过）
- 删除节点 / 取消任务不再接受晚到结果（原有逻辑保留）

## 七、下载性能改进

| 项 | 之前 | 现在 |
| --- | --- | --- |
| 任务内并发 | 串行 | 最多 3 个并行 |
| 内存 | `arrayBuffer()` 全量读入 | 流式写入，仅首个 chunk 用于文件头校验 |
| 超时 | 整体 120s | 每个文件 120s |
| 重试 | 无 | 5xx/网络错误重试 1 次，4xx 不重试 |
| 校验 | 大小/文件头/MIME | 追加落盘大小校验 + SHA-256 |

## 八、前端回填改进

- `doubao-bridge-adapter.ts` 已经用 `f.index` 拼 `jobFileUrl`，且严格筛 `kind === "image"`，并校验 `job.nodeId === 当前节点`（本轮核对，无需改动）
- `video.ts` 豆包分支严格筛 `kind === "video"` 或 `video/*`，没有视频就明确失败（本轮核对）
- `waitJob` 改为按阶段轮询：排队 3s / 生成 2s / 下载与回填 1.5s
- 任务栏显示 `排队中 / 启动浏览器 / 提交中 / 豆包生成中 / 下载产物 / 整理产物 / 回填画布 / 已完成 / 失败`

## 九、自动化测试结果

`node --test doubao-bridge/tests/download-isolation.test.mjs` → 4/4 通过：

1. 两个任务同时下载同一索引：路径不同、内容不覆盖、sha256 各异、文件名符合 UUID 规则
2. 同一目录同索引连续两次：不覆盖，内容各自正确
3. 单任务多文件并行：返回顺序与 `index` 保持原始下标，三个 sha256 不同
4. 非图片内容（HTML）不会落盘，错误信息指向文件头校验

`cd web && npx tsc --noEmit`：仅剩用户未提交的 `studio/stage5-production.ts` 4 个历史错误，本轮改动文件无类型错误。

## 十、真实豆包测试结果

全部在真实账号（豆包1）上执行，核对 jobId / nodeId / 文件路径 / SHA-256 / 画面内容：

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| 同账号 3 个图片任务并发 | 3/3 succeeded | 目录各自独立，sha256 `95b6034f…` / `fb11f709…` / `eccfb227…` 互不相同；蓝色玻璃杯任务出的就是蓝杯子 |
| 图片 + 视频混合并发 | 2/2 succeeded | 图片 2.71MB PNG（草莓盘，画面与提示词一致）；视频 974KB，`1280×720 / 5.06s / H.264+AAC` |
| 取消其中一个视频任务 | 只取消自己 | 被取消任务 `failed/failed`，另一个视频仍在 generating 并最终成功 |
| 早前 4 并发（雨伞/杯子/椅子/气球） | 4/4 succeeded | 四张图逐一核对，各自对应提示词 |

未覆盖（时间/额度原因）：两个不同账号同时生成、视频任务 3 并发、失败重试。报告中不把它们写成已验证。

## 十一、仍未解决 / 需要你知道

1. 同账号并发时豆包侧仍可能把两个标签页合进同一会话；现在会被归属校验**立即判失败**（不会回传错图），需要重试。
2. 豆包生成慢是站点排队，不是本地卡住；并发 3 个时单任务 4–7 分钟属正常。
3. `stage` 只用于展示，没有改变原有 `status` 语义；排队能力（FIFO）本轮按用户选择未实现。
