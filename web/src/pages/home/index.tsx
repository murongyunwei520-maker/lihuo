import { useLayoutEffect, useRef } from "react";
import { Bot, Clapperboard, ImagePlus, Maximize2, Video } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { StudioCharacter } from "@/components/studio/studio-backdrop";
import { StudioFeatureCard } from "@/components/studio/studio-controls";
import { APP_BRAND, storageKey } from "@/constant/app";
import { useAgentStore } from "@/stores/use-agent-store";

import { HomeDiscoverySection } from "./discovery-section";
import { RecentProjects } from "./project-sections";
import "./home.css";

const FEATURES = [
    { key: "canvas", description: "无限节点编排创作链路", icon: Maximize2, path: "/canvas" },
    { key: "agent", description: "对话驱动画布与生成任务", icon: Bot },
    { key: "image", description: "文生图、参考图与批量对比", icon: ImagePlus, path: "/image" },
    { key: "video", description: "首尾帧与全能参考出片", icon: Video, path: "/video" },
    { key: "drama", description: "小说改编、分镜与分集生成", icon: Clapperboard, path: "/drama" },
];

const scrollKey = storageKey("home-scroll");

export default function IndexPage() {
    const navigate = useNavigate();
    const { t } = useTranslation();
    const toggleAgent = useAgentStore((state) => state.togglePanel);
    const scrollRef = useRef<HTMLElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const restoring = useRef(false);

    useLayoutEffect(() => {
        const scroll = scrollRef.current;
        const content = contentRef.current;
        if (!scroll || !content) return;
        const offset = Number(sessionStorage.getItem(scrollKey));
        if (!offset) return;
        restoring.current = true;
        const finish = () => {
            restoring.current = false;
            observer.disconnect();
        };
        const restore = () => {
            scroll.scrollTop = offset;
            if (scroll.scrollTop >= offset - 1) finish();
        };
        const observer = new ResizeObserver(restore);
        observer.observe(content);
        observer.observe(scroll);
        restore();
        scroll.addEventListener("wheel", finish, { once: true, passive: true });
        scroll.addEventListener("pointerdown", finish, { once: true });
        scroll.addEventListener("keydown", finish, { once: true });
        return () => {
            finish();
            scroll.removeEventListener("wheel", finish);
            scroll.removeEventListener("pointerdown", finish);
            scroll.removeEventListener("keydown", finish);
        };
    }, []);

    return (
        <main className="home-page" ref={scrollRef} onScroll={(event) => {
            if (!restoring.current) sessionStorage.setItem(scrollKey, String(event.currentTarget.scrollTop));
        }}>
            <div ref={contentRef}>
                <div className="home-intro">
                    <div className="home-intro__art" aria-hidden="true">
                        <StudioCharacter />
                    </div>
                    <section className="home-hero" aria-label={`${APP_BRAND.name}创作首页`}>
                        <img className="home-hero__brand" src={APP_BRAND.signatureUrl} alt={APP_BRAND.name} />
                        <h1>点燃你的创造力</h1>
                        <p>一站式 AI 创作平台 · 开启无限可能</p>
                    </section>
                    <section className="home-feature-grid" aria-label="五大创作功能">
                        {FEATURES.map(({ key, description, icon: Icon, path }, index) => (
                            <StudioFeatureCard key={key} icon={<Icon />} title={t(`navigation.${key}`, { lng: "zh-CN" })} description={description} index={index} onClick={path ? () => navigate(path) : toggleAgent} />
                        ))}
                    </section>
                </div>
                <div className="home-feed">
                    <RecentProjects />
                    <HomeDiscoverySection />
                </div>
            </div>
        </main>
    );
}
