// Stage 5.3.1 R1：跨标签页共享的视频任务原子占位。
// Stage 5.3.2 P0：区分“可安全接管的 held”与“必须先核对原任务的 submitted / unknown”。
// 只依赖 IndexedDB：同一个 readwrite 事务里完成“读取 + 写入”，由浏览器保证不同标签页串行，
// 不能用 localStorage 先读后写冒充原子锁。本模块不依赖 React / store，可被浏览器与 Node 直接引用。

export const STAGE5_RESERVATION_DB_NAME = "lihuo_stage5_reservations";
export const STAGE5_RESERVATION_STORE = "reservations";
export const STAGE5_RESERVATION_VERSION = 1;

/** held 占位有效期：只覆盖“本地已占位、尚未进入远端提交”的短窗口。 */
export const STAGE5_RESERVATION_TTL_MS = 15 * 60 * 1000;
/** 已成功的占位保留一段时间，防止另一个标签页在同签名下再次付费提交。 */
export const STAGE5_RESERVATION_SUCCEEDED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 远端已创建但结果失败 / 未知：保留占位，只允许核对原任务或显式重新生成。 */
export const STAGE5_RESERVATION_FAILED_TTL_MS = 24 * 60 * 60 * 1000;
export const STAGE5_RESERVATION_UNKNOWN_TTL_MS = 2 * 60 * 60 * 1000;
/** 续查租约：只用于多标签页避免重复轮询，不用于判断远端任务是否存在。 */
export const STAGE5_RESERVATION_RESUME_LEASE_MS = 30 * 1000;

export type Stage5ReservationStatus = "held" | "submitted" | "succeeded" | "failed" | "unknown" | "cancelled";

export type Stage5TaskReservation = {
    key: string;
    projectId: string;
    shotId: string;
    signature: string;
    taskId: string;
    ownerId: string;
    status: Stage5ReservationStatus;
    createdAt: number;
    updatedAt: number;
    expiresAt: number;
    /** 远端创建成功后回写的原任务 id；恢复 / 续查优先按它查询。 */
    remoteTaskId?: string;
    /** 最近一次由原 taskId 发来的心跳；心跳停止不等于任务失败。 */
    lastHeartbeatAt?: number;
    /** 多标签页续查的软租约，仅用于减少重复轮询。 */
    resumeOwnerId?: string;
    resumeLeaseUntil?: number;
};

export type Stage5ReservationAcquireInput = {
    projectId: string;
    shotId: string;
    signature: string;
    taskId: string;
    ownerId?: string;
    ttlMs?: number;
    now?: number;
};

export type Stage5ReservationHolder = Pick<Stage5TaskReservation, "taskId" | "ownerId" | "status" | "updatedAt" | "expiresAt"> & {
    remoteTaskId?: string;
    /** true 表示这不是“普通活跃锁”，而是必须核对原任务的 submitted / unknown。 */
    requiresVerification: boolean;
};

export type Stage5ReservationAcquireResult =
    | { ok: true; reservation: Stage5TaskReservation; takeover: boolean }
    | { ok: false; reason: "held"; holder: Stage5ReservationHolder };

export type Stage5ReservationUpdate = Partial<Pick<
    Stage5TaskReservation,
    "taskId" | "status" | "expiresAt" | "ownerId" | "remoteTaskId" | "lastHeartbeatAt" | "resumeOwnerId" | "resumeLeaseUntil"
>>;

export type Stage5ReservationReleaseGuard = {
    /** 只允许释放这些状态；人工释放 unknown 必须明确传 ["submitted","unknown"]。 */
    statuses?: Stage5ReservationStatus[];
    /** null 表示必须没有远端 taskId；字符串表示必须完全匹配。 */
    remoteTaskId?: string | null;
};

export type Stage5ReservationResumeClaim = "acquired" | "busy" | "missing" | "mismatch" | "invalid_status";

