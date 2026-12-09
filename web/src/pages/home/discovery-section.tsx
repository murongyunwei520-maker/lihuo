import { ChevronRight, Play, PlaySquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { storageKey } from "@/constant/app";
import { discoveryApi, type DiscoveryCase } from "@/services/api/lihuo-server";

const categoryKey = storageKey("home-discovery-category");

function HomeCaseCard({ item }: { item: DiscoveryCase }) {
    const card = useRef<HTMLAnchorElement>(null);
    const player = useRef<HTMLVideoElement>(null);
    const [visible, setVisible] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [videoUnavailable, setVideoUnavailable] = useState(false);
    const videoKey = item.videoMediaKey;
    const cover = item.coverMediaKey ? discoveryApi.mediaUrl(item.id, "cover") : "";
    const video = videoKey && visible && (hovered || !cover) ? discoveryApi.mediaUrl(item.id, "video") : "";

    useEffect(() => {
        if (!card.current) return;
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
        observer.observe(card.current);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const element = player.current;
        if (visible && hovered) void element?.play().catch(() => undefined);
        else element?.pause();
    }, [visible, hovered, video]);

    return (
        <Link ref={card} to={`/discovery/${item.id}`} className="home-tile home-case"
            onPointerEnter={(event) => { if (event.pointerType !== "touch") setHovered(true); }}
            onPointerLeave={() => setHovered(false)}>
            <div className="home-case__media">
                {cover && <img src={cover} alt="" loading="lazy" />}
                {video && !videoUnavailable && <video ref={player} src={video} poster={cover || undefined} preload={cover ? "none" : "metadata"} muted loop playsInline onError={() => setVideoUnavailable(true)} />}
                {videoKey && <span className="home-case__badge"><Play />{videoUnavailable ? "预览不可用" : "视频"}</span>}
            </div>
            <div className="home-case__info">
                <strong>{item.title}</strong>
                <small>{[item.category, item.model].filter(Boolean).join(" · ")}</small>
            </div>
        </Link>
    );
}

export function HomeDiscoverySection() {
    const [category, setCategory] = useState(() => sessionStorage.getItem(categoryKey) || "");
    const [all, setAll] = useState<DiscoveryCase[]>([]);
    const [filtered, setFiltered] = useState<DiscoveryCase[]>([]);
    const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
    const [allStatus, setAllStatus] = useState<"loading" | "ready" | "error">("loading");
    const [retry, setRetry] = useState(0);

    useEffect(() => {
        const refresh = () => setRetry((value) => value + 1);
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
    }, []);

    useEffect(() => {
        let active = true;
        setAllStatus("loading");
        void discoveryApi.list({ page: 1 }).then(({ items }) => {
            if (!active) return;
            setAll(items);
            setAllStatus("ready");
        }).catch(() => { if (active) setAllStatus("error"); });
        return () => { active = false; };
    }, [retry]);

    useEffect(() => {
        if (!category) return;
        let active = true;
        setStatus("loading");
        void discoveryApi.list({ page: 1, category }).then(({ items }) => {
            if (!active) return;
            setFiltered(items);
            setStatus("ready");
        }).catch(() => { if (active) setStatus("error"); });
        return () => { active = false; };
    }, [category, retry]);

    const categories = [...new Set([category, ...all.map((item) => item.category)].filter(Boolean))];
    const items = category ? filtered : all;
    const currentStatus = category ? status : allStatus;

    return (
        <section className="home-section" aria-labelledby="home-discovery">
            <div className="home-section__heading">
                <div>
                    <h2 id="home-discovery"><PlaySquare />灵感广场</h2>
                    <p>发现创意，获取提示词，快速复刻同款</p>
                </div>
                <div className="home-section__links"><Link to="/discovery">更多灵感<ChevronRight /></Link></div>
            </div>
            {categories.length > 0 && <div className="home-filters" role="group" aria-label="筛选灵感分类">
                {["", ...categories].map((name) => (
                    <button key={name} type="button" aria-pressed={category === name} onClick={() => {
                        if (name === category) return;
                        setStatus("loading");
                        setCategory(name);
                        sessionStorage.setItem(categoryKey, name);
                    }}>{name || "全部"}</button>
                ))}
            </div>}
            {currentStatus === "ready" && items.length > 0 ? (
                <div className="home-discovery__grid">
                    {items.slice(0, 4).map((item) => <HomeCaseCard key={item.id} item={item} />)}
                </div>
            ) : <p className="home-empty" role="status">
                {currentStatus === "loading" ? "正在加载灵感…" : currentStatus === "error" ? <>暂时无法加载灵感 <button className="home-action" type="button" onClick={() => setRetry((value) => value + 1)}>重试</button></> : "暂无已发布案例"}
            </p>}
        </section>
    );
}
