/**
 * The image of a 广播. The admin's BROWSER decodes whatever the admin picked, shrinks it and encodes it as a still WebP; the server never
 * decodes pixels (that would block the one business object). It reads the container only: the magic bytes, every chunk, and the size
 * the image data itself declares.
 */
export const BROADCAST_IMAGE_MAX_BYTES = 1.5 * 1024 * 1024;
export const BROADCAST_IMAGE_MAX_SIDE = 2048;

const fourCC = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

/** The size the image data of a `VP8 ` (lossy) or `VP8L` (lossless) chunk declares, or null when it is not such data. */
function frameSize(kind: string, data: Uint8Array): { width: number; height: number } | null {
  if (kind === 'VP8 ') {
    // a key frame (bit 0 clear), its start code, then two 14-bit sizes
    if (data.length < 10 || (data[0]! & 1) !== 0 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a)
      return null;
    return { width: (data[6]! | (data[7]! << 8)) & 0x3fff, height: (data[8]! | (data[9]! << 8)) & 0x3fff };
  }
  // the signature, then width-1 and height-1 in 14 bits each, one alpha bit and a 3-bit version that is 0
  if (data.length < 5 || data[0] !== 0x2f || data[4]! >> 5 !== 0) return null;
  return {
    width: 1 + (data[1]! | ((data[2]! & 0x3f) << 8)),
    height: 1 + ((data[2]! >> 6) | (data[3]! << 2) | ((data[4]! & 0x0f) << 10)),
  };
}

/**
 * The size of a still WebP, or null for anything else: another format, a damaged or padded container, an animation, or a file that
 * carries a chunk a browser's encoder does not write (EXIF and XMP can hold a place, a time and a device).
 */
export function inspectWebp(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 20 || fourCC(bytes, 0) !== 'RIFF' || fourCC(bytes, 8) !== 'WEBP') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== bytes.length - 8) return null;
  let canvas: { width: number; height: number } | null = null,
    frame: { width: number; height: number } | null = null;
  for (let at = 12; at < bytes.length; ) {
    if (at + 8 > bytes.length) return null;
    const kind = fourCC(bytes, at),
      size = view.getUint32(at + 4, true),
      end = at + 8 + size;
    if (end + (size & 1) > bytes.length) return null;
    const data = bytes.subarray(at + 8, end);
    if (kind === 'VP8X') {
      if (at !== 12 || size !== 10) return null;
      const sizes = view.getUint32(at + 12, true),
        rest = view.getUint16(at + 16, true);
      canvas = { width: 1 + (sizes & 0xffffff), height: 1 + ((sizes >>> 24) | (rest << 8)) };
    } else if (kind === 'VP8 ' || kind === 'VP8L') {
      if (frame || (!canvas && at !== 12)) return null;
      frame = frameSize(kind, data);
      if (!frame) return null;
    } else if (!canvas || frame || (kind !== 'ICCP' && kind !== 'ALPH')) return null;
    at = end + (size & 1);
  }
  if (!frame || frame.width < 1 || frame.height < 1) return null;
  return canvas && (canvas.width !== frame.width || canvas.height !== frame.height) ? null : frame;
}
