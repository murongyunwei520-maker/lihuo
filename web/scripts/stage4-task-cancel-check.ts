// Phase 1.1：取消真实性。本地停止只能进入 cancelling；人工核验必须留下人/时间/方式/说明，不得冒充远端 API。
import assert from "node:assert/strict";

import { useStudioTasks } from "../src/stores/use-studio-tasks";
import type { StudioTask } from "../src/types/studio";

const now = "2026-11-26T15:00:00.000Z";

function task(overrides: Partial<StudioTask> = {}): StudioTask {
    return {
        id: "task-cancel-1",
        kind: "video",
        label: "取消测试",
        status: "running",
        submitState: "submitted",
        remote: { provider: "cloud", taskId: "remote-1", model: "test" },
        retryCount: 0,
        logs: [],
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function reset(value: StudioTask) {
    useStudioTasks.setState({ tasks: [value], maxConcurrent: 1, hydrated: true });
}

// 1. 运行中本地取消：只进入 cancelling，明确未获远端确认。
{
    reset(task());
    useStudioTasks.getState().cancel("task-cancel-1");
    const cancelled = useStudioTasks.getState().tasks[0];
    assert.equal(cancelled.status, "cancelling");
    assert.equal(cancelled.cancelRequest?.method, "local_abort");
    assert.equal(cancelled.cancelRequest?.remoteConfirmed, false);
    assert.equal(Boolean(cancelled.cancelRequest?.requestedAt), true);
    assert.equal(cancelled.finishedAt, undefined, "远端未确认前不得提前释放/结束");
}

// 2. 用户人工核验：记录确认人、时间、方式、说明；不能被当成 API 确认。
{
    useStudioTasks.getState().confirmCancelled("task-cancel-1", { by: "tester", method: "manual", note: "用户人工核验：远端后台已停止" });
    const confirmed = useStudioTasks.getState().tasks[0];
    assert.equal(confirmed.status, "cancelled");
    assert.equal(confirmed.cancelRequest?.remoteConfirmed, true);
    assert.equal(confirmed.cancelRequest?.confirmMethod, "manual");
    assert.equal(confirmed.cancelRequest?.confirmedBy, "tester");
    assert.equal(Boolean(confirmed.cancelRequest?.confirmedAt), true);
    assert.equal(confirmed.cancelRequest?.note, "用户人工核验：远端后台已停止");
    assert.equal(confirmed.cancelRequest?.method, "local_abort", "原取消请求方式不得被改写为 remote_api");
}

// 3. 远端未知：保留 unknown 与不确定性，不自动落成 cancelled。
{
    reset(task());
    useStudioTasks.getState().cancel("task-cancel-1", { outcome: "unknown", error: "远端结果未知" });
    const unknown = useStudioTasks.getState().tasks[0];
    assert.equal(unknown.status, "unknown");
    assert.equal(unknown.submitState, "unknown");
    assert.equal(unknown.cancelRequest?.remoteConfirmed, false);
    assert.equal(unknown.error?.includes("未知"), true);
}

console.log("stage4-task-cancel-check: cancelling/manual-confirm/unknown 3 groups passed");
