import { promisify } from 'node:util';
import { crc32, deflate, inflate } from 'node:zlib';
import { z } from 'zod';

export const receiptImageLimit = 1024 * 1024;
export const receiptImageInput = z.strictObject({
  redacted: z.literal(true),
  pngBase64: z.base64().min(1).max(4 * Math.ceil(receiptImageLimit / 3)),
});
export const receiptImageBodyLimit = 4 * Math.ceil(receiptImageLimit / 3) + 128;
const pixelLimit = 4_194_304;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const compress = promisify(deflate);
const decompress = promisify(inflate);
const channelCounts = new Map([[0, 1], [2, 3], [4, 2], [6, 4]]);

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// Decode bounded 8-bit, non-interlaced scanlines. Re-encode their compressed
// data and discard metadata. The uploader must redact sensitive pixels.
export async function sanitizeReceiptPng(image: Buffer): Promise<Buffer | null> {
  if (image.length > receiptImageLimit || !image.subarray(0, 8).equals(signature)) return null;
  const data: Buffer[] = [];
  let header: Buffer | undefined;
  let transparency: Buffer | undefined;
  let paletteSeen = false;
  let scanlineBytes = 0;
  let height = 0;
  let colorType = 0;
  let imageDataEnded = false;
  let offset = signature.length;
  while (offset + 12 <= image.length) {
    const length = image.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > image.length) return null;
    const type = image.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) ||
        crc32(image.subarray(offset + 4, end - 4)) !== image.readUInt32BE(end - 4)) return null;
    if ((offset === signature.length) !== (type === 'IHDR')) return null;
    const payload = image.subarray(offset + 8, end - 4);
    if (type !== 'IDAT' && data.length) imageDataEnded = true;
    switch (type) {
      case 'IHDR': {
        if (length !== 13) return null;
        const width = payload.readUInt32BE(0);
        height = payload.readUInt32BE(4);
        colorType = payload[9];
        const channels = channelCounts.get(colorType);
        if (!width || !height || width > 4096 || height > 4096 || width * height > pixelLimit ||
            payload[8] !== 8 || !channels || payload[10] !== 0 || payload[11] !== 0 || payload[12] !== 0) return null;
        scanlineBytes = 1 + width * channels;
        header = image.subarray(offset, end);
        break;
      }
      case 'PLTE':
        if (paletteSeen || data.length || transparency || (colorType !== 2 && colorType !== 6) ||
            !length || length > 768 || length % 3 !== 0) return null;
        paletteSeen = true;
        break;
      case 'tRNS': {
        const expectedLength = colorType === 0 ? 2 : colorType === 2 ? 6 : 0;
        if (data.length || transparency || !expectedLength || expectedLength !== length) return null;
        for (let index = 0; index < length; index += 2) {
          if (payload[index] !== 0) return null;
        }
        transparency = image.subarray(offset, end);
        break;
      }
      case 'IDAT':
        if (imageDataEnded) return null;
        data.push(payload);
        break;
      case 'IEND': {
        if (!header || !data.length || length !== 0 || end !== image.length) return null;
        const expectedBytes = scanlineBytes * height;
        try {
          const scanlines = await decompress(Buffer.concat(data), { maxOutputLength: expectedBytes });
          if (scanlines.length !== expectedBytes) return null;
          for (let row = 0; row < expectedBytes; row += scanlineBytes) {
            if (scanlines[row] > 4) return null;
          }
          const chunks = [signature, header];
          if (transparency) chunks.push(transparency);
          chunks.push(pngChunk('IDAT', await compress(scanlines)), image.subarray(offset, end));
          const sanitized = Buffer.concat(chunks);
          return sanitized.length <= receiptImageLimit ? sanitized : null;
        } catch {
          return null;
        }
      }
      default:
        if (type[0] === type[0].toUpperCase()) return null;
    }
    offset = end;
  }
  return null;
}
