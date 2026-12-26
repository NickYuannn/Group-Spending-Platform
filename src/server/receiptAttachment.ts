import { crc32 } from 'node:zlib';

export const receiptImageLimit = 1024 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const retainedChunks = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

// Keep image data and the chunks necessary to decode it. Drop text, EXIF,
// and other metadata. The uploader must redact information in the pixels.
export function sanitizeReceiptPng(image: Buffer): Buffer | null {
  if (image.length > receiptImageLimit || !image.subarray(0, 8).equals(signature)) return null;
  const chunks: Buffer[] = [signature];
  let hasImageData = false;
  let offset = signature.length;
  while (offset + 12 <= image.length) {
    const length = image.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > image.length) return null;
    const type = image.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type) ||
        crc32(image.subarray(offset + 4, end - 4)) !== image.readUInt32BE(end - 4)) return null;
    if ((offset === signature.length) !== (type === 'IHDR')) return null;
    if (type === 'IHDR') {
      if (length !== 13) return null;
      const width = image.readUInt32BE(offset + 8);
      const height = image.readUInt32BE(offset + 12);
      if (!width || !height || width > 4096 || height > 4096) return null;
    }
    if (retainedChunks.has(type)) {
      chunks.push(image.subarray(offset, end));
    } else if (type[0] === type[0].toUpperCase()) {
      return null;
    }
    if (type === 'IDAT' && length > 0) hasImageData = true;
    if (type === 'IEND') {
      return length === 0 && end === image.length && hasImageData ? Buffer.concat(chunks) : null;
    }
    offset = end;
  }
  return null;
}
