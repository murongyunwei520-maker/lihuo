import type { FastifyInstance } from "fastify";

import { env } from "../env.ts";
import { now } from "../db.ts";
import { execute, queryOne, transaction } from "../dal/index.ts";
import { detectType, familyOf } from "../core/file-type.ts";
import { decodeImage } from "../core/image-validate.ts";
import { newId } from "../core/session.ts";
import { localSign, storage } from "../core/storage.ts";
import { ApiError, asInt, asObject, asString, ok, requireUser } from "../http/context.ts";

/**
 * 媒体：后端只签名，字节不经过业务 API（local 驱动例外，它把上传地址指回自己）。
 *
 * 安全模型（P0-1）：
 * - 签发上传凭证时就把「谁、什么 key、什么类型、多大、何时过期」写进 media_uploads；
 * - commit 只接受这里存在的意图，且必须同用户、未过期、未使用；
 * - 真实大小由存储层统计，真实类型由 magic bytes 识别，不信客户端；
 * - key 由服务端生成并校验格式，客户端无法指定路径或覆盖别人的对象。
 */

const ALLOWED: Array<{ re: RegExp; prefix: string }> = [
  { re: /^image\/(png|jpeg|webp|gif|avif)$/, prefix: "image" },
  { re: /^video\/(mp4|webm|quicktime)$/, prefix: "video" },
  { re: /^audio\/(mpeg|wav|ogg|mp4|aac|webm)$/, prefix: "audio" },
  { re: /^application\/pdf$/, prefix: "file" },
  { re: /^text\/plain$/, prefix: "file" },
];

const KEY_PATTERN = /^(image|video|audio|file):[A-Za-z0-9_-]{8,64}$/;

function prefixOf(mime: string): string {
  const hit = ALLOWED.find((item) => item.re.test(mime));
  if (!hit) throw new ApiError(400, "unsupported_mime", `不支持的文件类型：${mime}`);
  return hit.prefix;
}

function assertKey(key: string): void {
  if (!KEY_PATTERN.test(key)) throw new ApiError(400, "invalid_key", "对象 key 不合法");
}

interface UploadIntent {
  key: string;
  user_id: number;
  mime: string;
  declared_bytes: number;
  status: string;
  expires_at: number;
  consumed_at: number | null;
}

interface MediaRow {
  key: string;
  user_id: number;
  bytes: number;
  mime: string;
}

async function usedBytes(userId: number): Promise<number> {
  const confirmed = await queryOne<{ n: number | null }>(`SELECT SUM(bytes) AS n FROM media WHERE user_id = ?`, [userId]);
  const pending = await queryOne<{ n: number | null }>(
    `SELECT SUM(declared_bytes) AS n FROM media_uploads WHERE user_id = ? AND status = 'issued' AND expires_at > ?`,
    [userId, now()],
  );
  return Number(confirmed?.n ?? 0) + Number(pending?.n ?? 0);
}

