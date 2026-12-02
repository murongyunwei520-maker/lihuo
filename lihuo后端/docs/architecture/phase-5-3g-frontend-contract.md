# 5.3G 前端接入说明：待人工处理预扣

> 为什么单独写一份：`Desktop/lihuo`（前端）当前有 88 个已修改文件 + 204 个未跟踪文件
> （含 `web/src/router.tsx`、多个 `web/src/pages/admin/*`），属于进行中的工作。
> 按约定**不修改任何现有前端文件**，只新增两个独立文件，路由与菜单需要你手工接一行。

## 已新增的文件（均未修改任何现有文件）

```
web/src/services/api/usage-reviews.ts     接口封装（复用 lihuo-server 的 request，自动带 CSRF）
web/src/pages/admin/usage-reviews.tsx     管理页面（antd 6 + 现有共享组件）
```

已用 `tsc --noEmit` 检查：这两个文件无类型错误
（仓库里 pre-existing 的 16 条 `src/lib/studio/*` 报错与本页面无关）。

## 需要手工接入的两处

1. `web/src/router.tsx`：

```tsx
import AdminUsageReviewsPage from "@/pages/admin/usage-reviews";
// 在 admin 子路由里加一条（与 points 同级）
{ path: "usage-reviews", element: <AdminUsageReviewsPage /> },
```

2. 管理后台侧边栏（`web/src/layouts/AdminLayout.tsx` 或当前菜单配置文件）加一项：

```
{ key: "/admin/usage-reviews", label: "待处理预扣" }
```

## 后端接口契约

所有接口均要求管理员会话（`requireAdmin`），普通用户返回 403。

### 列表

`GET /api/admin/usage-reviews`

| 参数 | 类型 | 说明 |
|---|---|---|
| `status` | `review` / `settled` / `refunded` / `all` | 默认 `review`。`settled`/`refunded` 只返回**人工处理过**的记录（`reviewed_at` 非空） |
| `userId` | number | 按用户筛选 |
| `taskId` | string | 按关联任务筛选 |
| `from` / `to` | unix 秒 | 按预扣创建时间筛选 |
| `page` / `limit` | number | 默认 1 / 20，最大 100 |

响应 `data`：

```json
{
  "items": [{
    "id": 123,
    "userId": 7,
    "username": "alice",
    "model": "demo-video",
    "endpoint": "video-generations",
    "status": "review",
    "reservedCents": 100,
    "costCents": 0,
    "reviewReason": "orphan_review:task_succeeded_unsettled",
    "reviewNote": null,
    "reviewedAt": null,
    "reviewedBy": null,
    "error": null,
    "taskId": "t_xxx",
    "taskStatus": "succeeded",
    "createdAt": 1795000000,
    "settledAt": null
  }],
  "total": 1, "page": 1, "limit": 20
}
```

### 详情

`GET /api/admin/usage-reviews/:id`

返回 `{ record, task, audits }`：

- `record`：列表字段 + `promptTokens` / `completionTokens` / `gatewayRequestId` / `channelId` / `providerModel` / `upstreamCostMicros` / `idempotencyKey`；
- `task`：关联任务（`status` / `errorCode` / `providerTaskId` / `attempts` / `leaseUntil` / `leaseHeartbeatAt` / `createdAt` / `finishedAt`），无关联时为 `null`；
- `audits`：`audit_logs` 中 `target = usage:<id>` 的记录（最多 50 条，倒序）。

### 人工结算

`POST /api/admin/usage-reviews/:id/settle`

```json
{ "costCents": 60, "note": "核实上游已成功出片，按定价结算" }
```

- `costCents` 必填、非负整数（分），**后端不会默认等于预扣金额**；
- `note` 必填，至少 2 字；
- 响应：`{ balanceCents, reservedCents, costCents, refundedCents, chargedExtraCents }`；
- 预扣 > 实际 → 退回差额；预扣 < 实际 → 补扣（余额不足时记 `overdraft_unpaid:*`，不扣成负数）；
- 只接受 `status='review'`；重复或并发处理返回 **409**。

### 人工退款

`POST /api/admin/usage-reviews/:id/refund`

```json
{ "note": "任务未成功，确认不产生费用" }
```

- 全额退回 `reservedCents`，状态置 `refunded`；
- 只接受 `status='review'`；重复或并发返回 **409**。

## 状态与页面展示

| 状态 | 含义 | 页面标签 |
|---|---|---|
| `review` | 待人工处理 | 待处理（gold） |
| `settled` | 人工确认费用并结算 | 已结算（green） |
| `refunded` | 人工确认退款 | 已退款（red） |

页面默认只列「待处理」，切换状态可查看已处理记录；详情抽屉展示触发原因、人工原因、关联任务与审计。
结算弹窗**不预填金额**（预扣金额只在提示文案里展示），处理原因必填。
