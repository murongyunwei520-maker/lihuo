import { SkillPanel } from "./components/skill-panel";

export default function AgentsPage() {
    return (
        <main className="studio-config-page h-full overflow-y-auto">
            <div className="mx-auto flex max-w-6xl flex-col gap-4 px-6 py-8">
                <header>
                    <h1 className="text-xl font-medium">技能库</h1>
                </header>
                <SkillPanel />
            </div>
        </main>
    );
}
