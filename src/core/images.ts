// Pasted and dropped images (screenshots) for notes. Shared by the React editor
// and the floating notes in the content script, so it uses only plain DOM APIs.
//
// Images are stored inside the note as data: URLs, so they work offline and
// sync with the note. To keep notes small enough to sync, every image is
// scaled down and re-encoded before it is inserted.

/** Longest side of a stored image, in pixels. Sharp enough to read a screenshot. */
export const IMAGE_MAX_SIDE = 1600;
/** Target upper size of one image as a data: URL (about 520 KB). */
const IMAGE_MAX_CHARS = 700_000;
/** A note above this (in UTF-8 bytes) stays on this device only; matches the sync limit. */
export const NOTE_SYNC_LIMIT_BYTES = 1_000_000;

export const isImage = (file: { type: string }) => /^image\/(png|jpe?g|webp|gif|bmp)$/i.test(file.type);

function encode(bitmap: ImageBitmap, scale: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const webp = canvas.toDataURL('image/webp', 0.85);
  if (webp.startsWith('data:image/webp')) return webp;
  // No WebP encoder: JPEG has no transparency, so paint white behind the image.
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.88);
}

/** Scales an image file down and returns it as a compact data: URL. */
export async function imageToDataUrl(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    let scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    let url = encode(bitmap, scale);
    while (url.length > IMAGE_MAX_CHARS && scale > 0.2) {
      scale *= 0.8;
      url = encode(bitmap, scale);
    }
    return url;
  } finally {
    bitmap.close();
  }
}

/** Size of a note's content as it would be synced, in bytes. */
export const noteBytes = (html: string) => new TextEncoder().encode(html).length;
