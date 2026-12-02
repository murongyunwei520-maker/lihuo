/**
 * 轻量文件类型识别：只看字节，不信客户端 Content-Type。
 *
 * 覆盖业务允许的类型，并对图片/视频解析基础结构（尺寸、品牌）——
 * 目的不是做完整解码器，而是让「声明 png 实为 html」这类绕过无法通过。
 */

export interface DetectedType {
  mime: string;
  width?: number;
  height?: number;
}

function ascii(buf: Buffer, start: number, end: number): string {
  return buf.subarray(start, end).toString("latin1");
}

function png(buf: Buffer): DetectedType | null {
  if (buf.length < 33) return null;
  if (buf[0] !== 0x89 || ascii(buf, 1, 4) !== "PNG") return null;
  if (ascii(buf, 12, 16) !== "IHDR") return null;
  return { mime: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function jpeg(buf: Buffer): DetectedType | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    const size = buf.readUInt16BE(offset + 2);
    // SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { mime: "image/jpeg", height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    if (size < 2) break;
    offset += 2 + size;
  }
  return { mime: "image/jpeg" };
}

function gif(buf: Buffer): DetectedType | null {
  if (buf.length < 10) return null;
  const head = ascii(buf, 0, 6);
  if (head !== "GIF87a" && head !== "GIF89a") return null;
  return { mime: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function webp(buf: Buffer): DetectedType | null {
  if (buf.length < 30) return null;
  if (ascii(buf, 0, 4) !== "RIFF" || ascii(buf, 8, 12) !== "WEBP") return null;
  const chunk = ascii(buf, 12, 16);
  if (chunk === "VP8X") {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { mime: "image/webp", width, height };
  }
  if (chunk === "VP8 ") {
    return { mime: "image/webp", width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return { mime: "image/webp" };
}

function avif(buf: Buffer): DetectedType | null {
  if (buf.length < 16) return null;
  if (ascii(buf, 4, 8) !== "ftyp") return null;
  const brand = ascii(buf, 8, 12);
  if (brand === "avif" || brand === "avis" || ascii(buf, 16, 20) === "avif") return { mime: "image/avif" };
  return null;
}

function mp4(buf: Buffer): DetectedType | null {
  if (buf.length < 16) return null;
  if (ascii(buf, 4, 8) !== "ftyp") return null;
  const brand = ascii(buf, 8, 12);
  if (brand.startsWith("qt")) return { mime: "video/quicktime" };
  // HEIC 等图片品牌不当作视频
  if (["avif", "avis", "heic", "heix", "mif1", "msf1"].includes(brand)) return null;
  return { mime: "video/mp4" };
}

function webm(buf: Buffer): DetectedType | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { mime: "video/webm" };
  return null;
}

function audio(buf: Buffer): DetectedType | null {
  if (buf.length < 12) return null;
  if (ascii(buf, 0, 3) === "ID3") return { mime: "audio/mpeg" };
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return { mime: "audio/mpeg" };
  if (ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WAVE") return { mime: "audio/wav" };
  if (ascii(buf, 0, 4) === "OggS") return { mime: "audio/ogg" };
  if (ascii(buf, 4, 8) === "ftyp") {
    const brand = ascii(buf, 8, 12);
    if (brand.startsWith("M4A") || brand.startsWith("mp42")) return { mime: "audio/mp4" };
  }
  if (webm(buf)) return { mime: "audio/webm" };
  return null;
}

export function detectType(buf: Buffer): DetectedType | null {
  if (!buf || buf.length === 0) return null;
  return png(buf) ?? jpeg(buf) ?? gif(buf) ?? webp(buf) ?? avif(buf) ?? mp4(buf) ?? webm(buf) ?? audio(buf) ?? pdf(buf) ?? text(buf);
}

function pdf(buf: Buffer): DetectedType | null {
  if (buf.length >= 5 && ascii(buf, 0, 5) === "%PDF-") return { mime: "application/pdf" };
  return null;
}

function text(buf: Buffer): DetectedType | null {
  if (buf.includes(0)) return null;
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
  } catch {
    return null;
  }
  return { mime: "text/plain" };
}

/** 类型族：image/video/audio/file，用于和签发时声明做同族校验 */
export function familyOf(mime: string): string {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}
