import { STUDIO_ASSET_KIND_LABEL, type StudioAsset, type StudioCharacterForm, type StudioEpisode, type StudioProject, type StudioShot } from "@/types/studio";

// 提示词自动组装：项目视觉规范 + 人物/场景/服装/道具资产 + 镜头描述 + 摄影参数 + 用户补充。
// 页面只展示结果，允许手动改写；不要在页面里各拼一套。

function clean(value: string | undefined | null) {
    return (value ?? "").trim();
}

export function officialVersionOf(asset: StudioAsset) {
    if (!asset.officialRef) return "";
    const matched = asset.versions.find((version) => version.storageKey === asset.officialRef);
    return matched?.id ?? asset.officialRef;
}

export function assetVersionSnapshot(project: StudioProject, shot: StudioShot, episode?: StudioEpisode): Record<string, string> {
    const snapshot: Record<string, string> = {};
    for (const asset of assetsOfShot(project, shot, episode)) {
        const version = officialVersionOf(asset);
        if (version) snapshot[asset.id] = version;
    }
    return snapshot;
}

const KIND_WEIGHT: Record<StudioAsset["kind"], number> = { character: 0, scene: 1, costume: 2, prop: 3 };

function nameKey(text: string) {
    return text
        .toLowerCase()
        .replace(/[\s\u3000・·]+/g, "")
        .replace(/[。！？!?，,、；;：:「」『』“”"'（）()\[\]【】…—\-]+/g, "");
}

/** 这一镜要带的资产：显式绑定的 + 按出场人物名匹配的 + 场景资产 + 画面描述里提到但没绑定的服装/道具。 */
export function assetsOfShot(project: StudioProject, shot: StudioShot, episode?: StudioEpisode): StudioAsset[] {
    const byId = new Map(project.assets.map((asset) => [asset.id, asset]));
    const bound = shot.assetIds.map((id) => byId.get(id)).filter((asset): asset is StudioAsset => Boolean(asset));
    // AI 拆镜通常只写人物名，不写资产 id；这里按名字补齐，避免提示词和参考图漏掉主角。
    const named = project.assets.filter((asset) => asset.kind === "character" && (asset.layer ?? "identity") === "identity" && shot.characterNames.some((name) => nameKey(name) === nameKey(asset.name)));
    // 同一人物在不同集换装：按集号带上对应造型/状态资产，本体仍作为一致性锚点。
    const staged = episode
        ? named.flatMap((identity) => project.assets.filter((asset) => asset.ownerAssetId === identity.id && !asset.archived && asset.episodeNos?.includes(episode.no)))
        : [];
    const scene = episode ? sceneAssetOf(project, episode, shot) : null;
    const haystack = nameKey([shot.description, shot.action, shot.line, shot.expression, shot.sceneName, shot.environment].filter(Boolean).join(" "));
    const extra = project.assets.filter((asset) => {
        if (shot.assetIds.includes(asset.id)) return false;
        if (asset.kind !== "prop" && asset.kind !== "costume") return false;
        const key = nameKey(asset.name);
        return Boolean(key) && haystack.includes(key);
    });
    const seen = new Set<string>();
    return [...bound, ...named, ...staged, ...(scene ? [scene] : []), ...extra]
        .filter((asset) => {
            if (seen.has(asset.id)) return false;
            seen.add(asset.id);
            return true;
        })
        .sort((left, right) => KIND_WEIGHT[left.kind] - KIND_WEIGHT[right.kind]);
}

export function sceneAssetOf(project: StudioProject, episode: StudioEpisode, shot: StudioShot): StudioAsset | null {
    const scene = episode.scenes.find((item) => item.id === shot.sceneId);
    if (scene?.assetId) return project.assets.find((asset) => asset.id === scene.assetId) ?? null;
    const name = clean(shot.sceneName);
    if (!name) return null;
    return project.assets.find((asset) => asset.kind === "scene" && clean(asset.name) === name) ?? null;
}

export function referenceKeysForShot(project: StudioProject, shot: StudioShot, episode?: StudioEpisode, max = 6): string[] {
    const keys = assetsOfShot(project, shot, episode)
        .map((asset) => asset.officialRef)
        .filter((key): key is string => Boolean(key));
    return [...new Set(keys)].slice(0, max);
}

function styleLines(project: StudioProject): string[] {
    const style = project.visualStyle;
    return [
        clean(style.mainStyle) ? `画风：${style.mainStyle}` : "",
        clean(style.renderMode) ? `渲染：${style.renderMode}` : "",
        clean(style.palette) ? `色彩：${style.palette}` : "",
        clean(style.photography) ? `摄影：${style.photography}` : "",
        clean(style.lighting) ? `光照：${style.lighting}` : "",
        clean(style.material) ? `材质：${style.material}` : "",
        clean(style.consistency) ? `一致性：${style.consistency}` : "",
    ].filter(Boolean);
}

function assetLine(assets: StudioAsset[]) {
    return assets
        .map((asset) => {
            const detail = [asset.description, asset.face, asset.hair, asset.body, asset.costume, asset.layout, asset.environment, asset.lighting, asset.material].map(clean).filter(Boolean).join("，");
            return detail ? `${STUDIO_ASSET_KIND_LABEL[asset.kind]} ${asset.name}（${detail}）` : `${STUDIO_ASSET_KIND_LABEL[asset.kind]} ${asset.name}`;
        })
        .join("；");
}

/** 资产出图比例：资产自己的选择优先，其次项目图片比例。 */
export function assetRatioOf(project: StudioProject, asset: StudioAsset): string {
    return clean(asset.imageRatio) || clean(project.settings.imageRatio) || "自动";
}

/** 角色版构图：左侧（或上方）一张大幅面部特写，右侧（或下方）正面 / 侧面 / 背面三格全身。按画幅决定排法。 */
function sheetLayoutLine(ratio: string): string {
    const matched = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
    const shape = matched ? Number(matched[1]) / Number(matched[2]) : 0;
    if (!shape) return "画面：横版左右分区——左侧约三分之一宽是一整幅面部特写，右侧三等分并排正面、侧面、背面三格全身，等高对齐，分区之间留窄灰缝，整幅不裁切";
    if (shape >= 1.3) return `画面：${ratio} 横版左右分区——左侧约三分之一宽是一整幅面部特写（高度撑满），右侧三等分并排正面、侧面、背面三格全身（等高对齐），分区之间留窄灰缝，整幅不裁切`;
    if (shape <= 0.8) return `画面：${ratio} 竖版上下分区——上方约四成高是一整幅面部特写（横向撑满），下方三等分并排正面、侧面、背面三格全身（等高对齐），分区之间留窄灰缝，整幅不裁切`;
    return `画面：${ratio} 上下分区——上方约四成高是一整幅面部特写（横向撑满），下方三等分并排正面、侧面、背面三格全身（等高对齐），分区之间留窄灰缝，整幅不裁切`;
}

/** 三种人物生成形式对应三套构图模板；用户选哪种就出哪种，不默认批量出图。 */
function characterFormLine(form: StudioCharacterForm, ratio: string): string[] {
    const ratioLine = ratio === "自动" ? "画面比例：跟随模型自动比例，主体完整不裁切" : `画面比例：严格 ${ratio}，按该画幅排版，不裁切不改比例`;
    if (form === "sheet" || form === "split") {
        const headless = form === "split";
        const front = headless
            ? "正面全身：只画颈部以下的身体与服装，不生成头部、五官与头发，颈部以上留空"
            : "正面全身：正面平视站姿，头部与全身完整，用于定体型比例";
        const side = headless
            ? "侧面全身：只画颈部以下的身体与服装，不生成头部、五官与头发，颈部以上留空"
            : "侧面全身：正侧面平视站姿，头部与全身完整，用于定轮廓";
        return [
            `画面：${headless ? "脸身分离角色版" : "基础角色版"}，同一人物的角色设定图，纯中性灰背景，无场景无道具，柔和均匀布光`,
            ratioLine,
            sheetLayoutLine(ratio),
            `面部特写：正脸肩部以上特写，五官清晰（${headless ? "正面与侧面两格没有头，五官只出现在这一格里" : "用于定脸型与五官"}）`,
            front,
            side,
            "背面全身：背面平视站姿，头部与全身完整（含后脑与发型背面），用于定背面结构",
            headless
                ? "硬性要求：正面格与侧面格绝对不能出现头部、脸、五官、头发或脖子以上的内容，只能是颈部以下的身体与服装；第 2 点里提到的头部细节要体现在面部特写与背面两格"
                : "要求：四格必须是同一个人、同一套服装、同一光照与同一身高比例",
            "每格下方居中一行中文小字标注：「面部特写（定五官）」「正面全身（定体型比例）」「侧面全身（定轮廓）」「背面全身（定背面结构）」",
        ].filter(Boolean);
    }
    return [ratioLine, "画面：人物立绘，单人全身正面站姿，纯色简洁背景，正面平视机位，主体完整不裁切"];
}

/** 资产参考图：人物按本体/造型/状态分层，场景概念、服装/道具设定各一套构图模板。 */
export function buildAssetPrompt(project: StudioProject, asset: StudioAsset): string {
    const style = styleLines(project);
    const ratio = assetRatioOf(project, asset);
    const base = [`主体：${STUDIO_ASSET_KIND_LABEL[asset.kind]}「${asset.name}」`];
    const form = asset.generationForm ?? "portrait";
    const labelled = asset.kind === "character" && form !== "portrait";
    if (asset.kind === "character") {
        const layer = asset.layer ?? "identity";
        const owner = asset.ownerAssetId ? project.assets.find((item) => item.id === asset.ownerAssetId) : undefined;
        const identity = layer === "identity" ? asset : owner;
        const identityLine = identity
            ? [identity.age ? `年龄：${identity.age}` : "", identity.face ? `面部特征：${identity.face}` : "", identity.hair ? `发型：${identity.hair}` : "", identity.body ? `身材：${identity.body}` : ""].filter(Boolean).join("；")
            : "";
        if (layer === "identity") {
            base.push(
                ...characterFormLine(form, ratio),
                [asset.role ? `身份：${asset.role}` : "", identityLine, asset.costume ? `默认服装：${asset.costume}` : "", asset.description ? `设定：${asset.description}` : ""].filter(Boolean).join("；"),
                "要求：这是全剧唯一的人物本体基准，脸型、五官、发型、体型固定不变；不要出现剧情道具、伤口或特效",
            );
        } else if (layer === "look") {
            base.push(
                ...characterFormLine(form, ratio),
                identity ? `人物本体：${identity.name}（必须与本体参考图是同一个人）` : "",
                identityLine,
                [asset.stageLabel ? `剧情阶段：${asset.stageLabel}` : "", asset.episodeNos?.length ? `适用集数：第 ${asset.episodeNos.join("、")} 集` : "", asset.costume ? `本阶段服装：${asset.costume}` : "", asset.description ? `造型说明：${asset.description}` : ""].filter(Boolean).join("；"),
                "要求：只更换服装与配饰，脸型、五官、发型、体型必须与人物本体完全一致",
            );
        } else {
            base.push(
                ...characterFormLine(form, ratio),
                identity ? `人物本体：${identity.name}（必须与本体参考图是同一个人）` : "",
                identityLine,
                [asset.stageLabel ? `状态阶段：${asset.stageLabel}` : "", asset.costume ? `服装：${asset.costume}` : "", asset.description ? `状态外观：${asset.description}` : ""].filter(Boolean).join("；"),
                "要求：只叠加受伤、战斗、变身等临时状态，脸型、五官、发型、体型必须与人物本体完全一致",
            );
        }
        if (form === "split") base.push("要求：正面与侧面两格严禁出现头、脸、头发、脖子；面部五官只出现在面部特写里，背面只出现后脑与发型背面");
    } else if (asset.kind === "scene") {
        base.push(
            ratio === "自动" ? "画面比例：跟随模型自动比例" : `画面比例：严格 ${ratio}，按该画幅取景`,
            "画面：场景概念图，广角平视机位，空间透视准确，地平线稳定",
            [asset.layout ? `空间布局：${asset.layout}` : "", asset.environment ? `环境：${asset.environment}` : "", asset.timeOfDay ? `时间：${asset.timeOfDay}` : "", asset.weather ? `天气：${asset.weather}` : "", asset.lighting ? `光线：${asset.lighting}` : "", asset.material ? `材质：${asset.material}` : "", asset.description ? `设定：${asset.description}` : ""].filter(Boolean).join("；"),
            "要求：不出现人物或动物，不拼接多视角",
        );
    } else if (asset.kind === "costume") {
        base.push(ratio === "自动" ? "画面比例：跟随模型自动比例" : `画面比例：严格 ${ratio}，按该画幅排版`, "画面：服装设定图，平铺或人台展示，正面完整不裁切", clean(asset.description) ? `设定：${asset.description}` : "", "要求：版型、面料、颜色、纹样与配件清楚，不出现真人脸部");
    } else {
        base.push(ratio === "自动" ? "画面比例：跟随模型自动比例" : `画面比例：严格 ${ratio}，按该画幅排版`, "画面：道具设定图，主体居中，正面加局部特写", clean(asset.description) ? `设定：${asset.description}` : "", "要求：材质、尺寸比例、结构接缝清楚，不出现人物");
    }
    const negative = clean(project.visualStyle.negative) || (labelled ? "低清晰度、畸形、多余水印" : "低清晰度、畸形、文字水印");
    return [
        ...base,
        ...style,
        `负面提示词：${negative}`,
        ...(labelled ? ["例外：四格下方的中文标注小字属于设定图必要内容，不算水印，必须保留；除此之外不要任何多余文字"] : []),
    ].filter(Boolean).join("；");
}

/**
 * 镜头首帧提示词：剧情画面为主体，完整带入视觉规范、场景资产、人物资产、景别机位运镜构图光位。
 * 用户改写 shot.imagePrompt 时优先用改写版。
 */
export function buildShotImagePrompt(project: StudioProject, episode: StudioEpisode, shot: StudioShot): string {
    const override = shot.imagePrompt?.trim();
    if (override) return override;
    const assets = assetsOfShot(project, shot);
    const sceneAsset = sceneAssetOf(project, episode, shot);
    const characters = assets.filter((asset) => asset.kind === "character").map((asset) => asset.name);
    const prompt = [
        ...styleLines(project),
        clean(shot.sceneName) ? `场景：${shot.sceneName}${clean(shot.environment) ? ` · ${shot.environment}` : ""}` : "",
        sceneAsset ? `场景设定：${sceneAsset.name}（${[sceneAsset.layout, sceneAsset.environment, sceneAsset.timeOfDay, sceneAsset.weather, sceneAsset.lighting, sceneAsset.material].map(clean).filter(Boolean).join("，")}）` : "",
        characters.length ? `出场人物：${characters.join("、")}` : "",
        `景别：${shot.size}；机位：${shot.camera}${clean(shot.lens) && shot.lens !== "自动" ? `；焦距：${shot.lens}` : ""}；运镜：${shot.movement}`,
        `构图：${shot.composition}；光照：${shot.lighting}`,
        clean(shot.action) ? `人物动作：${shot.action}` : "",
        clean(shot.expression) ? `面部表情：${shot.expression}` : "",
        clean(shot.position) ? `人物位置：${shot.position}` : "",
        clean(shot.orientation) ? `人物朝向：${shot.orientation}` : "",
        clean(shot.effects) ? `特效：${shot.effects}` : "",
        clean(shot.description) ? `画面：${shot.description}` : "",
        assetLine(assets) ? `参考资产：${assetLine(assets)}` : "",
        clean(shot.imageRatio ?? project.settings.imageRatio) && (shot.imageRatio ?? project.settings.imageRatio) !== "自动" ? `画幅：${shot.imageRatio ?? project.settings.imageRatio}` : "",
    ]
        .filter(Boolean)
        .join("；");
    return `${prompt}。负面提示词：${project.visualStyle.negative || "不要出现剧情以外的人物，不要文字水印"}`;
}

/** 镜头视频提示词：描述怎么动，不重复描述静帧。 */
export function buildShotVideoPrompt(project: StudioProject, episode: StudioEpisode, shot: StudioShot): string {
    const override = shot.videoPrompt?.trim();
    if (override) return override;
    const characters = assetsOfShot(project, shot)
        .filter((asset) => asset.kind === "character")
        .map((asset) => asset.name);
    const motion = shot.movement === "固定" ? "镜头固定不动，只有主体与环境在动" : `镜头${shot.movement}`;
    const action = clean(shot.action) || clean(shot.description);
    return [
        `以首帧画面为起点，保持构图、人物位置、服装与光线方向不变`,
        characters.length ? `主体：${characters.join("、")}` : "",
        action ? `动作过程：${action}，动作自然连贯，有明确收尾` : "动作过程：人物保持自然微动作，不要静止成照片",
        clean(shot.expression) ? `表情变化：${shot.expression}` : "",
        motion,
        clean(shot.ambience) ? `环境运动：${shot.ambience}` : "",
        `连续性与一致性：${project.visualStyle.consistency || "人物外观、服装、场景与首帧保持一致"}；光线方向与色温不得跳变`,
        `时长：约 ${shot.seconds} 秒；画幅：${shot.videoRatio ?? project.settings.videoRatio}`,
        `负面提示词：不要换人、换脸、换服装，不要切换场景，不要突然加速`,
    ]
        .filter(Boolean)
        .join("；");
}

/** 对白/旁白的默认音色：优先人物绑定音色，其次项目旁白音色。 */
export function resolveVoice(project: StudioProject, shot: StudioShot, speakerName?: string) {
    const name = clean(speakerName ?? shot.speaker);
    if (name) {
        const character = project.assets.find((asset) => asset.kind === "character" && asset.name === name);
        if (character?.voiceId) return character.voiceId;
    }
    if (shot.audioModel) {
        const first = assetsOfShot(project, shot).find((asset) => asset.kind === "character" && asset.voiceId);
        if (first?.voiceId) return first.voiceId;
    }
    return project.settings.narratorVoice || "";
}
