/**
 * 进程内并发计数。
 *
 * 单实例部署下足够；多实例时需要换成 Redis 计数器（见设计文档「未完成事项」）。
 * limit <= 0 表示不限制。
 */

const inflight = new Map<string, number>();

export function inflightOf(channelId: string): number {
  return inflight.get(channelId) ?? 0;
}

export function tryAcquire(channelId: string, limit: number): boolean {
  const current = inflightOf(channelId);
  if (limit > 0 && current >= limit) return false;
  inflight.set(channelId, current + 1);
  return true;
}

export function release(channelId: string): void {
  const current = inflightOf(channelId);
  if (current <= 1) inflight.delete(channelId);
  else inflight.set(channelId, current - 1);
}

/** 仅测试用：清空计数，避免用例之间互相影响 */
export function resetConcurrency(): void {
  inflight.clear();
}
