import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyTaskFailure, recoverInterruptedTask, repairTaskSubmitSemantics } from "./task-recovery";
import { mapRemoteJobToOutcome, queryFailedOutcome, remoteCheckBlocker, remoteCheckPatch, remoteResultImportDecision } from "./task-remote";
import { checkStage5VideoCaps } from "./stage5-video-caps";

const now = "2026-11-28T10:00:00.000Z";

function task(overrides: Record<string, unknown> = {}) {
    return {
        id: "task-pe4JS8B0Fg",
        kind: "video",
        label: "镜 01 · 视频",
        projectId: "proj-0-m3wHQu",
        episodeId: "ep-stage52-1",
        shotId: "shot-stage52-01",
        status: "failed",
        submitState: "submitting",
        remote: null,
        error: "云端视频暂不支持参考图，请先在本地渠道使用图生视频",
        retryCount: 0,
        logs: [],
        createdAt: now,
        updatedAt: now,
        ...overrides,
    } as never;
}

function job(status: "queued" | "running" | "succeeded" | "failed", withVideo = true) {
    return {
        id: "job-mx06djid-wkt2",
        status,
        files: withVideo ? [{ index: 0, kind: "video", contentType: "video/mp4" }] : [],
        error: status === "failed" ? { message: "豆包生成失败" } : null,
    } as never;
}

function liveCaps(overrides: Record<string, unknown> = {}) {
    return {
        caps: {
            capability: "视频生成",
            model: { current: "Seedance 2.0 Mini", options: ["Seedance 2.5", "Seedance 2.0 Mini"] },
            ratio: { current: "自动", options: ["自动", "16:9", "9:16"] },
            duration: { current: 10, min: 4, max: 15 },
            resolution: { current: null, options: [], supported: false },
            readAt: "2026-11-28T09:00:00.000Z",
            ...overrides,
        },
        cached: false,
        stale: false,
        source: "live" as const,
        fetchedAt: now,
    };
}

test("1. 创建远端任务之前失败：repair 旧记录为 failed_before_remote，不保留 submitting", () => {
    const repaired = repairTaskSubmitSemantics(task());
    assert.equal(repaired.status, "failed_before_remote");
    assert.equal(repaired.submitState, "not_submitted");
    assert.equal(repaired.remote, null);
    assert.match(repaired.error ?? "", /云端视频暂不支持参考图/);
    const legacyPartial = repairTaskSubmitSemantics(task({ status: "failed_before_remote" }));
    assert.equal(legacyPartial.status, "failed_before_remote");
    assert.equal(legacyPartial.submitState, "not_submitted");
});

test("2. 本地校验失败：classify 为 failed_before_remote，不是 failed / unknown", () => {
    const result = classifyTaskFailure({ task: task(), normalizedStatus: "running", uncertain: false, aborted: false, error: "首帧读取失败" });
    assert.deepEqual(result, { status: "failed_before_remote", submitState: "not_submitted", error: "首帧读取失败" });
});

test("3. 远端 API 超时但可能已接受：unknown，不能 failed", () => {
    const result = classifyTaskFailure({ task: task({ submitState: "submitting" }), normalizedStatus: "submitting", uncertain: true, aborted: false, error: "timeout" });
    assert.equal(result.status, "unknown");
    assert.equal(result.submitState, "unknown");
});

test("4. 远端成功但本地响应丢失：查询原任务后映射 succeeded，并保留原任务身份", () => {
    const outcome = mapRemoteJobToOutcome(job("succeeded"));
    assert.equal(outcome.kind, "succeeded");
    if (outcome.kind !== "succeeded") return;
    assert.equal(outcome.fileIndex, 0);
    const patch = remoteCheckPatch(task({ status: "unknown", remote: { provider: "doubao", taskId: "job-mx06djid-wkt2", model: "Seedance 2.0 Mini" }, submitState: "unknown" }), outcome, now);
    assert.equal(patch.status, "succeeded");
    assert.equal(patch.submitState, "submitted");
});

test("5. unknown 且有远端 ID：允许核对远端，查询使用原 ID", () => {
    const t = task({ status: "unknown", remote: { provider: "doubao", taskId: "job-mx06djid-wkt2", model: "Seedance 2.0 Mini" } });
    assert.equal(remoteCheckBlocker(t), "");
    assert.equal(remoteCheckPatch(t, mapRemoteJobToOutcome(job("running")), now).status, "running");
});

test("6. unknown 且没有远端 ID：阻断核对，不提供虚假入口", () => {
    const t = task({ status: "unknown" });
    assert.match(remoteCheckBlocker(t), /没有远端任务 ID/);
});

