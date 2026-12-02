-- =============================================================================
-- Phase 5.3G：预扣人工复核字段（version 0003）
--
-- 背景：孤儿预扣回收会把无法自动判定的记录置为 status='review'。
-- 管理端需要看到「为什么进 review」「谁在什么时候怎么处理的」，
-- 因此把触发原因与处理信息落成独立列，而不是塞进 error（error 还承担超扣标记）。
--
-- 不修改 0001/0002：历史迁移保持不可变。
-- =============================================================================

-- 触发 review 的原因（由回收器写入，例如 orphan_review:task_succeeded_unsettled）
ALTER TABLE usage_records ADD COLUMN review_reason TEXT;

-- 人工处理时间；非空即表示该记录经过人工处置
ALTER TABLE usage_records ADD COLUMN reviewed_at BIGINT;

-- 处理人（admin user id）；后台审计同时会写 audit_logs
ALTER TABLE usage_records ADD COLUMN reviewed_by BIGINT;

-- 人工处理原因（管理员填写，要求非空）
ALTER TABLE usage_records ADD COLUMN review_note TEXT;
