import type { StudioEpisode, StudioProject } from "@/types/studio";

/** 旧 V2 迁移分集必须与原创新分析隔离；ID 前缀兜底兼容已经落盘、尚未补 legacyOrigin 的旧项目。 */
export function isLegacyStudioEpisode(episode: StudioEpisode | undefined | null) {
    return Boolean(episode && (episode.legacyOrigin === "v2" || episode.id.startsWith("legacy-ep-")));
}

export function formalStudioEpisodes(project: StudioProject) {
    return project.episodes.filter((episode) => !isLegacyStudioEpisode(episode));
}

export function legacyStudioEpisodes(project: StudioProject) {
    return project.episodes.filter((episode) => isLegacyStudioEpisode(episode));
}

export function legacyContentSummary(project: StudioProject) {
    const episodes = legacyStudioEpisodes(project);
    return {
        episodes,
        episodeCount: episodes.length,
        shotCount: episodes.reduce((sum, episode) => sum + episode.shots.length, 0),
        imageCount: episodes.reduce((sum, episode) => sum + episode.shots.filter((shot) => Boolean(shot.imageRef)).length, 0),
        videoCount: episodes.reduce((sum, episode) => sum + episode.shots.filter((shot) => Boolean(shot.videoRef)).length, 0),
        acknowledgedAt: project.legacyContentReview?.acknowledgedAt,
    };
}