test("7. 核对远端调用链不包含 createVideoGenerationTask / nanoid", () => {
    const source = readFileSync(new URL("./stage5-actions-core.ts", import.meta.url), "utf8");
    const start = source.indexOf("export async function checkRemoteStudioTask");
    assert.ok(start > 0);
    const end = source.indexOf("export async function resumeRemoteStudioTask", start);
    const body = source.slice(start, end);
    assert.match(body, /getJob\(/);
    assert.doesNotMatch(body, /createVideoGenerationTask|nanoid|createVideoJob|stage5VideoDuplicateTask/);
});

test("8. 续查任务调用链不创建新任务 / 新 ID", () => {
    const source = readFileSync(new URL("./stage5-actions-core.ts", import.meta.url), "utf8");
    const start = source.indexOf("export async function resumeRemoteStudioTask");
    const end = source.indexOf("/** 对白 / 旁白", start);
    const body = source.slice(start, end);
    assert.match(body, /getJob\(task\.remote\.taskId\)/);
    assert.doesNotMatch(body, /createVideoGenerationTask|nanoid|createVideoJob/);
});

test("9. 核对成功更新原任务；失败保持 unknown", () => {
    const t = task({ status: "unknown", remote: { provider: "doubao", taskId: "job-mx06djid-wkt2", model: "Seedance 2.0 Mini" }, submitState: "submitted" });
    const success = remoteCheckPatch(t, mapRemoteJobToOutcome(job("succeeded")), now);
    assert.equal(success.status, "succeeded");
    const unknown = remoteCheckPatch(t, queryFailedOutcome("桥接断开"), now);
    assert.equal(unknown.status, "unknown");
    assert.equal(unknown.submitState, "submitted");
    assert.match(unknown.error ?? "", /桥接断开/);
});

test("10. 远端明确失败才 failed；远端运行中更新 running", () => {
    const t = task({ status: "unknown", remote: { provider: "doubao", taskId: "job-mx06djid-wkt2", model: "Seedance 2.0 Mini" } });
    const failed = remoteCheckPatch(t, mapRemoteJobToOutcome(job("failed")), now);
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /豆包生成失败/);
    const running = remoteCheckPatch(t, mapRemoteJobToOutcome(job("running")), now);
    assert.equal(running.status, "running");
    assert.equal(running.submitState, "submitted");
});

test("11. 页面刷新：running / 已提交任务恢复 unknown；纯排队恢复 interrupted", () => {
    const running = recoverInterruptedTask(task({ status: "running", submitState: "submitted", remote: { provider: "doubao", taskId: "job-mx06djid-wkt2", model: "Seedance 2.0 Mini" } }), now);
    assert.equal(running.status, "unknown");
    const queued = recoverInterruptedTask(task({ status: "queued", submitState: "not_submitted", remote: null }), now);
    assert.equal(queued.status, "interrupted");
    const failedBefore = recoverInterruptedTask(task(), now);
    assert.equal(failedBefore.status, "failed_before_remote");
});

test("12. 旧 handoff 结果只候选；新 handoff 正式视频不被旧任务覆盖", () => {
    assert.equal(remoteResultImportDecision({ sourceHandoffId: "sbh-11ocbs0", sourceStoryboardVersion: 1, liveHandoffId: "sbh-17ypkj9", liveStoryboardVersion: 1, shotHasVideo: true }).makeOfficial, false);
    assert.equal(remoteResultImportDecision({ sourceHandoffId: "sbh-17ypkj9", sourceStoryboardVersion: 1, liveHandoffId: "sbh-17ypkj9", liveStoryboardVersion: 1, shotHasVideo: true }).makeOfficial, false);
    assert.equal(remoteResultImportDecision({ sourceHandoffId: "sbh-17ypkj9", sourceStoryboardVersion: 1, liveHandoffId: "sbh-17ypkj9", liveStoryboardVersion: 1, shotHasVideo: false }).makeOfficial, true);
});

test("13. video-caps 缓存与真实刷新必须区分；缓存不能当作 live", () => {
    const targets = [{ model: "builtin-doubao::Seedance 2.0 Mini", ratio: "16:9", seconds: 10, quality: "自动" }];
    const cached = checkStage5VideoCaps({ snapshot: { ...liveCaps(), cached: true, source: "cache" }, targets, requireLive: false });
    assert.equal(cached.ok, true);
    assert.equal(cached.status, "warn");
    assert.match(cached.warnings.join(" "), /缓存/);
    const cachedAsFormal = checkStage5VideoCaps({ snapshot: { ...liveCaps(), cached: true, source: "cache" }, targets, requireLive: true });
    assert.equal(cachedAsFormal.ok, false);
    assert.match(cachedAsFormal.message, /不是本次真实刷新/);
});

test("14. stale 能力快照不能冒充最新能力；模型/时长/比例/分辨率不匹配都阻断", () => {
    const targets = [{ model: "builtin-doubao::Seedance 2.0 Mini", ratio: "16:9", seconds: 10, quality: "自动" }];
    assert.equal(checkStage5VideoCaps({ snapshot: { ...liveCaps(), stale: true, cached: true, source: "stale-cache" }, targets, requireLive: true }).ok, false);
    assert.match(checkStage5VideoCaps({ snapshot: liveCaps({ model: { current: "Seedance 2.5", options: ["Seedance 2.5"] } }), targets, requireLive: true }).message, /模型/);
    assert.match(checkStage5VideoCaps({ snapshot: liveCaps({ duration: { current: 10, min: 4, max: 8 } }), targets, requireLive: true }).message, /时长/);
    assert.match(checkStage5VideoCaps({ snapshot: liveCaps({ ratio: { current: "自动", options: ["自动", "9:16"] } }), targets, requireLive: true }).message, /比例/);
    assert.match(checkStage5VideoCaps({ snapshot: liveCaps(), targets: [{ ...targets[0], quality: "720p" }], requireLive: true }).message, /分辨率/);
});

test("15. 原有 Stage 5 测试文件与 4F 源码保留（仅确认存在，不修改）", () => {
    for (const path of ["../../../tests/stage5-workbench.test.ts", "../../../tests/stage5-production.test.ts", "./stage4f-handoff.ts"]) {
        assert.doesNotThrow(() => readFileSync(new URL(path, import.meta.url), "utf8"));
    }
});
