#!/usr/bin/env node
/** 3D 导演台消息协议单测：v1 兼容 + v2 清洗 + 提示词生成。零依赖，不启浏览器。 */

import {
    DIRECTOR_PROTOCOL_VERSION,
    normalizeAssets,
    normalizeShot,
    parseDirectorMessage,
    sessionPayload,
    shotPrompt,
} from "../src/lib/canvas/director-protocol.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
    if (ok) {
        pass += 1;
        console.log(`  ✓ ${name}`);
    } else {
        fail += 1;
        console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
    }
};

check("ready 消息识别", parseDirectorMessage({ type: "storyai:director-desk-ready" })?.kind === "ready");
check("未知类型返回 null", parseDirectorMessage({ type: "other" }) === null);
check("非对象返回 null", parseDirectorMessage("x") === null);

const v1 = parseDirectorMessage({ type: "storyai:director-desk-captures-sent", payload: { captures: [{ dataUrl: "data:image/png;base64,AA", fileName: "a.png" }] } });
check("v1 无版本号按 1 处理", v1?.kind === "captures" && v1.version === 1);
check("v1 截图仍可解析", v1?.captures?.[0]?.dataUrl === "data:image/png;base64,AA" && v1.captures[0].shot === undefined);

const v2 = parseDirectorMessage({
    type: "storyai:director-desk-captures-sent",
    payload: {
        protocolVersion: 2,
        captures: [
            {
                dataUrl: "data:image/png;base64,BB",
                shot: { focalLength: 999, shotSize: "medium", composition: "三分法", movement: "缓慢推镜", durationMs: 5000, camera: { position: [1.2, 1.6, 3.4], target: [0, 1.2, 0], fov: 200 } },
            },
        ],
    },
});
check("v2 版本号识别", v2?.kind === "captures" && v2.version === 2);
check("焦距钳制到 300", v2?.captures?.[0]?.shot?.focalLength === 300);
check("视场角钳制到 120", v2?.captures?.[0]?.shot?.camera?.fov === 120);
check("机位三元组保留", JSON.stringify(v2?.captures?.[0]?.shot?.camera?.position) === "[1.2,1.6,3.4]");

const dirty = parseDirectorMessage({
    type: "storyai:director-desk-captures-sent",
    payload: { captures: [{ dataUrl: "data:image/png;base64,CC", shot: { focalLength: "abc", shotSize: "unknown", composition: "  " } }] },
});
check("非法字段逐项丢弃而不是整条失败", dirty?.captures?.[0]?.dataUrl === "data:image/png;base64,CC" && dirty.captures[0].shot === undefined);

check("captures 非数组时为空", parseDirectorMessage({ type: "storyai:director-desk-captures-sent", payload: {} })?.captures?.length === 0);

check("资产清洗去掉空值", JSON.stringify(normalizeAssets({ characters: ["  ", "小满"], scenes: ["茶馆"], props: [] })) === JSON.stringify({ characters: ["小满"], scenes: ["茶馆"], props: undefined }));
check("资产非对象返回空", JSON.stringify(normalizeAssets(null)) === "{}");

const prompt = shotPrompt({ focalLength: 35, shotSize: "medium", composition: "三分法", movement: "缓慢推镜", camera: { position: [1.2, 1.6, 3.4], target: [0, 1.2, 0] } }, { characters: ["小满"], scenes: ["茶馆"] }, 0);
check("提示词含景别与焦距", prompt.includes("中景") && prompt.includes("35mm"));
check("提示词含机位与运镜", prompt.includes("机位") && prompt.includes("缓慢推镜"));
check("提示词含资产", prompt.includes("小满") && prompt.includes("茶馆"));
check("空镜头不生成提示词", shotPrompt(undefined) === "");
check("缺焦距时不臆造", !shotPrompt({ shotSize: "wide" }).includes("mm"));

const payload = sessionPayload("node-1", { characters: ["小满"] });
check("会话载荷声明协议版本", payload.payload.protocolVersion === DIRECTOR_PROTOCOL_VERSION);
check("会话载荷带资产", payload.payload.assets.characters?.[0] === "小满");
check("会话载荷不含凭证", !JSON.stringify(payload).match(/token|secret|apiKey/i));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
