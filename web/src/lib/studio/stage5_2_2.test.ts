import { test } from "node:test";
import assert from "node:assert/strict";

import { buildDoubaoVideoRequestedParams, doubaoVideoResolution } from "../../services/api/doubao-request-params";
import { checkStage5VideoCaps } from "./stage5-video-caps";
import { remoteResultImportDecision } from "./task-remote";

const readAt = "2026-11-28T10:21:37.425Z";

function caps(overrides: Record<string, unknown> = {}) {
    return {
        caps: {
            capability: "视频生成",
            model: { current: "Seedance 2.0 Mini", options: ["Seedance 2.5", "Seedance 2.0 Mini"] },
            ratio: { current: "自动", options: ["自动", "16:9", "9:16"] },
            duration: { current: 10, min: 4, max: 15 },
            resolution: { current: null, options: [], supported: false },
            readAt,
            ...overrides,
        },
        cached: false,
        stale: false,
        source: "live" as const,
        fetchedAt: "2026-11-28T11:00:00.000Z",
    };
}

test("1. 自动分辨率不生成显式 resolution，显式清晰度仍规范化", () => {
    assert.equal(doubaoVideoResolution("自动"), undefined);
    assert.equal(doubaoVideoResolution("auto"), undefined);
    assert.equal(doubaoVideoResolution(""), undefined);
    assert.equal(doubaoVideoResolution("720P"), "720p");
    assert.equal(doubaoVideoResolution("1080p"), "1080p");
});

test("2. 实际内置豆包 requestedParams 在自动画质下没有 resolution 字段", () => {
    const requested = buildDoubaoVideoRequestedParams({
        model: "Seedance 2.0 Mini",
        mode: "image-to-video",
        ratio: "16:9",
        duration: 10,
        size: "16:9",
        resolution: doubaoVideoResolution("自动"),
        count: 1,
        attachmentCount: 1,
    });
    assert.deepEqual(requested, {
        model: "Seedance 2.0 Mini",
        mode: "image-to-video",
        ratio: "16:9",
        size: "16:9",
        duration: 10,
        count: 1,
        attachmentCount: 1,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(requested, "resolution"), false);
});

test("3. 面板没有分辨率控件时，自动画质可以通过能力校验", () => {
    const check = checkStage5VideoCaps({
        snapshot: caps(),
        requireLive: true,
        targets: [{ model: "Seedance 2.0 Mini", ratio: "16:9", seconds: 10, quality: "自动" }],
    });
    assert.equal(check.ok, true);
    assert.equal(check.status, "pass");
});

test("4. 刷新失败保留的 stale-cache 会被前端识别并阻断正式提交", () => {
    const snapshot = { ...caps(), stale: true, cached: true, source: "stale-cache" as const, fetchedAt: "2026-11-28T11:46:32.172Z" };
    const check = checkStage5VideoCaps({
        snapshot,
        requireLive: true,
        targets: [{ model: "Seedance 2.0 Mini", ratio: "16:9", seconds: 10, quality: "自动" }],
    });
    assert.equal(snapshot.caps.readAt, readAt);
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.source, "stale-cache");
    assert.equal(check.ok, false);
    assert.equal(check.status, "block");
    assert.match(check.message, /stale|过期|刷新失败/i);
});

test("5. 没有 live handoff 的核对导入只能成为候选", () => {
    const decision = remoteResultImportDecision({
        sourceHandoffId: "",
        sourceStoryboardVersion: undefined,
        liveHandoffId: undefined,
        liveStoryboardVersion: undefined,
        shotHasVideo: false,
    });
    assert.equal(decision.makeOfficial, false);
    assert.match(decision.note, /候选/);
});
