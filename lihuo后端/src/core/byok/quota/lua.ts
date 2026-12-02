/**
 * Redis Lua：BYOK 准入、释放、心跳。
 *
 * 设计原则：
 * - 先检查后提交：任何维度失败都不写日计数/令牌/租约。
 * - 用户与全局限制在同一个脚本内检查；全部通过才一起提交。
 * - key 只按 userId 组织，不含 model/channel/key。
 * - ARGV 顺序固定，见 quota/store.ts。
 */

export const ADMIT_SCRIPT = `
local function resetSeconds(now)
  return 86400 - (now % 86400)
end

local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

-- 清理过期租约
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[7], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[8], '-inf', now)

-- 幂等：同一逻辑请求只准入一次
if ARGV[19] == '1' and redis.call('EXISTS', KEYS[9]) == 1 then
  return {2}
end

-- 用户令牌桶
local tokens = tonumber(redis.call('HGET', KEYS[1], 'tokens'))
local last = tonumber(redis.call('HGET', KEYS[1], 'ts'))
if not tokens then tokens = tonumber(ARGV[5]) end
if not last then last = now end
tokens = math.min(tonumber(ARGV[5]), tokens + (now - last) * tonumber(ARGV[4]))
if tokens < 1 then
  local retry = math.max(1, math.ceil((1 - tokens) / tonumber(ARGV[4])))
  return {0, 'qps', tonumber(ARGV[4]), 0, retry}
end

-- 全局令牌桶
local gtokens = tonumber(redis.call('HGET', KEYS[2], 'tokens'))
local glast = tonumber(redis.call('HGET', KEYS[2], 'ts'))
if not gtokens then gtokens = tonumber(ARGV[13]) end
if not glast then glast = now end
gtokens = math.min(tonumber(ARGV[13]), gtokens + (now - glast) * tonumber(ARGV[12]))
if gtokens < 1 then
  local retry = math.max(1, math.ceil((1 - gtokens) / tonumber(ARGV[12])))
  return {0, 'global_qps', tonumber(ARGV[12]), 0, retry}
end

-- 用户日总量 / 分类
local total = tonumber(redis.call('HGET', KEYS[3], 'total')) or 0
if total >= tonumber(ARGV[7]) then
  return {0, 'daily_requests', tonumber(ARGV[7]), total, resetSeconds(now)}
end
local categoryCount = tonumber(redis.call('HGET', KEYS[3], ARGV[2])) or 0
if categoryCount >= tonumber(ARGV[8]) then
  return {0, ARGV[2] .. '_daily', tonumber(ARGV[8]), categoryCount, resetSeconds(now)}
end

-- 全局日总量 / 分类
local gtotal = tonumber(redis.call('HGET', KEYS[4], 'total')) or 0
if gtotal >= tonumber(ARGV[15]) then
  return {0, 'global_daily', tonumber(ARGV[15]), gtotal, resetSeconds(now)}
end
local gcategory = tonumber(redis.call('HGET', KEYS[4], ARGV[2])) or 0
if gcategory >= tonumber(ARGV[16]) then
  return {0, 'global_' .. ARGV[2] .. '_daily', tonumber(ARGV[16]), gcategory, resetSeconds(now)}
end

-- 用户并发：总并发 + 分类并发
local uall = redis.call('ZCARD', KEYS[5])
if uall >= tonumber(ARGV[6]) then
  return {0, 'concurrent', tonumber(ARGV[6]), uall, 1}
end
local ucat = redis.call('ZCARD', KEYS[6])
if ucat >= tonumber(ARGV[9]) then
  return {0, ARGV[2] .. '_concurrent', tonumber(ARGV[9]), ucat, 1}
end

-- 全局并发：总并发 + 分类并发
local gall = redis.call('ZCARD', KEYS[7])
if gall >= tonumber(ARGV[14]) then
  return {0, 'global_concurrent', tonumber(ARGV[14]), gall, 1}
end
local gcat = redis.call('ZCARD', KEYS[8])
if gcat >= tonumber(ARGV[17]) then
  return {0, 'global_' .. ARGV[2] .. '_concurrent', tonumber(ARGV[17]), gcat, 1}
end

-- 全部通过后提交
redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'ts', now)
redis.call('HSET', KEYS[2], 'tokens', gtokens - 1, 'ts', now)
redis.call('HINCRBY', KEYS[3], 'total', 1)
redis.call('HINCRBY', KEYS[3], ARGV[2], 1)
redis.call('HINCRBY', KEYS[4], 'total', 1)
redis.call('HINCRBY', KEYS[4], ARGV[2], 1)
redis.call('ZADD', KEYS[5], now + tonumber(ARGV[11]), ARGV[10])
redis.call('ZADD', KEYS[6], now + tonumber(ARGV[11]), ARGV[10])
redis.call('ZADD', KEYS[7], now + tonumber(ARGV[18]), ARGV[10])
redis.call('ZADD', KEYS[8], now + tonumber(ARGV[18]), ARGV[10])
redis.call('EXPIRE', KEYS[3], 172800)
redis.call('EXPIRE', KEYS[4], 172800)
redis.call('EXPIRE', KEYS[1], 3600)
redis.call('EXPIRE', KEYS[2], 3600)
if ARGV[19] == '1' then
  redis.call('SET', KEYS[9], '1', 'EX', 86400)
end
return {1, ARGV[10], resetSeconds(now)}
`;

export const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
redis.call('ZREM', KEYS[4], ARGV[1])
return 1
`;

export const HEARTBEAT_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1])
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
redis.call('ZADD', KEYS[3], now + tonumber(ARGV[3]), ARGV[1])
redis.call('ZADD', KEYS[4], now + tonumber(ARGV[3]), ARGV[1])
return 1
`;
