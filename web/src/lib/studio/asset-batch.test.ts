// 资产批量出图的确定性回归：计划层选谁 / 什么形式 / 什么比例，业务层是否一次性提交并按 assetId 回传。
// 全部本地 fixture；不调用模型、不发起网络请求、不消耗额度。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";

import { useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks, type StudioTaskOutcome } from "@/stores/use-studio-tasks";
import type { StudioProject } from "@/types/studio";

import { ASSET_BATCH_MAX, planAssetBatch } from "./asset-batch";
import { createStudioProject } from "./factory";
import { runAssetImageBatch, type AssetImageStart } from "./stage5-actions-core";

const now = "2026-12-01T00:00:00.000Z";

function seed() {
    const project = createStudioProject({ title: "批量测试", targetSeconds: 60 });
    useStudioStore.setState({ projects: [project], hydrated: true });
    useStudioTasks.setState({ tasks: [], hydrated: true });
    const id = project.id;
    const store = useStudioStore.getState();
    const hero = store.createAsset(id, "character", "沈砚")!;
    store.updateAsset(id, hero, { generationForm: "sheet", imageRatio: "16:9" });
    const look = store.createAsset(id, "character", "沈砚 · 黑衣")!;
    store.updateAsset(id, look, { layer: "look", ownerAssetId: hero, generationForm: "sheet" });
    const scene = store.createAsset(id, "scene", "山门")!;
    const prop = store.createAsset(id, "prop", "青铜古剑")!;
    const silent = store.createAsset(id, "character", "陆青梧")!;
    return { id, hero, look, scene, prop, silent };
}

function projectOf(): StudioProject {
    return useStudioStore.getState().projects[0];
}

test("BATCH-1 计划层：去重、未知 / 未选形式逐个拦下，比例按资产优先", () => {
    const { id, hero, look, scene, prop, silent } = seed();
    useStudioStore.getState().updateAsset(id, hero, { officialRef: "media/hero.png" });
    const before = projectOf();
    const plan = planAssetBatch(before, [hero, look, scene, prop, silent, hero, "missing-asset"]);
    assert.deepEqual(plan.items.map((item) => item.assetId), [hero, look, scene, prop], "重复 ID 只保留一次，未选形式的人物不进计划");
    assert.equal(plan.items[0].form, "sheet");
    assert.equal(plan.items[0].ratio, "16:9", "资产自己的比例优先于项目比例");
    assert.equal(plan.items[1].form, "sheet", "造型沿用自己已选的形式");
    assert.equal(plan.items[2].ratio, before.settings.imageRatio || "自动", "没有资产比例时跟随项目");
    assert.equal(plan.items[0].firstImage, false, "已有正式参考图的资产只进候选版");
    const reasons = Object.fromEntries(plan.blocked.map((item) => [item.assetId, item.reason]));
    assert.match(reasons[silent] ?? "", /还没有选择人物生成形式/);
    assert.match(reasons["missing-asset"] ?? "", /资产不存在/);
    assert.equal(ASSET_BATCH_MAX >= 20, true, "批量上限必须能覆盖常规资产量");
});

test("BATCH-1b 计划层：造型所属本体没有正式参考图时拦下，避免换装换脸", () => {
    const { hero, look } = seed();
    const plan = planAssetBatch(projectOf(), [hero, look]);
    const reasons = Object.fromEntries(plan.blocked.map((item) => [item.assetId, item.reason]));
    assert.match(reasons[look] ?? "", /还没有正式参考图/);
    assert.equal(plan.items.some((item) => item.assetId === look), false);
});

test("BATCH-2 计划层：旧项目没选形式时按立绘兜底，不被批量卡住", () => {
    const { id, silent } = seed();
    useStudioStore.getState().updateProject(id, { flowConfirmations: { ...projectOf().flowConfirmations, legacyBypassAt: now } });
    const plan = planAssetBatch(projectOf(), [silent]);
    assert.equal(plan.blocked.length, 0);
    assert.equal(plan.items[0]?.form, "portrait");
});

