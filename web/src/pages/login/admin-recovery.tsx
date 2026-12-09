import { useState } from "react";
import { Link } from "react-router-dom";
import { Alert, Button, Form, Input } from "antd";
import { AuthShell } from "@/components/auth/auth-shell";
import { approveAdminRecovery, claimAdminRecovery, requestAdminRecovery, reviewAdminRecovery } from "@/services/api/lihuo-server";
import { useAuthStore } from "@/stores/use-auth-store";

type Fields = { username: string; password: string; requestId: string; claimSecret: string; credentialId: string };

export default function AdminRecoveryPage({ owner = false }: { owner?: boolean }) {
    const [form] = Form.useForm<Fields>();
    const [claim, setClaim] = useState(false);
    const [pending, setPending] = useState(false);
    const [approved, setApproved] = useState(false);
    const [error, setError] = useState("");
    const [review, setReview] = useState<(Awaited<ReturnType<typeof reviewAdminRecovery>> & { credentialId: string }) | null>(null);
    const [ticket, setTicket] = useState("");
    const [registered, setRegistered] = useState(false);
    const signIn = useAuthStore(state => state.signIn);

    async function submit(values: Fields) {
        setPending(true);
        setError("");
        try {
            if (owner) {
                if (review) {
                    await approveAdminRecovery(review.requestId, review.credentialId, review.options);
                    setApproved(true);
                    setReview(null);
                } else {
                    setReview({ ...await reviewAdminRecovery(values.requestId, values.credentialId), credentialId: values.credentialId });
                }
            } else if (claim) {
                // 已领取的一次性票留在本页内存中，用户取消安全密钥操作后可以重新发起登记。
                const initial = ticket || (await claimAdminRecovery(values.username, values.password, values.requestId, values.claimSecret)).initializationToken;
                setTicket(initial);
                await signIn(values.username, values.password, initial);
                setRegistered(true);
                setTicket("");
                form.resetFields();
            } else {
                const recovery = await requestAdminRecovery(values.username, values.password);
                form.setFieldsValue({ requestId: recovery.requestId, claimSecret: recovery.claimSecret });
                setClaim(true);
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : "操作未完成，请重试。");
            if (owner) setReview(null);
        } finally {
            setPending(false);
        }
    }

    return <AuthShell title={owner ? "Owner 恢复审批" : "恢复管理员安全密钥"}>
        {error && <Alert type="error" message={error} showIcon />}
        {approved || registered ? <Alert type="success" message={approved ? "恢复申请已批准" : "安全密钥已重新登记"} /> :
            <Form form={form} layout="vertical" onFinish={submit} disabled={pending}>
                {!owner && <>
                    <Form.Item name="username" label="管理员账号" rules={[{ required: true }]}><Input autoComplete="username" /></Form.Item>
                    <Form.Item name="password" label="密码" rules={[{ required: true }]}><Input.Password autoComplete="current-password" /></Form.Item>
                </>}
                {(owner || claim) && <Form.Item name="requestId" label="恢复申请编号" rules={[{ required: true }]}><Input readOnly={!!review} autoComplete="off" /></Form.Item>}
                {claim && <Form.Item name="claimSecret" label="申请人领取凭据" extra="请自行保管领取凭据。向 Owner 提供恢复申请编号即可。" rules={[{ required: true }]}><Input.Password autoComplete="off" /></Form.Item>}
                {owner && <Form.Item name="credentialId" label="Owner 安全密钥凭据 ID" rules={[{ required: true }]}><Input readOnly={!!review} autoComplete="off" /></Form.Item>}
                {review && <Alert type="warning" showIcon message={`确认恢复管理员账户 ${review.target}`} description="批准后将撤销此账户的旧授权。" />}
                <Button htmlType="submit" type="primary" loading={pending}>{owner ? (review ? "验证安全密钥并批准" : "核对申请") : (claim ? "领取批准并重新登记" : "申请恢复")}</Button>
                {!owner && !claim && <Button type="link" onClick={() => setClaim(true)}>已有申请，领取批准</Button>}
            </Form>}
        <Link to="/login">返回登录</Link>
        {!owner && <Link to="/owner-recovery">进入 Owner 审批</Link>}
    </AuthShell>;
}