export type Stage5TaskReservationPort = {
    acquire: (input: Stage5ReservationAcquireInput) => Promise<Stage5ReservationAcquireResult>;
    update: (key: string, patch: Stage5ReservationUpdate, guardTaskId?: string) => Promise<boolean>;
    release: (key: string, taskId: string, guard?: Stage5ReservationReleaseGuard) => Promise<boolean>;
    get: (key: string) => Promise<Stage5TaskReservation | undefined>;
    claimResume: (key: string, taskId: string, ownerId: string, leaseMs: number, now?: number) => Promise<Stage5ReservationResumeClaim>;
    renewResume: (key: string, taskId: string, ownerId: string, leaseMs: number, now?: number) => Promise<boolean>;
    releaseResume: (key: string, taskId: string, ownerId: string) => Promise<boolean>;
};

export function stage5ReservationKey(projectId: string, shotId: string, signature: string) {
    return [projectId, shotId, signature].map((item) => encodeURIComponent(item)).join("::");
}

export type Stage5ReservationPlan =
    | { action: "insert" }
    | { action: "renew" }
    | { action: "takeover" }
    | { action: "blocked"; holder: Stage5ReservationHolder };

function holderOf(existing: Stage5TaskReservation): Stage5ReservationHolder {
    return {
        taskId: existing.taskId,
        ownerId: existing.ownerId,
        status: existing.status,
        updatedAt: existing.updatedAt,
        expiresAt: existing.expiresAt,
        ...(existing.remoteTaskId ? { remoteTaskId: existing.remoteTaskId } : {}),
        requiresVerification: existing.status === "submitted" || existing.status === "unknown",
    };
}

/**
 * 纯决策函数：便于 Node 单测；真正的原子性仍由 IndexedDB readwrite 事务保证。
 * - 没有记录：插入；
 * - 同一个 taskId：续租（刷新 / 恢复原任务，保留 remoteTaskId 关联）；
 * - held 且已过期：接管（只可能是“本地已占位、尚未进入远端提交”）；
 * - submitted / unknown：无论 TTL 是否过期都阻断，必须先核对原任务；
 * - succeeded / failed / cancelled 且已过期：接管（终态已由本地 settle，不涉及未核对远端）；
 * - 其他：阻断。
 */
export function planStage5ReservationAcquire(
    existing: Stage5TaskReservation | undefined,
    input: Stage5ReservationAcquireInput,
    now: number,
): Stage5ReservationPlan {
    if (!existing) return { action: "insert" };
    if (existing.taskId === input.taskId) return { action: "renew" };
    if (existing.status === "submitted" || existing.status === "unknown") {
        return { action: "blocked", holder: holderOf(existing) };
    }
    if (existing.expiresAt <= now) return { action: "takeover" };
    return { action: "blocked", holder: holderOf(existing) };
}

function buildReservation(
    existing: Stage5TaskReservation | undefined,
    input: Stage5ReservationAcquireInput,
    now: number,
    ttlMs: number,
    action: "insert" | "renew" | "takeover",
): Stage5TaskReservation {
    const renewing = action === "renew" && Boolean(existing);
    const effectiveTtl = renewing && existing ? stage5ReservationTtlForStatus(existing.status) : ttlMs;
    return {
        key: stage5ReservationKey(input.projectId, input.shotId, input.signature),
        projectId: input.projectId,
        shotId: input.shotId,
        signature: input.signature,
        taskId: input.taskId,
        ownerId: input.ownerId || defaultOwnerId(),
        status: renewing && existing ? existing.status : "held",
        createdAt: action === "insert" || !existing ? now : existing.createdAt,
        updatedAt: now,
        expiresAt: now + effectiveTtl,
        ...(renewing && existing?.remoteTaskId ? { remoteTaskId: existing.remoteTaskId } : {}),
        ...(renewing && existing?.lastHeartbeatAt ? { lastHeartbeatAt: existing.lastHeartbeatAt } : {}),
        ...(renewing && existing?.resumeOwnerId ? { resumeOwnerId: existing.resumeOwnerId } : {}),
        ...(renewing && existing?.resumeLeaseUntil ? { resumeLeaseUntil: existing.resumeLeaseUntil } : {}),
    };
}

