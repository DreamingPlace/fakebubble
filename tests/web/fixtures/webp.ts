/** A still 3×2 lossy WebP, as a browser's encoder writes it. */
export const STILL_WEBP = Buffer.from(
  'UklGRjAAAABXRUJQVlA4ICQAAAAwAQCdASoDAAIAAsBMJaAAA3AA/uwl3//5xL/6Bf+AvMAAAAA=',
  'base64',
);

/** The same picture with another declared size, and padded inside its data to `bytes` bytes (an even number). */
export function webpSized(width: number, height: number, bytes = STILL_WEBP.length) {
  const file = Buffer.alloc(bytes);
  STILL_WEBP.copy(file);
  file.writeUInt32LE(bytes - 8, 4);
  file.writeUInt32LE(bytes - 20, 16);
  file.writeUInt16LE(width, 26);
  file.writeUInt16LE(height, 28);
  return file;
}