async function dailyUploadCount(userId: number): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM media_uploads WHERE user_id = ? AND created_at > ?`,
    [userId, now() - 86400],
  );
  return Number(row?.n ?? 0);
}

export default async function mediaRoutes(app: FastifyInstance): Promise<void> {
  /** 取上传地址：同时落一条上传意图，后续 commit 只认这条记录 */
  app.post(
    "/api/media/sign",
    { preHandler: requireUser, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = asObject(req.body);
      const mime = asString(body.mime, "mime", { max: 100 }).toLowerCase();
      const bytes = asInt(body.bytes, "bytes", { min: 1, max: env.limits.maxUploadBytes });
      const prefix = prefixOf(mime);

      const key = `${prefix}:${newId()}`;
      const expiresAt = now() + env.storage.signedTtlSeconds;
      await transaction(async (db) => {
        // PostgreSQL 对同一用户的配额计算串行化；SQLite 事务独占写连接。
        await db.queryOne(`SELECT id FROM users WHERE id = ?`, [req.user!.id], { lock: "update" });
        if ((await dailyUploadCount(req.user!.id)) >= env.limits.mediaDailyUploads) {
          throw new ApiError(429, "upload_quota_exceeded", "今日上传次数已达上限");
        }
        if ((await usedBytes(req.user!.id)) + bytes > env.limits.mediaUserQuotaBytes) {
          throw new ApiError(413, "storage_quota_exceeded", "存储空间不足，请先清理不再使用的文件");
        }
        await db.execute(
          `INSERT INTO media_uploads (key, user_id, mime, declared_bytes, status, expires_at, created_at)
           VALUES (?, ?, ?, ?, 'issued', ?, ?)`,
          [key, req.user!.id, mime, bytes, expiresAt, now()],
        );
      });

      const target = await storage().signPut(key, mime, bytes);
      return ok(reply, { key, uploadUrl: target.url, method: target.method, headers: target.headers ?? {}, expiresAt: target.expiresAt });
    },
  );

  /** 上传完成后确认：核对意图、真实存在、真实大小与真实类型，再写库（幂等） */
  app.post("/api/media/commit", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const key = asString(body.key, "key", { max: 120 });
    assertKey(key);

    const intent = await queryOne<UploadIntent>(`SELECT * FROM media_uploads WHERE key = ?`, [key]);
    if (!intent) throw new ApiError(400, "upload_not_issued", "该对象没有对应的上传凭证");
    if (intent.user_id !== req.user!.id) throw new ApiError(404, "upload_not_found", "上传记录不存在");

    const existing = await queryOne<MediaRow>(`SELECT key, user_id, bytes, mime FROM media WHERE key = ?`, [key]);
    // 幂等：同一意图重复 commit 直接返回首次结果，不重复建资产、不改大小
    if (intent.status === "consumed") {
      if (!existing || existing.user_id !== req.user!.id) throw new ApiError(409, "upload_already_consumed", "该上传已完成");
      return ok(reply, { key: existing.key, bytes: existing.bytes, mime: existing.mime, duplicate: true });
    }
    if (intent.expires_at < now()) throw new ApiError(400, "upload_expired", "上传凭证已过期，请重新发起上传");

    const object = await storage().stat(key);
    if (!object || object.bytes <= 0) throw new ApiError(400, "object_missing", "对象不存在，请先完成上传");
    if (object.bytes > intent.declared_bytes) {
      throw new ApiError(413, "size_mismatch", `实际大小 ${object.bytes} 字节超过声明的 ${intent.declared_bytes} 字节`);
    }
    if (object.bytes > env.limits.maxUploadBytes) throw new ApiError(413, "too_large", "文件超过上限");

    // 真实类型：读头部字节做结构识别，必须与声明的族一致
    const head = await storage().readHead(key, 64 * 1024);
    const detected = detectType(head);
    if (!detected) throw new ApiError(400, "unknown_file_type", "无法识别文件类型");
    if (familyOf(detected.mime) !== familyOf(intent.mime)) {
      throw new ApiError(400, "mime_mismatch", `文件实际类型为 ${detected.mime}，与声明的 ${intent.mime} 不一致`);
    }

    // 图片额外做完整解码：拦损坏文件、尺寸炸弹与「头部合法但像素数据无效」
    let width = detected.width ?? null;
    let height = detected.height ?? null;
    if (familyOf(detected.mime) === "image") {
      if (object.bytes > env.limits.maxImageBytes) {
        throw new ApiError(413, "image_too_large", `图片不能超过 ${Math.floor(env.limits.maxImageBytes / 1024 / 1024)}MB`);
      }
      const full = await storage().read(key);
      if (!full) throw new ApiError(400, "object_missing", "对象读取失败，请重新上传");
      // 以「签发时声明的类型」为准做解码校验：对象存储可能不强制签名里的 Content-Type
      const info = await decodeImage(full.body, intent.mime);
      width = info.width;
      height = info.height;
    }

    const ts = now();
    const inserted = await execute(
      `INSERT INTO media (key, user_id, sha256, bytes, mime, width, height, duration_ms, created_at, confirmed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO NOTHING`,
      [
        key,
        req.user!.id,
        body.sha256 ? asString(body.sha256, "sha256", { max: 64 }) : null,
        object.bytes,
        detected.mime,
        width,
        height,
        body.durationMs === undefined ? null : asInt(body.durationMs, "durationMs", { min: 0 }),
        ts,
        ts,
      ],
    );

    const row = await queryOne<MediaRow>(`SELECT key, user_id, bytes, mime FROM media WHERE key = ?`, [key]);
    if (!row || row.user_id !== req.user!.id) {
      throw new ApiError(409, "media_conflict", "该对象已归属其他用户");
    }

    await execute(`UPDATE media_uploads SET status = 'consumed', consumed_at = ?, media_key = ? WHERE key = ? AND status = 'issued'`, [ts, key, key]);
    return ok(reply, { key: row.key, bytes: row.bytes, mime: row.mime, duplicate: inserted.affectedRows === 0 }, 201);
  });

  /** 取短期可读地址 */
  app.get("/api/media/:key/url", { preHandler: requireUser }, async (req, reply) => {
    const { key } = req.params as { key: string };
    const row = await queryOne<{ key: string; mime: string }>(`SELECT key, mime FROM media WHERE key = ? AND user_id = ?`, [key, req.user!.id]);
    if (!row) throw new ApiError(404, "media_not_found", "文件不存在");

    const target = await storage().signGet(key);
    return ok(reply, { url: target.url, expiresAt: target.expiresAt, mime: row.mime });
  });

  app.delete("/api/media/:key", { preHandler: requireUser }, async (req, reply) => {
    const { key } = req.params as { key: string };
    const row = await queryOne<{ key: string }>(`SELECT key FROM media WHERE key = ? AND user_id = ?`, [key, req.user!.id]);
    if (!row) throw new ApiError(404, "media_not_found", "文件不存在");

    const used = await queryOne(`SELECT id FROM projects WHERE user_id = ? AND cover_media_key = ? AND deleted_at IS NULL`, [req.user!.id, key]);
    if (used) throw new ApiError(409, "media_in_use", "该文件仍在使用中，请先更换封面");

    await storage().remove(key);
    await execute(`DELETE FROM media WHERE key = ? AND user_id = ?`, [key, req.user!.id]);
    return ok(reply, { deleted: key });
  });

  /* --------------- local 驱动的上传/下载通道（S3 模式下不走这里） --------------- */

  app.put("/api/media/raw", { bodyLimit: env.limits.maxUploadBytes }, async (req, reply) => {
    const q = req.query as { key?: string; op?: string; exp?: string; sig?: string; mime?: string; bytes?: string };
    if (!q.key || q.op !== "put") throw new ApiError(400, "invalid_request", "参数不完整");
    assertKey(q.key);

    const signedMime = String(q.mime ?? "").toLowerCase();
    const signedBytes = Number(q.bytes ?? 0);
    if (!signedMime || !Number.isInteger(signedBytes) || signedBytes <= 0) {
      throw new ApiError(400, "invalid_request", "上传参数不完整");
    }
    if (!localSign.verify(env.storage.secret, "put", q.key, Number(q.exp), q.sig ?? "", `${signedMime}:${signedBytes}`)) {
      throw new ApiError(403, "invalid_signature", "上传地址无效或已过期");
    }

    const body = req.body;
    if (!Buffer.isBuffer(body)) throw new ApiError(400, "empty_body", "请求体为空");
    if (body.byteLength > signedBytes) throw new ApiError(413, "too_large", "超过声明的文件大小");
    if (body.byteLength > env.limits.maxUploadBytes) throw new ApiError(413, "too_large", "文件超过上限");

    // 只能按签名里的类型上传，客户端改 Content-Type 无效
    const declared = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (declared !== signedMime) throw new ApiError(415, "mime_mismatch", "Content-Type 与上传凭证不一致");

    const intent = await queryOne<UploadIntent>(`SELECT * FROM media_uploads WHERE key = ?`, [q.key]);
    if (!intent || intent.status !== "issued" || intent.expires_at < now()) {
      throw new ApiError(409, "upload_unavailable", "上传凭证已使用或过期");
    }
    try {
      await storage().put(q.key, body, signedMime);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ApiError(409, "upload_already_written", "上传凭证已使用");
      throw error;
    }
    return { ok: true };
  });

  app.get("/api/media/raw", async (req, reply) => {
    const q = req.query as { key?: string; op?: string; exp?: string; sig?: string };
    if (!q.key || q.op !== "get") throw new ApiError(400, "invalid_request", "参数不完整");
    assertKey(q.key);
    if (!localSign.verify(env.storage.secret, "get", q.key, Number(q.exp), q.sig ?? "")) {
      throw new ApiError(403, "invalid_signature", "地址无效或已过期");
    }

    const object = await storage().read(q.key);
    if (!object) throw new ApiError(404, "object_missing", "文件不存在");

    // 库里登记过的类型才算数；未确认的对象一律按二进制下发，避免存储型 XSS
    const meta = await queryOne<{ mime: string }>(`SELECT mime FROM media WHERE key = ?`, [q.key]);
    const mime = meta && ALLOWED.some((item) => item.re.test(meta.mime)) ? meta.mime : "application/octet-stream";
    reply.header("content-type", mime);
    reply.header("x-content-type-options", "nosniff");
    reply.header("content-security-policy", "default-src 'none'; sandbox");
    reply.header("cache-control", "private, max-age=300");
    return reply.send(object.body);
  });
}