let ownerIdSeed = "";
function defaultOwnerId() {
    if (!ownerIdSeed) {
        const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : Math.random().toString(36).slice(2);
        ownerIdSeed = `tab-${random}`;
    }
    return ownerIdSeed;
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") {
        return Promise.reject(new Error("当前环境不支持 IndexedDB：无法建立跨标签页任务占位"));
    }
    if (!dbPromise) {
        dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(STAGE5_RESERVATION_DB_NAME, STAGE5_RESERVATION_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STAGE5_RESERVATION_STORE)) {
                    db.createObjectStore(STAGE5_RESERVATION_STORE, { keyPath: "key" });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error("打开任务占位数据库失败"));
            request.onblocked = () => reject(new Error("任务占位数据库被其他标签页阻塞，请关闭旧页面后重试"));
        });
    }
    return dbPromise;
}

/** 测试 / 升级时关闭连接；不影响已落盘记录。 */
export async function closeStage5ReservationDb() {
    if (!dbPromise) return;
    const db = await dbPromise.catch(() => undefined);
    dbPromise = undefined;
    db?.close();
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("IndexedDB 请求失败"));
    });
}

function runTransaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    return openDb().then((db) => new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STAGE5_RESERVATION_STORE, mode);
        let value: T;
        let failure: unknown;
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => reject(failure ?? tx.error ?? new Error("IndexedDB 事务失败"));
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("IndexedDB 事务被中止"));
        work(tx.objectStore(STAGE5_RESERVATION_STORE)).then((result) => {
            value = result;
        }).catch((error) => {
            failure = error;
            try {
                tx.abort();
            } catch {
                // 事务可能已经结束；保留原始错误。
            }
        });
    }));
}

function isConstraintError(error: unknown) {
    return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "ConstraintError");
}

function matchesReleaseGuard(existing: Stage5TaskReservation, guard?: Stage5ReservationReleaseGuard) {
    if (!guard) return true;
    if (guard.statuses && !guard.statuses.includes(existing.status)) return false;
    if (guard.remoteTaskId === null && existing.remoteTaskId) return false;
    if (typeof guard.remoteTaskId === "string" && existing.remoteTaskId !== guard.remoteTaskId) return false;
    return true;
}

function canClaimResume(status: Stage5ReservationStatus) {
    return status === "submitted" || status === "unknown" || status === "failed";
}

export const indexedDbStage5ReservationPort: Stage5TaskReservationPort = {
    async acquire(input) {
        const now = input.now ?? Date.now();
        const ttlMs = input.ttlMs ?? STAGE5_RESERVATION_TTL_MS;
        const key = stage5ReservationKey(input.projectId, input.shotId, input.signature);
        return runTransaction("readwrite", async (store) => {
            const existing = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
            const plan = planStage5ReservationAcquire(existing, input, now);
            if (plan.action === "blocked") return { ok: false, reason: "held", holder: plan.holder };
            const reservation = buildReservation(existing, input, now, ttlMs, plan.action);
            try {
                if (plan.action === "insert") await requestResult(store.add(reservation));
                else await requestResult(store.put(reservation));
            } catch (error) {
                if (!isConstraintError(error)) throw error;
                const holder = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
                if (!holder) throw error;
                return { ok: false, reason: "held", holder: holderOf(holder) };
            }
            return { ok: true, reservation, takeover: plan.action === "takeover" };
        });
    },
    async update(key, patch, guardTaskId) {
        return runTransaction("readwrite", async (store) => {
            const existing = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
            if (!existing) return false;
            if (guardTaskId && existing.taskId !== guardTaskId) return false;
            const next: Stage5TaskReservation = {
                ...existing,
                ...patch,
                key: existing.key,
                updatedAt: Date.now(),
            };
            await requestResult(store.put(next));
            return true;
        });
    },
    async release(key, taskId, guard) {
        return runTransaction("readwrite", async (store) => {
            const existing = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
            if (!existing || existing.taskId !== taskId) return false;
            if (!matchesReleaseGuard(existing, guard)) return false;
            await requestResult(store.delete(key));
            return true;
        });
    },
    async get(key) {
        return runTransaction("readonly", async (store) => requestResult(store.get(key))) as Promise<Stage5TaskReservation | undefined>;
    },
    async claimResume(key, taskId, ownerId, leaseMs, now = Date.now()) {
        return runTransaction("readwrite", async (store) => {
            const existing = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
            if (!existing) return "missing";
            if (existing.taskId !== taskId) return "mismatch";
            if (!canClaimResume(existing.status)) return "invalid_status";
            if (existing.resumeOwnerId && existing.resumeOwnerId !== ownerId && (existing.resumeLeaseUntil ?? 0) > now) return "busy";
            const next: Stage5TaskReservation = {
                ...existing,
                resumeOwnerId: ownerId,
                resumeLeaseUntil: now + leaseMs,
                updatedAt: now,
            };
            await requestResult(store.put(next));
            return "acquired";
        });
    },
    async renewResume(key, taskId, ownerId, leaseMs, now = Date.now()) {
        return runTransaction("readwrite", async (store) => {
            const existing = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
            if (!existing || existing.taskId !== taskId || existing.resumeOwnerId !== ownerId) return false;
            const next: Stage5TaskReservation = { ...existing, resumeLeaseUntil: now + leaseMs, updatedAt: now };
            await requestResult(store.put(next));
            return true;
        });
    },
    async releaseResume(key, taskId, ownerId) {
        return runTransaction("readwrite", async (store) => {
            const existing = await requestResult(store.get(key)) as Stage5TaskReservation | undefined;
            if (!existing || existing.taskId !== taskId || existing.resumeOwnerId !== ownerId) return false;
            const next: Stage5TaskReservation = { ...existing, resumeOwnerId: undefined, resumeLeaseUntil: undefined, updatedAt: Date.now() };
            await requestResult(store.put(next));
            return true;
        });
    },
};

