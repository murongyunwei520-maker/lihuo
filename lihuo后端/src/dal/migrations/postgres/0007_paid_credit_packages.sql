-- 收费内测：充值套餐可显式授予生成额度（分）。
-- 不把既有 points 隐式兑换成余额，历史订单与套餐保持原语义。
ALTER TABLE point_packages
  ADD COLUMN IF NOT EXISTS credit_cents BIGINT NOT NULL DEFAULT 0;

ALTER TABLE point_orders
  ADD COLUMN IF NOT EXISTS credit_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS credit_transaction_id BIGINT;
