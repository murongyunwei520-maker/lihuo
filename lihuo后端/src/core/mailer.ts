import { env } from "../env.ts";

/**
 * 发信：不绑定具体厂商，两种驱动。
 * - console：把邮件打到日志里（本地开发 / 单机自测）
 * - webhook：POST 到任意支持「收件人+主题+正文」的邮件服务（Resend / 自建转发等）
 *
 * 生产必须用 webhook 或自建 SMTP 网关；console 只是让本地能跑通流程。
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface MailResult {
  delivered: boolean;
  via: "console" | "webhook";
  reason?: string;
}

export async function sendMail(message: MailMessage): Promise<MailResult> {
  if (env.mail.driver === "webhook") {
    if (!env.mail.webhookUrl) return { delivered: false, via: "webhook", reason: "MAIL_WEBHOOK_URL 未配置" };
    try {
      const res = await fetch(env.mail.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(env.mail.webhookToken ? { authorization: `Bearer ${env.mail.webhookToken}` } : {}),
        },
        body: JSON.stringify({ from: env.mail.from, to: message.to, subject: message.subject, text: message.text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { delivered: false, via: "webhook", reason: `HTTP ${res.status}` };
      return { delivered: true, via: "webhook" };
    } catch (error) {
      return { delivered: false, via: "webhook", reason: (error as Error).message };
    }
  }

  // 生产环境即使误配 console，也不能把重置链接/验证链接写进日志
  if (env.nodeEnv === "production") {
    return { delivered: false, via: "console", reason: "生产环境禁止 console 邮件驱动" };
  }

  console.info(`[mail:console] to=${message.to} subject=${message.subject}\n${message.text}`);
  return { delivered: true, via: "console" };
}
