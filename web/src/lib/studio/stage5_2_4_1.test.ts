// Stage 5.2.4.1：验证正式生产模块的导出边界与测试适配层隔离。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import * as actions from "./actions";
import * as studioCore from "./stage5-actions-core";
import * as video from "@/services/api/video";
import * as videoCore from "@/services/api/video-core";
import { STAGE5_FORMAL_GENERATION_ENABLED } from "./stage5-workbench";
import { createStage5VideoTestApi } from "./stage5-video-test-support";
import { createVideoGenerationTaskTestApi } from "@/services/api/video-test-support";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(testDir, "../..");

async function readSources() {
    const entries = await fs.promises.readdir(srcRoot, { recursive: true, withFileTypes: true });
    const files = entries.filter(entry => !entry.isDirectory() && /\.tsx?$/.test(entry.name));
    const sources: { relative: string; source: string }[] = [];
    const batchSize = 32;
    for (let i = 0; i < files.length; i += batchSize) {
        const batch = await Promise.all(files.slice(i, i + batchSize).map(async entry => {
            const file = path.join(entry.parentPath, entry.name);
            const relative = path.relative(srcRoot, file).replaceAll("\\", "/");
            return { relative, source: await fs.promises.readFile(file, "utf8") };
        }));
        sources.push(...batch);
    }
    return sources;
}

let snapshot: ReturnType<typeof readSources> | undefined;
function productionSources() {
    return snapshot ??= readSources();
}

function importsCore(source: string, basename: string) {
    return new RegExp(`(?:from\\s*|import\\s*(?:\\(\\s*)?|require\\s*\\(\\s*)["'][^"']*${basename}["']`).test(source);
}

const studioInternalExports = [
    "createStage5VideoTestApi",
    "stage5VideoRuntime",
    "stage5VideoBatchRuntime",
    "runShotVideoInternal",
    "runStage5VideoBatchInternal",
    "regenerateStudioTaskInternal",
    "toReferenceImages",
];

test("5.2.4.1-A 正式 actions.ts 不公开测试工厂或内部 runtime 导出", () => {
    const expected = [
        "runAssetImage",
        "runAssetImageBatch",
        "runShotImage",
        "videoHandoffGate",
        "resolveVideoResumeIdentity",
        "handoffTaskBinding",
        "stage5VideoDuplicateTask",
        "stage5VideoResultStillCurrent",
        "runShotVideo",
        "runStage5VideoBatch",
        "resumeShotVideo",
        "checkRemoteStudioTask",
        "resumeRemoteStudioTask",
        "releaseUnknownVideoReservation",
        "runShotAudio",
        "runOutline",
        "runScript",
        "runEpisodePlan",
        "runSplitEpisode",
        "runShotFill",
        "runContinuityReview",
        "uploadAssetReference",
        "uploadShotImage",
        "uploadShotVideo",
        "uploadShotSfx",
        "uploadVideoLastFrame",
        "regenerateStudioTask",
        "rerunStudioTask",
    ].sort();
    assert.deepEqual(Object.keys(actions).sort(), expected, "actions.ts 只允许导出业务动作白名单");
    assert.equal("runShotVideo" in actions, true);
    assert.equal("runStage5VideoBatch" in actions, true);
    assert.equal("regenerateStudioTask" in actions, true);
    for (const key of studioInternalExports) {
        assert.equal(key in actions, false, `actions.ts 不得导出 ${key}`);
    }
    assert.equal("createStage5VideoTestApi" in studioCore, false, "内部实现模块也不得导出测试工厂");
});

