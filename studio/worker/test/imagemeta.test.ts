// SEC-06: strict container walk for public derivatives. Nothing may follow the container's end,
// and every block must be on the allowlist.
import { describe, expect, it } from "vitest";
import { hasPrivateMetadata, inspect } from "../src/imagemeta.ts";
import { exifWithGps, png } from "./images.ts";

const u8 = (...parts: (number[] | Uint8Array | Buffer | string)[]) =>
  new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p as Uint8Array)))));
const seg = (marker: number, body: number[] | Buffer | string) => {
  const b = typeof body === "string" ? Buffer.from(body, "latin1") : Buffer.from(body as number[]);
  return u8([0xff, marker, (b.length + 2) >> 8, (b.length + 2) & 0xff], b);
};

/** A structurally valid baseline JPEG (headers only; the scan data is arbitrary bytes). */
function jpeg(o: { app?: Uint8Array[]; scan?: number[]; afterScan?: Uint8Array[]; tail?: Uint8Array } = {}) {
  const sof = seg(0xc0, [8, 0, 20, 0, 40, 1, 1, 0x11, 0]); // 40×20, one component
  const sos = seg(0xda, [1, 1, 0, 0, 63, 0]);
  const scan = o.scan ?? [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56];
  return u8([0xff, 0xd8], seg(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"), ...(o.app ?? []), seg(0xdb, new Array(65).fill(1)), sof, seg(0xc4, new Array(20).fill(0)), sos, scan, ...(o.afterScan ?? []), [0xff, 0xd9], o.tail ?? []);
}

function riff(chunks: [string, Buffer][], trailing: Buffer = Buffer.alloc(0)) {
  const body = Buffer.concat(
    chunks.map(([t, d]) => {
      const h = Buffer.alloc(8);
      h.write(t, 0, "latin1");
      h.writeUInt32LE(d.length, 4);
      return Buffer.concat([h, d, d.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
    }),
  );
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(4 + body.length, 4);
  head.write("WEBP", 8, "latin1");
  return new Uint8Array(Buffer.concat([head, body, trailing]));
}
const vp8l = () => {
  const d = Buffer.alloc(10);
  d[0] = 0x2f;
  d.writeUInt32LE(39 | (19 << 14), 1); // 40×20
  return d;
};

describe("PNG", () => {
  it("accepts a clean PNG and the allowlisted colour chunks", () => {
    for (const extra of [[], [["sRGB", Buffer.from([0])], ["gAMA", Buffer.alloc(4)], ["pHYs", Buffer.alloc(9)]]] as [string, Buffer][][]) {
      const r = inspect(png(40, 20, { extra }));
      expect(r.malformed || hasPrivateMetadata(r), JSON.stringify(r)).toBe(false);
    }
  });
  it("flags bytes after IEND", () => {
    const r = inspect(u8(png(40, 20), exifWithGps()));
    expect(r.trailing && r.malformed && hasPrivateMetadata(r)).toBe(true);
  });
  it("flags unknown and private chunks, and iCCP/tIME", () => {
    for (const t of ["prVt", "tIME", "iCCP", "caNv"]) {
      const r = inspect(png(40, 20, { extra: [[t, exifWithGps()]] }));
      expect(r.unknown, t).toEqual([t]);
      expect(hasPrivateMetadata(r)).toBe(true);
    }
  });
});

describe("JPEG", () => {
  it("walks a clean JPEG through the scan data to EOI", () => {
    const r = inspect(jpeg());
    expect(r).toMatchObject({ width: 40, height: 20, malformed: false, trailing: false, unknown: [] });
    expect(r.blocks.at(-1)).toBe("EOI");
    expect(hasPrivateMetadata(r)).toBe(false);
  });
  it("flags bytes after EOI", () => {
    const r = inspect(jpeg({ tail: u8("Exif\0\0", exifWithGps()) }));
    expect(r.trailing && hasPrivateMetadata(r)).toBe(true);
  });
  it("finds metadata segments placed after the first scan", () => {
    expect(inspect(jpeg({ afterScan: [seg(0xfe, "shot at home")] })).comment).toBe(true);
    expect(inspect(jpeg({ afterScan: [seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exifWithGps()]))] })).gps).toBe(true);
  });
  it("flags unknown APPn segments, accepts ICC", () => {
    const app5 = inspect(jpeg({ app: [seg(0xe5, "private")] }));
    expect(app5.unknown).toEqual(["APP5"]);
    expect(hasPrivateMetadata(app5)).toBe(true);
    const icc = inspect(jpeg({ app: [seg(0xe2, "ICC_PROFILE\0\x01\x01data")] }));
    expect(hasPrivateMetadata(icc)).toBe(false);
  });
  it("treats a JPEG with no EOI as malformed", () => {
    const b = jpeg();
    expect(inspect(b.slice(0, b.length - 2)).malformed).toBe(true);
  });
});

describe("WebP", () => {
  it("accepts a clean lossless WebP", () => {
    const r = inspect(riff([["VP8L", vp8l()]]));
    expect(r).toMatchObject({ width: 40, height: 20, malformed: false, unknown: [] });
  });
  it("flags bytes after the RIFF size", () => {
    const r = inspect(riff([["VP8L", vp8l()]], exifWithGps()));
    expect(r.trailing && hasPrivateMetadata(r)).toBe(true);
  });
  it("flags unknown chunks and EXIF", () => {
    expect(inspect(riff([["VP8L", vp8l()], ["PRIV", exifWithGps()]])).unknown).toEqual(["PRIV"]);
    expect(inspect(riff([["VP8L", vp8l()], ["EXIF", exifWithGps()]])).gps).toBe(true);
  });
});
