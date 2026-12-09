// Stage 5.4.1：结果身份 / 画幅 / 时长 / 超时语义的确定性回归。
// 全部使用本地 fixture 与 Mock runtime，不开启真实生成、不调用 Bridge、不消耗账号额度。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import type { DoubaoJob } from "@/services/api/doubao-bridge";
import type { Stage5VideoBatchRuntime } from "./stage5-actions-core";
import { createStage5VideoTestApi } from "./stage5-video-test-support";
import {
    stage5RemoteJobMismatch,
    stage5VideoExpectation,
    stage5VideoMetadataMismatch,
} from "./stage5-video-identity";
import { classifyTaskFailure, normalizeStudioTaskStatus, repairTaskSubmitSemantics } from "./task-recovery";
import { useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import {
    fixtureAccount,
    fixtureAccountId,
    fixtureCaps,
    fixtureEpisodeId,
    fixtureProject,
    fixtureProjectId,
    fixtureShotIds,
    resetFixtureStore,
} from "./stage5-test-fixtures";

const referenceImage = { id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" };
const fixtureModel = "builtin-doubao::Seedance 2.0 Mini";

function mp4Blob(size = 64) {
    const bytes = new Uint8Array(size);
    bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
    return new Blob([bytes], { type: "video/mp4" });
}

function apiWith(overrides: Partial<Stage5VideoBatchRuntime> = {}) {
    const counts = { create: 0 };
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => fixtureCaps(),
        listAccounts: async () => [fixtureAccount()],
        resolveReferences: async () => [referenceImage],
        createTask: async () => {
            counts.create += 1;
            return { id: `mock-remote-${counts.create}`, provider: "doubao", model: fixtureModel };
        },
        waitTask: async () => ({ blob: mp4Blob() }),
        storeVideo: async () => ({ storageKey: "video:mock", url: "blob:mock", bytes: 64, mimeType: "video/mp4" }),
        ...overrides,
    });
    return { api, counts };
}

function shotOf() {
    return useStudioStore.getState().projects.find((item) => item.id === fixtureProjectId)?.episodes[0].shots[0];
}

test("5.4.1-1 画幅 / 时长语义校验：16:9 5 秒通过，576×1024 52 秒拒绝，自动不锁比例", () => {
    const expected = stage5VideoExpectation({ ratio: "16:9", seconds: 5 });
    assert.equal(stage5VideoMetadataMismatch({ width: 1280, height: 720, durationMs: 5000 }, expected), "");
    const mismatch = stage5VideoMetadataMismatch({ width: 576, height: 1024, durationMs: 52152 }, expected);
    assert.match(mismatch, /画幅要求 16:9/);
    assert.match(mismatch, /时长要求 5 秒/);
    assert.equal(stage5VideoMetadataMismatch({ width: 576, height: 1024, durationMs: 52152 }, stage5VideoExpectation({ ratio: "自动", seconds: 5 })), "时长要求 5 秒，实际 52.2 秒");
});

test("5.4.1-2 结果身份：requestId / 账号 / 提示词 / 请求参数必须与 Bridge job 一致", () => {
    const job = {
        id: "job-1",
        requestId: "req-1",
        accountId: "acc-1",
        accountName: "测试账号",
        prompt: "红灯笼在雾港夜风中轻轻晃动",
        modelName: "Seedance 2.0 Fast",
        capability: "视频生成",
        mode: "image-to-video",
        status: "succeeded",
        createdAt: new Date().toISOString(),
        files: [],
        error: null,
        requestedParams: { ratio: "16:9", duration: 5 },
        appliedParams: { ratio: "16:9", duration: 5 },
    } as unknown as DoubaoJob;
    const expected = stage5VideoExpectation({ ratio: "16:9", seconds: 5, requestId: "req-1", prompt: "红灯笼在雾港夜风中轻轻晃动", accountId: "acc-1", model: "builtin-doubao::Seedance 2.0 Fast" });
    assert.equal(stage5RemoteJobMismatch(job, expected, "job-1"), "");
    assert.match(stage5RemoteJobMismatch({ ...job, requestId: "req-2" }, expected, "job-1"), /requestId/);
    assert.match(stage5RemoteJobMismatch({ ...job, requestId: null }, expected, "job-1"), /缺少 requestId/);
    assert.match(stage5RemoteJobMismatch({ ...job, accountId: "acc-2" }, expected, "job-1"), /账号不一致/);
    assert.match(stage5RemoteJobMismatch({ ...job, prompt: "另一条视频" }, expected, "job-1"), /提示词/);
    assert.match(stage5RemoteJobMismatch({ ...job, modelName: "Seedance 1.0" }, expected, "job-1"), /模型/);
    assert.match(stage5RemoteJobMismatch({ ...job, requestedParams: { ratio: "9:16", duration: 5 } }, expected, "job-1"), /请求画幅不一致/);
    assert.match(stage5RemoteJobMismatch({ ...job, appliedParams: { ratio: "16:9", duration: 10 } }, expected, "job-1"), /实际应用时长不一致/);
});

