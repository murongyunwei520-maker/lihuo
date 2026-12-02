/**
 * 上游错误信息脱敏：给用户看的消息里不能出现内部地址、密钥、堆栈。
 * 保留可读的 error.message，其余一律替换掉。
 */

const MAX_LEN = 180;

export function sanitizeUpstreamMessage(body: Buffer, fallback = "上游返回错误"): string {
  const text = body.toString("utf8").slice(0, 2000);
  let message = text;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") message = parsed.error;
    else if (parsed.error?.message) message = parsed.error.message;
    else if (parsed.message) message = parsed.message;
  } catch {
    /* 非 JSON：走纯文本脱敏 */
  }

  return (
    message
      .replace(/https?:\/\/[^\s"'）)]+/gi, "[url]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
      .replace(/\bsk-[A-Za-z0-9._-]{6,}/g, "[redacted]")
      .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{12,}/g, "[redacted]")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim()
      .slice(0, MAX_LEN) || fallback
  );
}
