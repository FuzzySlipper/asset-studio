import type { Encode } from './game-pack';

export const browserWebP: Encode = async (jpeg, width, height, quality) => {
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), {
    colorSpaceConversion: 'none',
  });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality / 100));
    if (out?.type !== 'image/webp') {
      console.warn('The browser has no WebP encoder. Keeping the original JPEG.');
      return null;
    }
    return new Uint8Array(await out.arrayBuffer());
  } finally {
    bitmap.close();
  }
};
