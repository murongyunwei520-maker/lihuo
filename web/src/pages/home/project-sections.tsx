import { ChevronRight, Clapperboard, Clock3, Maximize2, Plus, Sparkles } from "lucide-react";
import { Link } from "react-router-dom";

import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useStudioStore } from "@/stores/use-studio-store";

export function RecentProjects() {
    const canvas = useCanvasStore((state) => state.projects);
    const canvasReady = useCanvasStore((state) => state.hydrated && state.cloudReady);
    const drama = useStudioStore((state) => state.projects);
    const dramaReady = useStudioStore((state) => state.hydrated);
    const items = [
        ...canvas.map((project) => ({
            ...project,
            path: `/canvas/${project.id}`,
            details: `画布 · ${project.nodeCount ?? project.nodes.length} 个节点`,
            icon: Maximize2,
        })),
        ...drama.filter((project) => !project.archived).map((project) => ({
            ...project,
            path: `/drama?project=${encodeURIComponent(project.id)}`,
            details: `短剧 · ${project.episodes.length} 集`,
            icon: Clapperboard,
        })),
    ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4);

    return (
        <section className="home-section" aria-labelledby="home-recent">
            <div className="home-section__heading">
                <h2 id="home-recent"><Clock3 />最近创作</h2>
                <div className="home-section__links">
                    <Link to="/drama">短剧项目</Link>
                    <Link to="/canvas">画布项目<ChevronRight /></Link>
                </div>
            </div>
            <div className="home-recent-grid">
                <Link className="home-tile home-tile--new" to="/canvas?mode=new"><Plus />新建项目</Link>
                {items.map(({ path, title, details, updatedAt, icon: Icon }) => (
                    <Link key={path} className="home-tile home-project" to={path} title={title}>
                        <Icon />
                        <strong>{title}</strong>
                        <small>{details} · {new Date(updatedAt).toLocaleDateString("zh-CN")}</small>
                    </Link>
                ))}
                {!items.length && <div className="home-tile home-recent-empty" role="status">
                    <Sparkles aria-hidden="true" />
                    {canvasReady && dramaReady ? "暂无最近项目" : "正在加载最近项目…"}
                </div>}
            </div>
        </section>
    );
}

