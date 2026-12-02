/**
 * 异步事务上下文。
 *
 * 只放类型与校验，不持有 AsyncLocalStorage 实例，
 * 避免 db.ts（同步兼容层）与适配器之间出现循环依赖。
 */

export interface AsyncTxContext {
  /** 事务已结束（提交或回滚），禁止继续使用该上下文 */
  done: boolean;
  /** 1 = 顶层事务；嵌套复用时不增加 */
  depth: number;
}

export class AsyncTxFinishedError extends Error {
  readonly code = "async_tx_finished";

  constructor(message = "异步事务已结束，不能继续使用该事务上下文") {
    super(message);
    this.name = "AsyncTxFinishedError";
  }
}

export function assertAsyncTxContext(ctx: AsyncTxContext): void {
  if (ctx.done) throw new AsyncTxFinishedError();
}
