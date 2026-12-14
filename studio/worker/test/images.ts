/**
 * Test images built byte by byte (no image library): valid PNGs of any size, optionally carrying
 * metadata chunks, so the Worker's checks and the publish pipeline run on real files.
 */
import { deflateSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export interface PngOptions {
  /** Random pixels (incompressible: the file is about w*h*3 bytes). Default: flat colour. */
  noise?: boolean;
  seed?: number;
  /** Extra chunks inserted before IDAT, e.g. [["eXIf", tiff], ["tEXt", ...]]. */
  extra?: [string, Buffer][];
}

export function png(width: number, height: number, o: PngOptions = {}): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  const fill = o.noise ? randomBytes(raw.length) : null;
  for (let y = 0; y < height; y++) {
    raw[y * row] = 0;
    for (let x = 0; x < width * 3; x++) raw[y * row + 1 + x] = fill ? fill[y * row + x] : ((o.seed ?? 7) * (x % 3 + 1)) & 0xff;
  }
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  for (const [t, d] of o.extra ?? []) parts.push(chunk(t, d));
  parts.push(chunk("IDAT", deflateSync(raw, { level: o.noise ? 0 : 6 })), chunk("IEND", Buffer.alloc(0)));
  return new Uint8Array(Buffer.concat(parts));
}

/** A minimal big-endian TIFF/EXIF block with an IFD0 that points at a GPS IFD. */
export function exifWithGps(): Buffer {
  const b = Buffer.alloc(64);
  b.write("MM", 0, "ascii");
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4); // IFD0 at 8
  b.writeUInt16BE(1, 8); // one entry
  b.writeUInt16BE(0x8825, 10); // GPSInfo
  b.writeUInt16BE(4, 12); // LONG
  b.writeUInt32BE(1, 14);
  b.writeUInt32BE(26, 18); // GPS IFD offset
  b.writeUInt32BE(0, 22); // next IFD
  b.writeUInt16BE(0, 26); // empty GPS IFD
  return b;
}

export interface TestImage {
  id: string;
  original: Uint8Array;
  files: { name: string; width: number; height: number; type: string; bytes: Uint8Array }[];
}

/** An "upload": an original plus PNG derivatives at the given widths. */
export function testImage(widths: number[], o: { noise?: boolean; height?: number; seed?: number } = {}): TestImage {
  const original = png(widths[widths.length - 1] + 7, 40, { seed: o.seed ?? Math.floor(Math.random() * 250) + 1, extra: [["eXIf", exifWithGps()]] });
  const id = createHash("sha256").update(original).digest("hex").slice(0, 16);
  return {
    id,
    original,
    files: widths.map((w) => {
      const h = o.height ?? 30;
      return { name: `${w}.png`, width: w, height: h, type: "image/png", bytes: png(w, h, { noise: o.noise, seed: o.seed }) };
    }),
  };
}
