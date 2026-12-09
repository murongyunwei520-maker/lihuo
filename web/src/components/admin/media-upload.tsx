import { useEffect, useRef, useState } from "react";
import { Button, Image, Typography } from "antd";
import { Trash2, Upload } from "lucide-react";

import { commitMediaUpload, getMediaUrl, signMediaUpload } from "@/services/api/lihuo-server";

export interface MediaUploadProps {
    /** 媒体 key；与项目其它媒体字段一致，存 key 不存 base64 */
    value?: string | null;
    onChange?: (key: string | null) => void;
    accept?: string;
    disabled?: boolean;
    /** 上传成功后的额外回调 */
    onUploaded?: (key: string) => void;
}

/** sign → 浏览器直传 → commit，复用项目已有的媒体接口，不新增依赖。 */
async function upload(file: File): Promise<string> {
    const mime = file.type || "application/octet-stream";
    const signed = await signMediaUpload({ mime, bytes: file.size });
    const res = await fetch(signed.uploadUrl, {
        method: signed.method || "PUT",
        headers: { "content-type": mime, ...(signed.headers ?? {}) },
        body: file,
    });
    if (!res.ok) throw new Error(`媒体上传失败（${res.status}）`);
    return (await commitMediaUpload({ key: signed.key, bytes: file.size, mime })).key;
}

function usePreview(value?: string | null): string | null {
    const [url, setUrl] = useState<string | null>(null);
    useEffect(() => {
        let alive = true;
        let objectUrl: string | null = null;
        setUrl(null);
        if (!value) return () => undefined;
        void (async () => {
            try {
                const signed = await getMediaUrl(value);
                const res = await fetch(signed.url);
                if (!res.ok) return;
                const blob = await res.blob();
                objectUrl = URL.createObjectURL(blob);
                if (alive) setUrl(objectUrl);
            } catch {
                if (alive) setUrl(null);
            }
        })();
        return () => {
            alive = false;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [value]);
    return url;
}

function useUpload(props: MediaUploadProps) {
    const inputRef = useRef<HTMLInputElement>(null);
    const [uploading, setUploading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [fileName, setFileName] = useState<string | null>(null);

    const pick = () => {
        if (!props.disabled && !uploading) inputRef.current?.click();
    };

    const onFile = async (file: File | undefined) => {
        if (!file) return;
        setUploading(true);
        setError(null);
        try {
            const key = await upload(file);
            setFileName(file.name);
            props.onChange?.(key);
            props.onUploaded?.(key);
        } catch (e) {
            setError(e instanceof Error ? e.message : "上传失败");
        } finally {
            setUploading(false);
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    return {
        inputRef,
        uploading,
        error,
        fileName,
        pick,
        remove: () => {
            setFileName(null);
            setError(null);
            props.onChange?.(null);
        },
        input: (
            <input
                ref={inputRef}
                type="file"
                accept={props.accept}
                hidden
                onChange={(event) => void onFile(event.target.files?.[0])}
            />
        ),
    };
}

/** 图片上传：value 为媒体 key，展示上传中 / 失败 / 缩略图预览。 */
export function ImageUpload(props: MediaUploadProps) {
    const preview = usePreview(props.value);
    const state = useUpload(props);
    return (
        <div>
            {state.input}
            <div className="flex flex-wrap items-center gap-2">
                <Button icon={<Upload size={14} />} loading={state.uploading} disabled={props.disabled} onClick={state.pick}>
                    {state.uploading ? "上传中…" : "上传图片"}
                </Button>
                {props.value && preview ? <Image src={preview} width={72} height={72} style={{ objectFit: "cover" }} /> : null}
                {props.value ? (
                    <Button type="text" size="small" icon={<Trash2 size={14} />} disabled={props.disabled} onClick={state.remove}>
                        移除
                    </Button>
                ) : null}
            </div>
            {state.error ? <Typography.Text type="danger">{state.error}</Typography.Text> : null}
        </div>
    );
}

/** 通用文件上传：value 为媒体 key，展示上传中 / 失败 / 已上传文件名。 */
export function FileUpload(props: MediaUploadProps) {
    const state = useUpload(props);
    return (
        <div>
            {state.input}
            <div className="flex flex-wrap items-center gap-2">
                <Button icon={<Upload size={14} />} loading={state.uploading} disabled={props.disabled} onClick={state.pick}>
                    {state.uploading ? "上传中…" : "上传文件"}
                </Button>
                {props.value ? <Typography.Text type="secondary">{state.fileName ?? props.value}</Typography.Text> : null}
                {props.value ? (
                    <Button type="text" size="small" icon={<Trash2 size={14} />} disabled={props.disabled} onClick={state.remove}>
                        移除
                    </Button>
                ) : null}
            </div>
            {state.error ? <Typography.Text type="danger">{state.error}</Typography.Text> : null}
        </div>
    );
}
