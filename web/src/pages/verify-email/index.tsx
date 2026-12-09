import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Alert, App, Button, Form, Input } from "antd";

import { AuthShell } from "@/components/auth/auth-shell";
import { resendVerification, verifyEmail } from "@/services/api/lihuo-server";
import { useAuthStore } from "@/stores/use-auth-store";

export default function VerifyEmailPage() {
    const [params] = useSearchParams();
    const { message } = App.useApp();
    const user = useAuthStore((state) => state.user);
    const refresh = useAuthStore((state) => state.refresh);
    const [verified, setVerified] = useState(false);
    const [busy, setBusy] = useState(false);
    const [sending, setSending] = useState(false);
    const [error, setError] = useState("");
    const requested = params.get("next");
    const next = requested && /^\/(?![/\\])/.test(requested) ? requested : "/account";

    const submit = async ({ code }: { code: string }) => {
        setBusy(true);
        setError("");
        try {
            await verifyEmail(code.trim());
            await refresh();
            setVerified(true);
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const resend = async () => {
        setSending(true);
        try {
            const result = await resendVerification();
            if (result.sent) message.success("验证邮件已发送");
            else message.warning("邮件暂未发送，请稍后重试");
        } catch (cause) {
            message.error((cause as Error).message);
        } finally {
            setSending(false);
        }
    };

    return (
        <AuthShell title="邮箱验证" description="确认邮箱后可使用邮箱登录和找回密码">
            {verified ? (
                <>
                    <Alert type="success" showIcon message="邮箱已验证" className="mb-4" />
                    <Button block type="primary" href={user ? next : `/login?next=${encodeURIComponent(next)}`}>{user ? "继续" : "去登录"}</Button>
                </>
            ) : (
                <Form layout="vertical" initialValues={{ code: params.get("token") ?? "" }} onFinish={submit}>
                    {error && <Alert type="error" showIcon message={error} className="mb-4" />}
                    <Form.Item name="code" label="邮件验证码" rules={[{ required: true, whitespace: true }]}>
                        <Input autoComplete="one-time-code" maxLength={200} disabled={busy} />
                    </Form.Item>
                    <Button block type="primary" htmlType="submit" loading={busy}>验证邮箱</Button>
                    <div className="mt-2 flex items-center justify-between">
                        {user && !user.emailVerified ? <Button type="link" loading={sending} onClick={() => void resend()}>重新发送</Button> : null}
                        <Link to={user ? next : "/login"}>{user ? "稍后验证" : "返回登录"}</Link>
                    </div>
                </Form>
            )}
        </AuthShell>
    );
}