test("BATCH-3 业务层：先一次性提交全部资产，再并发等结果，结果按 assetId 对应", async () => {
    const { id, hero, look, scene } = seed();
    useStudioStore.getState().updateAsset(id, hero, { officialRef: "media/hero.png" });
    const starts: string[] = [];
    const modes: Array<string | undefined> = [];
    const settles: Array<{ assetId: string; resolve: (outcome: StudioTaskOutcome) => void }> = [];
    const start = async (_projectId: string, assetId: string, options?: { executionMode?: "serial" | "parallel" }): Promise<AssetImageStart> => {
        starts.push(assetId);
        modes.push(options?.executionMode);
        const promise = new Promise<StudioTaskOutcome>((resolve) => settles.push({ assetId, resolve }));
        return { ok: true, taskId: `task-${assetId}`, promise };
    };
    const running = runAssetImageBatch(id, [hero, look, scene], { start });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(starts, [hero, look, scene], "三张都在任何一张出结果之前就提交完了，不存在逐个等待");
    assert.deepEqual(modes, ["parallel", "parallel", "parallel"], "批量默认同账号并发提交，不被账号队列逐个卡住");
    assert.equal(settles.length, 3);
    // 故意逆序返回结果：产物归属必须按 assetId，而不是按提交 / 返回顺序。
    settles[2].resolve({ id: "t3", status: "succeeded", outputKey: "media/scene.png" });
    settles[0].resolve({ id: "t1", status: "failed", error: "模型拒绝" });
    settles[1].resolve({ id: "t2", status: "succeeded", outputKey: "media/look.png" });
    const result = await running;
    assert.equal(result.started.length, 3);
    assert.deepEqual(result.started.map((item) => item.assetId), [hero, look, scene]);
    assert.deepEqual(result.started.map((item) => item.taskId), [`task-${hero}`, `task-${look}`, `task-${scene}`]);
    const byAsset = Object.fromEntries(result.results.map((item) => [item.assetId, item]));
    assert.equal(byAsset[hero].ok, false);
    assert.equal(byAsset[hero].error, "模型拒绝");
    assert.equal(byAsset[look].ok, true);
    assert.equal(byAsset[scene].ok, true);
    assert.equal(byAsset[look].taskId, `task-${look}`, "结果里的 taskId 必须与资产一一对应");
    assert.equal(result.ok, false);
    assert.equal(result.blocked.length, 0);
});

test("BATCH-4 业务层真实路径：每个资产各建一条任务，失败停在本地模型校验，不发网络请求", async () => {
    const { id, hero, look, scene } = seed();
    useStudioStore.getState().updateAsset(id, hero, { officialRef: "media/hero.png" });
    useStudioStore.getState().updateProject(id, { settings: { ...projectOf().settings, imageModel: "mock-image-model" } });
    const result = await runAssetImageBatch(id, [hero, look, scene]);
    assert.equal(result.started.length, 3, "三个资产都要有自己的任务");
    assert.deepEqual(result.started.map((item) => item.assetId), [hero, look, scene]);
    assert.equal(result.results.length, 3);
    for (const item of result.results) {
        assert.equal(item.ok, false);
        assert.match(item.error ?? "", /请先在配置里选择云端生图模型/, "停在本地模型校验，未发请求");
    }
    const tasks = useStudioTasks.getState().tasks.filter((task) => task.kind === "image");
    assert.equal(tasks.length, 3);
    assert.deepEqual(new Set(tasks.map((task) => task.assetId)), new Set([hero, look, scene]), "任务必须带各自 assetId，产物才能回传原位");
    assert.equal(new Set(tasks.map((task) => task.prompt)).size, 3, "每个资产用自己的提示词，不复用同一份");
});

test("BATCH-5 业务层：没有可生成的资产时直接返回原因，不创建任何任务", async () => {
    const { id, silent } = seed();
    const result = await runAssetImageBatch(id, [silent, "missing-asset"]);
    assert.equal(result.ok, false);
    assert.equal(result.started.length, 0);
    assert.equal(result.results.length, 0);
    assert.equal(result.blocked.length, 2);
    assert.match(result.error ?? "", /生成形式|资产不存在/);
    assert.equal(useStudioTasks.getState().tasks.length, 0, "被拦下的资产不得创建任务");
});