/** Node / 单元测试用内存实现；检查与写入在同一个同步片段内完成，不会被顺序 await 打断。 */
export function createMemoryStage5ReservationPort(seed?: Iterable<Stage5TaskReservation>): Stage5TaskReservationPort & { records: Map<string, Stage5TaskReservation> } {
    const records = new Map<string, Stage5TaskReservation>();
    for (const item of seed ?? []) records.set(item.key, item);
    return {
        records,
        async acquire(input) {
            const now = input.now ?? Date.now();
            const ttlMs = input.ttlMs ?? STAGE5_RESERVATION_TTL_MS;
            const key = stage5ReservationKey(input.projectId, input.shotId, input.signature);
            const existing = records.get(key);
            const plan = planStage5ReservationAcquire(existing, input, now);
            if (plan.action === "blocked") return { ok: false, reason: "held", holder: plan.holder };
            const reservation = buildReservation(existing, input, now, ttlMs, plan.action);
            records.set(key, reservation);
            return { ok: true, reservation, takeover: plan.action === "takeover" };
        },
        async update(key, patch, guardTaskId) {
            const existing = records.get(key);
            if (!existing) return false;
            if (guardTaskId && existing.taskId !== guardTaskId) return false;
            records.set(key, { ...existing, ...patch, key, updatedAt: Date.now() });
            return true;
        },
        async release(key, taskId, guard) {
            const existing = records.get(key);
            if (!existing || existing.taskId !== taskId) return false;
            if (!matchesReleaseGuard(existing, guard)) return false;
            records.delete(key);
            return true;
        },
        async get(key) {
            return records.get(key);
        },
        async claimResume(key, taskId, ownerId, leaseMs, now = Date.now()) {
            const existing = records.get(key);
            if (!existing) return "missing";
            if (existing.taskId !== taskId) return "mismatch";
            if (!canClaimResume(existing.status)) return "invalid_status";
            if (existing.resumeOwnerId && existing.resumeOwnerId !== ownerId && (existing.resumeLeaseUntil ?? 0) > now) return "busy";
            records.set(key, { ...existing, resumeOwnerId: ownerId, resumeLeaseUntil: now + leaseMs, updatedAt: now });
            return "acquired";
        },
        async renewResume(key, taskId, ownerId, leaseMs, now = Date.now()) {
            const existing = records.get(key);
            if (!existing || existing.taskId !== taskId || existing.resumeOwnerId !== ownerId) return false;
            records.set(key, { ...existing, resumeLeaseUntil: now + leaseMs, updatedAt: now });
            return true;
        },
        async releaseResume(key, taskId, ownerId) {
            const existing = records.get(key);
            if (!existing || existing.taskId !== taskId || existing.resumeOwnerId !== ownerId) return false;
            records.set(key, { ...existing, resumeOwnerId: undefined, resumeLeaseUntil: undefined, updatedAt: Date.now() });
            return true;
        },
    };
}

