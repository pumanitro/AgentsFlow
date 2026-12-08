// Photos sent from the phone composer. The phone posts them inline (base64)
// with the reply; we drop them where desktop pastes land
// (<userData>/pasted-images/<date>/) and add the same "[Image #n] <path>"
// footer the desktop composer writes, so the agent reads them with its own tool.
//
// File names are derived from the reply's clientId, so a retried send writes
// the same paths and the composed text stays byte-identical — which is what the
// idempotency/verify path compares against the transcript.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { badRequest } from './server';
import { pastedImagesRoot, todayDateSlug } from '../attachments';

export const MAX_IMAGES = 6;
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

export interface PhoneImage { mime: string; data: string }

export function parseImages(v: unknown): PhoneImage[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw badRequest('images must be an array');
  if (v.length > MAX_IMAGES) throw badRequest(`at most ${MAX_IMAGES} images per message`);
  return v.map((x, i) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const mime = typeof o.mime === 'string' ? o.mime.toLowerCase() : '';
    if (!EXT[mime]) throw badRequest(`images[${i}].mime must be one of ${Object.keys(EXT).join(', ')}`);
    if (typeof o.data !== 'string' || !o.data) throw badRequest(`images[${i}].data must be base64`);
    return { mime, data: o.data };
  });
}

/** Writes the images, returns their absolute paths in order. */
export function saveImages(userDataDir: string, clientId: string, images: PhoneImage[], now: Date = new Date()): string[] {
  if (images.length === 0) return [];
  const dir = path.join(pastedImagesRoot(userDataDir), todayDateSlug(now));
  fs.mkdirSync(dir, { recursive: true });
  const tag = crypto.createHash('sha256').update(clientId).digest('hex').slice(0, 12);
  return images.map((img, i) => {
    const bytes = Buffer.from(img.data, 'base64');
    if (bytes.length === 0) throw badRequest(`images[${i}] is empty`);
    if (bytes.length > MAX_IMAGE_BYTES) throw badRequest(`images[${i}] is larger than ${MAX_IMAGE_BYTES >> 20} MB`);
    const file = path.join(dir, `phone${i + 1}-${tag}.${EXT[img.mime]}`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
    return file;
  });
}

/** The message text the agent receives: markers up front, paths in the footer (same wording as desktop). */
export function composeWithImages(text: string, paths: string[]): string {
  if (paths.length === 0) return text;
  const markers = paths.map((_, i) => `[Image #${i + 1}]`).join(' ');
  const head = text.trim() ? `${markers} ${text}` : markers;
  const intro = paths.length === 1
    ? 'I attached one image; [Image #1] marks where it belongs in the text above. The image is available at this absolute path:'
    : `I attached ${paths.length} images; each [Image #n] marker in the text above shows where that image belongs. The images are available at these absolute paths:`;
  return [head, '', intro, ...paths.map((p, i) => `[Image #${i + 1}] ${p}`)].join('\n');
}