test("5.2.4.1-B 正式 video.ts 不公开测试路由工厂或内部实现", () => {
    const expected = [
        "requestVideoGeneration",
        "waitForVideoGenerationTask",
        "isVideoTaskFailed",
        "resolveVideoGenerationRoute",
        "createVideoGenerationTask",
        "cancelCloudVideoTask",
        "pollVideoGenerationTask",
        "storeGeneratedVideo",
    ].sort();
    assert.deepEqual(Object.keys(video).sort(), expected, "video.ts 只允许导出业务 API 白名单");
    assert.equal("createVideoGenerationTask" in video, true);
    assert.equal("resolveVideoGenerationRoute" in video, true);
    for (const key of ["createVideoGenerationTaskTestApi", "createVideoGenerationTaskInternal", "rejectVideoRouteHooks"]) {
        assert.equal(key in video, false, `video.ts 不得导出 ${key}`);
    }
    assert.equal("createVideoGenerationTaskTestApi" in videoCore, false, "内部实现模块也不得导出测试工厂");
});

test("5.2.4.1-C 正式入口运行时拒绝 Mock runtime / routeHooks", async () => {
    await assert.rejects(
        () => actions.runShotVideo("proj-stage5241", "ep-stage5241", "shot-stage5241", { confirmed: true, runtime: {} } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => actions.runStage5VideoBatch({ runtime: {} } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => actions.regenerateStudioTask({} as never, { runtime: {} } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => actions.runShotVideo("proj-stage5241", "ep-stage5241", "shot-stage5241", { capsSnapshot: {} } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => actions.runStage5VideoBatch({ formalGenerationEnabled: true } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => actions.regenerateStudioTask({} as never, { createTask: () => undefined } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => video.createVideoGenerationTask({} as never, "prompt", [], { routeHooks: {} } as never),
        /不接受 routeHooks/,
    );
});

test("5.2.4.1-D 测试适配层仍导出专用工厂，且不影响正式开关常量", () => {
    assert.equal(typeof createStage5VideoTestApi, "function");
    assert.equal(typeof createVideoGenerationTaskTestApi, "function");
    assert.equal(STAGE5_FORMAL_GENERATION_ENABLED, false);
    // 工厂只在返回对象的 runtime 中接受测试覆盖；正式常量在调用前后保持不变。
    createStage5VideoTestApi({ formalGenerationEnabled: true });
    assert.equal(STAGE5_FORMAL_GENERATION_ENABLED, false);
});

test("5.2.4.1-E 生产源码不得绕过 facade 直接导入内部实现模块", async () => {
    const allow = new Set([
        "lib/studio/actions.ts",
        "lib/studio/stage5-video-test-support.ts",
        "services/api/video.ts",
        "services/api/video-test-support.ts",
    ]);
    const violations = (await productionSources())
        .filter(({ relative }) => !relative.endsWith(".test.ts") && !allow.has(relative))
        .filter(({ source }) => {
            return importsCore(source, "stage5-actions-core") || importsCore(source, "video-core");
        }).map(({ relative }) => relative);
    assert.deepEqual(violations, [], `以下生产文件绕过了正式 facade：${violations.join("、")}`);
});

test("5.2.4.1-F 生产源码不得导入测试适配层", async () => {
    const violations = (await productionSources())
        .filter(({ relative }) => !relative.endsWith(".test.ts"))
        .filter(({ source }) => {
            return importsCore(source, "stage5-video-test-support") || importsCore(source, "video-test-support");
        }).map(({ relative }) => relative);
    assert.deepEqual(violations, [], `以下生产文件导入了测试适配层：${violations.join("、")}`);
});

const testSupportFiles = new Set([
    "lib/studio/stage5-video-test-support.ts",
    "services/api/video-test-support.ts",
]);
const internalImplementationFiles = new Set([
    "lib/studio/stage5-actions-core.ts",
    "services/api/video-core.ts",
    ...testSupportFiles,
]);

function isTestFile(relative: string) {
    return /\.(test|spec)\.(ts|tsx)$/.test(relative);
}

test("5.2.4.1-G 生产源码不得直接导出或转发测试工厂", async () => {
    const factories = ["createStage5VideoTestApi", "createVideoGenerationTaskTestApi"];
    const reExportTestSupport = /export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["'][^"']*(?:stage5-video-test-support|video-test-support)["']/;
    const reExportInternalCore = /export\s+(?:type\s+)?\*\s+from\s+["'][^"']*(?:stage5-actions-core|video-core)["']/;
    const violations = (await productionSources())
        .filter(({ relative }) => !isTestFile(relative) && !testSupportFiles.has(relative))
        .flatMap(({ relative, source }) => {
            const reasons = factories.filter((name) => {
                const directExport = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var|class)\\s+${name}\\b`);
                const exportList = new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`);
                const defaultExport = new RegExp(`export\\s+default\\s+[^;\\n]*\\b${name}\\b`);
                return directExport.test(source) || exportList.test(source) || defaultExport.test(source);
            });
            if (reExportTestSupport.test(source)) reasons.push("re-export test-support");
            if (reExportInternalCore.test(source)) reasons.push("re-export internal-core");
            return reasons.length ? [`${relative}：${reasons.join("、")}`] : [];
        });
    assert.deepEqual(violations, [], `以下生产模块仍暴露测试工厂：${violations.join("；")}`);
});

test("5.2.4.1-H 正式生产入口不得引用内部实现或测试工厂符号", async () => {
    const forbiddenSymbols = [
        "createStage5VideoTestApi",
        "createVideoGenerationTaskTestApi",
        "runShotVideoInternal",
        "runStage5VideoBatchInternal",
        "regenerateStudioTaskInternal",
        "createVideoGenerationTaskInternal",
        "stage5VideoRuntime",
        "stage5VideoBatchRuntime",
        "Stage5VideoRuntime",
        "Stage5VideoBatchRuntime",
        "VideoRouteHooks",
        "toReferenceImages",
        "rejectStage5TestInjection",
        "STAGE5_TEST_INJECTION_KEYS",
        "rejectVideoRouteHooks",
    ];
    const forbidden = new RegExp(`\\b(?:${forbiddenSymbols.join("|")})\\b`);
    const violations = (await productionSources())
        .filter(({ relative }) => !isTestFile(relative) && !internalImplementationFiles.has(relative))
        .filter(({ source }) => forbidden.test(source)).map(({ relative }) => relative);
    assert.deepEqual(violations, [], `以下正式生产文件引用了测试/内部实现符号：${violations.join("、")}`);
});

function calleeName(expression: ts.Expression): string | undefined {
    if (ts.isIdentifier(expression)) return expression.text;
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)) return expression.name.text;
    return undefined;
}

function objectLiteralKey(property: ts.ObjectLiteralElementLike, sourceFile: ts.SourceFile): string | undefined {
    if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property)) {
        const name = property.name;
        if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
        return name.getText(sourceFile);
    }
    return undefined;
}