export function stage5ReservationTtlForStatus(status: Stage5ReservationStatus) {
    if (status === "succeeded") return STAGE5_RESERVATION_SUCCEEDED_TTL_MS;
    if (status === "failed") return STAGE5_RESERVATION_FAILED_TTL_MS;
    if (status === "unknown" || status === "cancelled") return STAGE5_RESERVATION_UNKNOWN_TTL_MS;
    return STAGE5_RESERVATION_TTL_MS;
}

export type Stage5ReservationReconcileInput = {
    projectId: string;
    shotId: string;
    signature: string;
    taskId: string;
    remoteTaskId?: string;
    status?: Extract<Stage5ReservationStatus, "submitted" | "unknown" | "failed" | "succeeded">;
    now?: number;
};

export type Stage5ReservationReconcileResult =
    | { ok: true; action: "created" | "adopted" | "updated" | "unchanged"; reservation: Stage5TaskReservation }
    | { ok: false; reason: "conflict"; holder: Stage5ReservationHolder };

/**
 * 占位记录与任务记录不一致时的收敛入口。
 * - 任务没有占位（旧版本 / 清库）：用任务自己的 taskId 补建，不能抢别人的 key；
 * - 占位已有且 taskId 相同：补写 remoteTaskId / 状态；
 * - 占位属于另一个 taskId：返回 conflict，不改写、不覆盖。
 */
export async function reconcileStage5Reservation(
    port: Stage5TaskReservationPort,
    input: Stage5ReservationReconcileInput,
): Promise<Stage5ReservationReconcileResult> {
    const now = input.now ?? Date.now();
    const key = stage5ReservationKey(input.projectId, input.shotId, input.signature);
    const existing = await port.get(key);
    if (!existing) {
        const acquired = await port.acquire({ projectId: input.projectId, shotId: input.shotId, signature: input.signature, taskId: input.taskId, now });
        if (!acquired.ok) return { ok: false, reason: "conflict", holder: acquired.holder };
        const patch: Stage5ReservationUpdate = {
            status: input.status ?? (input.remoteTaskId ? "submitted" : "unknown"),
            expiresAt: now + stage5ReservationTtlForStatus(input.status ?? (input.remoteTaskId ? "submitted" : "unknown")),
            ...(input.remoteTaskId ? { remoteTaskId: input.remoteTaskId } : {}),
        };
        const updated = await port.update(key, patch, input.taskId);
        const reservation = updated ? await port.get(key) : undefined;
        return reservation
            ? { ok: true, action: "created", reservation }
            : { ok: false, reason: "conflict", holder: holderOf(acquired.reservation) };
    }
    if (existing.taskId !== input.taskId) {
        return { ok: false, reason: "conflict", holder: holderOf(existing) };
    }
    if (input.remoteTaskId && existing.remoteTaskId && input.remoteTaskId !== existing.remoteTaskId) {
        return { ok: false, reason: "conflict", holder: holderOf(existing) };
    }
    const patch: Stage5ReservationUpdate = {};
    if (input.remoteTaskId && existing.remoteTaskId !== input.remoteTaskId) patch.remoteTaskId = input.remoteTaskId;
    if (input.status && existing.status !== "succeeded" && existing.status !== "cancelled" && existing.status !== input.status) {
        patch.status = input.status;
        patch.expiresAt = now + stage5ReservationTtlForStatus(input.status);
    }
    if (Object.keys(patch).length === 0) return { ok: true, action: "unchanged", reservation: existing };
    const updated = await port.update(key, patch, input.taskId);
    const reservation = updated ? await port.get(key) : undefined;
    return reservation
        ? { ok: true, action: "updated", reservation }
        : { ok: false, reason: "conflict", holder: holderOf(existing) };
}

