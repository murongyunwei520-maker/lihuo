---
name: movra-operations
description: 用于 Movra 的部署前运行准备、管理后台及运营流程核对、故障分诊和脱敏取证。
---

# Movra 运营

1. 按任务读取 `lihuo后端/docs/operations/` 和当前发布验收记录，辨别本地、预发及生产环境。记录环境类别、症状、版本、时间窗和脱敏请求标识，优先使用只读健康与审计信息。
2. 沿后台权限、租户隔离、模型渠道与账单来源核对影响范围。涉及支付或发布时分别加载 movra-payment-security 或 movra-release-acceptance。
3. 对权限、数据、渠道和生产环境的写入按用户授权范围执行。报告记录可逆措施、风险和核对项，省略密钥、用户原文和账号状态。