test("5.2.4.1-I 正式生产入口调用参数不得包含测试注入字段", async () => {
    const formalEntries = new Set(["runShotVideo", "runStage5VideoBatch", "regenerateStudioTask", "createVideoGenerationTask"]);
    const injectionKeys = new Set([
        "runtime",
        "capsSnapshot",
        "runShotVideo",
        "formalGenerationEnabled",
        "fetchVideoCaps",
        "createTask",
        "checkVideoCaps",
        "routeHooks",
        "runPreflight",
        "waitTask",
        "storeVideo",
        "resolveReferences",
    ]);
    const violations: string[] = [];
    for (const { relative, source } of (await productionSources()).filter(({ relative }) => !isTestFile(relative) && !internalImplementationFiles.has(relative))) {
        const file = path.join(srcRoot, relative);
        const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node) && formalEntries.has(calleeName(node.expression) ?? "")) {
                for (const argument of node.arguments) {
                    if (!ts.isObjectLiteralExpression(argument)) continue;
                    for (const property of argument.properties) {
                        const key = objectLiteralKey(property, sourceFile);
                        if (!key || !injectionKeys.has(key)) continue;
                        const line = sourceFile.getLineAndCharacterOfPosition(property.getStart(sourceFile)).line + 1;
                        violations.push(`${relative}:${line} ${calleeName(node.expression)} 参数包含 ${key}`);
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);
    }
    assert.deepEqual(violations, [], `以下正式入口调用仍传入测试注入字段：${violations.join("；")}`);
});