export type Stage5ManualReleaseInput = {
    projectId: string;
    shotId: string;
    signature: string;
    taskId: string;
    remoteTaskId?: string;
    /** 用户核对依据：例如“已按远端 taskId 查询，返回 404 / 无记录”。 */
    evidence: string;
    releasedBy: string;
    now?: number;
};

export type Stage5ManualReleaseAudit = {
    releasedAt: number;
    releasedBy: string;
    originalTaskId: string;
    remoteTaskId?: string;
    evidence: string;
    source: "manual";
};

export type Stage5ManualReleaseResult =
    | { ok: true; audit: Stage5ManualReleaseAudit }
    | { ok: false; error: string };

/**
 * 人工释放 submitted / unknown 占位：必须先由用户确认已核对原任务不存在，并记录依据。
 * 这里再校验一次状态、taskId、remoteTaskId，避免 UI 绕过或另一个标签页已改写。
 */
export async function releaseStage5UnknownReservation(
    port: Stage5TaskReservationPort,
    input: Stage5ManualReleaseInput,
): Promise<Stage5ManualReleaseResult> {
    const evidence = input.evidence.trim();
    if (evidence.length < 8) return { ok: false, error: "人工释放必须填写至少 8 个字的核对依据" };
    if (!input.releasedBy.trim()) return { ok: false, error: "人工释放必须记录操作者" };
    const key = stage5ReservationKey(input.projectId, input.shotId, input.signature);
    const existing = await port.get(key);
    if (!existing) return { ok: false, error: "占位已不存在" };
    if (existing.taskId !== input.taskId) return { ok: false, error: "占位属于另一个本地任务，不能释放" };
    if (existing.status !== "submitted" && existing.status !== "unknown") return { ok: false, error: "只有 submitted / unknown 占位允许人工核对后释放" };
    if (existing.remoteTaskId !== input.remoteTaskId) {
        return { ok: false, error: "远端 taskId 与占位记录不一致，请先刷新后重新核对" };
    }
    const released = await port.release(key, input.taskId, {
        statuses: ["submitted", "unknown"],
        remoteTaskId: existing.remoteTaskId ?? null,
    });
    if (!released) return { ok: false, error: "占位在核对后已被其他标签页改写，未释放，请重新核对" };
    return {
        ok: true,
        audit: {
            releasedAt: input.now ?? Date.now(),
            releasedBy: input.releasedBy.trim(),
            originalTaskId: existing.taskId,
            ...(existing.remoteTaskId ? { remoteTaskId: existing.remoteTaskId } : {}),
            evidence,
            source: "manual",
        },
    };
}

/** 生产环境的便捷入口：固定使用 IndexedDB 实现。 */
export function acquireStage5Reservation(input: Stage5ReservationAcquireInput) {
    return indexedDbStage5ReservationPort.acquire(input);
}

export function updateStage5Reservation(key: string, patch: Stage5ReservationUpdate, guardTaskId?: string) {
    return indexedDbStage5ReservationPort.update(key, patch, guardTaskId);
}

export function releaseStage5Reservation(key: string, taskId: string, guard?: Stage5ReservationReleaseGuard) {
    return indexedDbStage5ReservationPort.release(key, taskId, guard);
}

export function getStage5Reservation(key: string) {
    return indexedDbStage5ReservationPort.get(key);
}

export function claimStage5ResumeLease(key: string, taskId: string, ownerId: string, leaseMs = STAGE5_RESERVATION_RESUME_LEASE_MS, now?: number) {
    return indexedDbStage5ReservationPort.claimResume(key, taskId, ownerId, leaseMs, now);
}

export function renewStage5ResumeLease(key: string, taskId: string, ownerId: string, leaseMs = STAGE5_RESERVATION_RESUME_LEASE_MS, now?: number) {
    return indexedDbStage5ReservationPort.renewResume(key, taskId, ownerId, leaseMs, now);
}

export function releaseStage5ResumeLease(key: string, taskId: string, ownerId: string) {
    return indexedDbStage5ReservationPort.releaseResume(key, taskId, ownerId);
}
