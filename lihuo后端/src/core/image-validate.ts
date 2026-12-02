import sharp from "sharp";

import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";

/**
 * 图片真实解码校验。
 *
 * 只看 magic bytes 能拦住「HTML 伪装 PNG」，但拦不住「头部合法、数据损坏」或
 * 「尺寸炸弹」。这里用 libvips 完整解码一遍像素，并限制像素数/边长/并发，
 * 避免坏图把进程内存打满。
 */

export interface ImageInfo {
  width: number;
  height: number;
  format: string;
}

/** 简单信号量：限制同时解码的图片数量，防止并发上传拖垮内存 */
let running = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (running < env.limits.imageDecodeConcurrency) {
    running += 1;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
}

function release(): void {
  running -= 1;
  const next = waiting.shift();
  if (next) next();
}

/** 完整解码；失败抛 400，不把 libvips 的原始错误回给客户端 */
export async function decodeImage(buffer: Buffer, declaredMime: string): Promise<ImageInfo> {
  await acquire();
  try {
    const image = sharp(buffer, {
      limitInputPixels: env.limits.maxImagePixels,
      sequentialRead: true,
      failOn: "error",
    });

    const meta = await image.metadata();
    const width = Number(meta.width ?? 0);
    const height = Number(meta.height ?? 0);
    if (!width || !height) throw new ApiError(400, "image_invalid", "图片缺少有效尺寸信息");
    if (width > env.limits.maxImageDimension || height > env.limits.maxImageDimension) {
      throw new ApiError(413, "image_too_large", `图片边长不能超过 ${env.limits.maxImageDimension} 像素`);
    }
    if (width * height > env.limits.maxImagePixels) {
      throw new ApiError(413, "image_too_large", "图片总像素数超过限制");
    }

    // 真正解码一遍像素：损坏数据、截断文件、伪造头部都会在这里失败
    await image.clone().raw().toBuffer({ resolveWithObject: true });

    const format = String(meta.format ?? "").toLowerCase();
    const expected = declaredMime.split("/")[1];
    // sharp 把 AVIF 报成 heif，统一成对外声明的 avif
    const normalized = format === "heif" ? "avif" : format;
    if (expected && normalized && expected !== normalized) {
      throw new ApiError(400, "image_format_mismatch", `图片实际格式为 ${format}，与声明的 ${declaredMime} 不一致`);
    }

    return { width, height, format };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, "image_decode_failed", "图片无法解码，可能已损坏或格式不合法");
  } finally {
    release();
  }
}
