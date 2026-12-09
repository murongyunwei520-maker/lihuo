import { Input, Modal, Select } from "antd";
import { useEffect, useState } from "react";
import { useConfigStore, type ModelCapability } from "@/stores/use-config-store";
import { encodeCloudModel } from "@/lib/cloud-channel";
import { createModelDeclaration, modelDeclaration } from "@/services/api/model-plugin";

export function ModelScriptEditor({ open, capability, modelName, value, onSave, onClose }: { open: boolean; capability: ModelCapability; modelName: string; value: string; onSave: (script: string) => void; onClose: () => void }) {
    const [draft, setDraft] = useState(value);
    const [error, setError] = useState("");
    const channels = useConfigStore(state => state.cloudChannels);
    const options = channels.flatMap(channel => channel.models
        .filter(model => model.capability === capability)
        .map(model => ({ value: encodeCloudModel(channel.id, model.name), label: channel.name + " · " + (model.label || model.name) })));
    useEffect(() => { if (open) { setDraft(value); setError(""); } }, [open, value]);
    function save() {
        try {
            if (draft.trim()) {
                const target = modelDeclaration(draft.trim(), capability);
                if (!options.some(option => option.value === target)) throw new Error("请登录并选择当前云端目录中可用的同类型模型");
            }
            onSave(draft.trim());
            onClose();
        } catch (cause) { setError(cause instanceof Error ? cause.message : "无效模型声明"); }
    }
    return <Modal open={open} title={`模型动作 · ${modelName}`} onCancel={onClose} onOk={save} okText="保存" cancelText="取消">
        <p>选择平台或 BYOK 的已授权云模型。运行时采用服务端现行计费。保存前，原脚本仍保留。</p>
        <Input.TextArea aria-label="模型 JSON 声明" rows={10} value={draft} onChange={e => setDraft(e.target.value)} />
        <Select className="w-full" aria-label="选择迁移目标" placeholder="选择同类型的云端模型" value={undefined}
            options={options} notFoundContent="当前没有可选模型，请登录并刷新云端目录"
            onChange={(target: string) => { setDraft(createModelDeclaration(capability, target)); setError(""); }} />
        {error && <p role="alert">{error}</p>}
    </Modal>;
}
