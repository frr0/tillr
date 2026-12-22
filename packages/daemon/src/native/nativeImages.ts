import type { ImageAttachment } from '@shellgui/shared';
import type { ImagePart } from './modelProvider.js';

export const MAX_IMAGES_PER_MESSAGE = 5;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 15 * 1024 * 1024;
export const ALLOWED_IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export type ImageValidation = { ok: true; images: ImagePart[] } | { ok: false; message: string };

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodedBytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

/** Validates attachments against count, size and mime caps. The whole message is rejected on any violation. */
export function validateImages(images: ImageAttachment[] | undefined): ImageValidation {
  if (!images || images.length === 0) return { ok: true, images: [] };
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  if (images.length > MAX_IMAGES_PER_MESSAGE) {
    return { ok: false, message: `Too many images: ${images.length} attached, the limit is ${MAX_IMAGES_PER_MESSAGE}. Message not sent.` };
  }
  const out: ImagePart[] = [];
  let total = 0;
  for (const img of images) {
    const label = img.name || 'image';
    const mimeType = (img.mimeType || '').toLowerCase();
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(mimeType)) {
      return { ok: false, message: `Unsupported image type "${img.mimeType || 'unknown'}" for ${label}. Allowed: PNG, JPEG, GIF, WebP. Message not sent.` };
    }
    const data = img.dataBase64 ?? '';
    const bytes = decodedBytes(data);
    if (bytes > MAX_IMAGE_BYTES) {
      return { ok: false, message: `Image ${label} is too large (over ${mb(MAX_IMAGE_BYTES)}). Message not sent.` };
    }
    total += bytes;
    if (total > MAX_TOTAL_IMAGE_BYTES) {
      return { ok: false, message: `Attached images exceed ${mb(MAX_TOTAL_IMAGE_BYTES)} in total. Message not sent.` };
    }
    if (!data || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
      return { ok: false, message: `Image ${label} is not valid base64 data. Message not sent.` };
    }
    out.push({ type: 'image', mimeType, dataBase64: data, ...(img.name ? { name: img.name } : {}) });
  }
  return { ok: true, images: out };
}
