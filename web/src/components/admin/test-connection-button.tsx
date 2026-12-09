import { useState } from "react";
import { Button, Typography } from "antd";

import { adminApi } from "@/services/api/lihuo-server";

export interface TestConnectionResult {
    ok: boolean;
    status: number;
    latencyMs: number;
    billable: boolean;
    modelId: string | null;
    error: string | null;
}

export interface TestConnectionButtonProps {
    channelId: string;
    modelId?: string;
    /** 测试完成后回调，页面可用它刷新列表 / 健康状态 */
    onTested?: (result: TestConnectionResult) => void;
    disabled?: boolean;
    size?: "small" | "middle";
}

/** 调用渠道连通性测试接口并就地展示结果（含真实调用计费提示）。 */
export function TestConnectionButton({ channelId, modelId, onTested, disabled, size = "small" }: TestConnectionButtonProps) {
    const [testing, setTesting] = useState(false);
    const [result, setResult] = useState<TestConnectionResult | null>(null);

    const test = async () => {
        setTesting(true);
        setResult(null);
        try {
            const next: TestConnectionResult = await adminApi.testChannel(channelId, modelId);
            setResult(next);
            onTested?.(next);
        } finally {
            setTesting(false);
        }
    };

    return (
        <span>
            <Button size={size} disabled={disabled} loading={testing} onClick={() => void test()}>
                测试
            </Button>
            {result ? (
                <Typography.Text
                    type={result.ok ? "success" : "danger"}
                    style={{ display: "block", fontSize: 11 }}
                >
                    {result.ok
                        ? `连通正常 · ${result.latencyMs}ms${result.billable ? "（真实调用）" : "（未计费）"}`
                        : `测试失败：${result.error ?? `HTTP ${result.status}`}`}
                </Typography.Text>
            ) : null}
        </span>
    );
}