test("5.4.1-3 错误画幅 / 时长不能写入正式分镜，任务标记 result_invalid", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith({
        probeVideoMetadata: async () => ({ ok: true, width: 576, height: 1024, durationMs: 52152 }),
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage541-invalid-artifact" });
    assert.equal(result.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "result_invalid");
    assert.equal(task.outputKey, undefined);
    assert.match(task.error ?? "", /画幅|时长/);
    const shot = shotOf();
    assert.equal(shot?.videoRef, undefined);
    assert.equal((shot?.videoVersions ?? []).length, 0);
});

test("5.4.1-4 Bridge job 身份不匹配不能写入正式分镜，且同签名不会重复提交", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const job = {
        id: "mock-remote-1",
        requestId: "other-request",
        accountId: fixtureAccountId,
        accountName: "豆包测试账号",
        prompt: "另一条任务",
        capability: "视频生成",
        mode: "image-to-video",
        status: "succeeded",
        createdAt: new Date().toISOString(),
        files: [],
        error: null,
        requestedParams: { ratio: "9:16", duration: 10 },
    } as unknown as DoubaoJob;
    const { api, counts } = apiWith({ getRemoteJob: async () => job });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage541-bad-identity" });
    assert.equal(result.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "result_invalid");
    assert.match(task.error ?? "", /身份校验失败|requestId|提示词/);
    assert.equal(shotOf()?.videoRef, undefined);
    const again = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage541-bad-identity" });
    assert.equal(again.blocked, true);
    assert.equal(counts.create, 1, "result_invalid 仍占用同一签名，不能自动重复提交");
});

test("5.4.1-5 本地等待超时转 unknown / submitted，远端任务不被重复提交", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counts } = apiWith({
        waitTask: async () => {
            const error = new Error("视频生成超时，请稍后重试");
            error.name = "VideoWaitTimeout";
            throw error;
        },
    });
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage541-timeout" });
    assert.equal(first.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown");
    assert.equal(task.submitState, "submitted");
    assert.match(task.error ?? "", /超时/);
    const again = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage541-timeout" });
    assert.equal(again.blocked, true);
    assert.equal(counts.create, 1, "本地超时后同一远端任务不能被重复创建");
});

test("5.4.1-6 分类器：结果无效与本地超时不靠文案，普通远端失败仍是 failed", () => {
    const task = {
        kind: "video" as const,
        remote: { provider: "doubao" as const, taskId: "job-1", model: fixtureModel },
        submitState: "submitted" as const,
        submitConfirmedAt: new Date().toISOString(),
        error: "",
    };
    assert.equal(classifyTaskFailure({ task, uncertain: false, aborted: false, error: "结果与请求不一致", errorName: "Stage5ResultInvalid" }).status, "result_invalid");
    assert.equal(classifyTaskFailure({ task, uncertain: false, aborted: false, error: "视频生成超时", errorName: "VideoWaitTimeout" }).status, "unknown");
    assert.equal(classifyTaskFailure({ task, uncertain: false, aborted: false, error: "远端明确失败", errorName: "VideoTaskFailed" }).status, "failed");
});

test("5.4.1-7 Bridge 确认轮去重、确认窗口与视频候选回退已收紧", () => {
    const source = readFileSync(new URL("../../../../doubao-bridge/run-doubao.mjs", import.meta.url), "utf8");
    assert.match(source, /const deadlineAt = Date\.now\(\) \+ 60000/);
    assert.match(source, /let observedAnswer = beforeAnswerText/);
    assert.match(source, /if \(!full \|\| full === observedAnswer\) continue/);
    assert.match(source, /const ranked = expectVideo\s*\?\s*(?:answer\.videos|\[\.\.\.answer\.videos\])\s*:/);
    assert.doesNotMatch(source, /capturedVideos\]\.reverse\(\)/);
});

test("5.4.1-8 旧 failed + 远端 + 结果不一致记录修复为 result_invalid，刷新后保持", () => {
    const legacy = {
        id: "task-legacy",
        kind: "video" as const,
        label: "镜 01 · 视频",
        status: "failed" as const,
        submitState: "submitted" as const,
        remote: { provider: "doubao" as const, taskId: "job-legacy", model: fixtureModel },
        error: "视频生成结果：结果与请求不一致：画幅要求 16:9，实际 576×1024；不会写入正式版",
        retryCount: 0,
        logs: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    const repaired = repairTaskSubmitSemantics(legacy);
    assert.equal(repaired.status, "result_invalid");
    assert.equal(repaired.submitState, "submitted");
    assert.match(repaired.note ?? "", /远端结果与本次请求不一致/);
    assert.equal(normalizeStudioTaskStatus("result_invalid"), "result_invalid");
    assert.equal(repairTaskSubmitSemantics(repaired).status, "result_invalid");
});
