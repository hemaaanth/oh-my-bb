/**
 * Images in shared messages. The server keeps where each image is. Guests
 * get only a count per message and fetch `api/image?m=<id>&i=<n>`, so a
 * guest can never name a path or a URL.
 */

/** Where one image of a message is. Never sent to a guest. */
export type ImageSource =
  | { kind: "attachment"; path: string }
  | { kind: "data"; mimeType: string; bytes: Uint8Array };

export interface SharedImage {
  bytes: Uint8Array;
  mimeType: string;
}

export const MAX_IMAGES_PER_MESSAGE = 8;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

/** The images a conversation row may share. Remote URLs are skipped. */
export function imageSources(attachments: {
  imageUrls?: readonly string[];
  localImagePaths?: readonly string[];
} | null | undefined): ImageSource[] {
  if (!attachments) return [];
  const sources: ImageSource[] = [];
  for (const path of attachments.localImagePaths ?? []) {
    if (typeof path === "string" && path) sources.push({ kind: "attachment", path });
  }
  for (const url of attachments.imageUrls ?? []) {
    const match = typeof url === "string" ? DATA_URL.exec(url) : null;
    if (!match) continue;
    // Base64 is 4/3 of the bytes. Skip large ones before decoding.
    if (match[2]!.length > (MAX_IMAGE_BYTES * 4) / 3 + 4) continue;
    sources.push({ kind: "data", mimeType: match[1]!.toLowerCase(), bytes: Buffer.from(match[2]!, "base64") });
  }
  return sources.slice(0, MAX_IMAGES_PER_MESSAGE);
}

/** The image type from its first bytes, or null when it is not a raster image a guest may see. */
export function sniffImage(bytes: Uint8Array): string | null {
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** The bytes a guest may get, or null. Only PNG, JPEG, GIF and WebP, by their content. */
export function checkedImage(bytes: Uint8Array): SharedImage | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return null;
  const mimeType = sniffImage(bytes);
  return mimeType ? { bytes, mimeType } : null;
}
