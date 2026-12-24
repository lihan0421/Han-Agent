import fs from "node:fs";
import path from "node:path";
import type { ImageBlock, ImageMediaType } from "@han-agent/ai";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const EXT_TO_MEDIA: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * Load a local image file as a base64 ImageBlock (supports png/jpeg/webp/gif, <= 10MB).
 */
export function loadImageAttachment(filePath: string, baseDir = process.cwd()): ImageBlock {
  const abs = path.resolve(baseDir, filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Image file not found: ${filePath}`);
  }
  const ext = path.extname(abs).toLowerCase();
  const mediaType = EXT_TO_MEDIA[ext];
  if (!mediaType) {
    throw new Error(
      `Unsupported image extension "${ext}" for ${filePath}. Supported: ${Object.keys(EXT_TO_MEDIA).join(", ")}`
    );
  }
  const stat = fs.statSync(abs);
  if (stat.size === 0) {
    throw new Error(`Image file is empty: ${filePath}`);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image file too large (${stat.size} bytes; max ${MAX_IMAGE_BYTES} bytes): ${filePath}`);
  }
  const buf = fs.readFileSync(abs);
  return {
    type: "image",
    mediaType,
    dataBase64: buf.toString("base64"),
    label: path.basename(abs),
  };
}
