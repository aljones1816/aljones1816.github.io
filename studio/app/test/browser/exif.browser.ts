/**
 * EXIF proof: the browser pipeline (src/media/pipeline.ts) is run in headless Chromium on a photo
 * that carries everything a phone camera writes and more: an EXIF block with orientation 6 and a
 * GPS IFD with real coordinates, an XMP packet with exif:GPS* properties, and a JPEG comment.
 * Every output file is then checked twice: with the structural parser (imagemeta.inspect) and by a
 * brute-force byte search for every marker and value that was put in. Orientation must be applied
 * to the pixels (dimensions swapped, a corner marker moved) since the EXIF tag that described it is
 * gone.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function playwright(): typeof import("playwright") {
  try {
    return require("playwright");
  } catch {
    return require("/opt/node-tools/node_modules/playwright");
  }
}

// ---------------------------------------------------------------- metadata builders (node side)

const GPS_LAT = [44, 21, 1234]; // 44° 21' 12.34" N  (rationals 44/1, 21/1, 1234/100)
const GPS_LON = [68, 13, 5678]; // 68° 13' 56.78" W

/** Big-endian TIFF: IFD0 { Orientation=6, Make="SecretCam", GPSInfo→ } GPS IFD { lat/lon + refs }. */
function exifTiff(): Buffer {
  const b = Buffer.alloc(256);
  let o = 0;
  b.write("MM", 0, "ascii");
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  // IFD0 at 8: 3 entries
  o = 8;
  b.writeUInt16BE(3, o);
  const e = (at: number, tag: number, type: number, count: number, value: number) => {
    b.writeUInt16BE(tag, at);
    b.writeUInt16BE(type, at + 2);
    b.writeUInt32BE(count, at + 4);
    if (type === 3 && count === 1) b.writeUInt16BE(value, at + 8);
    else b.writeUInt32BE(value, at + 8);
  };
  const ifd0 = 10;
  const ifd0End = ifd0 + 3 * 12; // 46: next-IFD pointer
  const make = ifd0End + 4; // 50: "SecretCam\0" (10 bytes)
  const gps = make + 10; // 60
  e(ifd0, 0x010f, 2, 10, make); // Make
  e(ifd0 + 12, 0x0112, 3, 1, 6); // Orientation: rotate 90° CW to display
  e(ifd0 + 24, 0x8825, 4, 1, gps); // GPSInfo
  b.writeUInt32BE(0, ifd0End);
  b.write("SecretCam\0", make, "ascii");
  // GPS IFD: 4 entries
  b.writeUInt16BE(4, gps);
  const g = gps + 2;
  const gEnd = g + 4 * 12;
  const lat = gEnd + 4;
  const lon = lat + 24;
  b.writeUInt16BE(0x0001, g); b.writeUInt16BE(2, g + 2); b.writeUInt32BE(2, g + 4); b.write("N\0", g + 8, "ascii");
  e(g + 12, 0x0002, 5, 3, lat);
  b.writeUInt16BE(0x0003, g + 24); b.writeUInt16BE(2, g + 26); b.writeUInt32BE(2, g + 28); b.write("W\0", g + 32, "ascii");
  e(g + 36, 0x0004, 5, 3, lon);
  b.writeUInt32BE(0, gEnd);
  const rat = (at: number, [d, m, s]: number[]) => {
    b.writeUInt32BE(d, at); b.writeUInt32BE(1, at + 4);
    b.writeUInt32BE(m, at + 8); b.writeUInt32BE(1, at + 12);
    b.writeUInt32BE(s, at + 16); b.writeUInt32BE(100, at + 20);
  };
  rat(lat, GPS_LAT);
  rat(lon, GPS_LON);
  return b.subarray(0, lon + 24);
}

const XMP = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="44,21.2057N" exif:GPSLongitude="68,13.9463W"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

const seg = (marker: number, body: Buffer) => {
  const h = Buffer.alloc(4);
  h[0] = 0xff;
  h[1] = marker;
  h.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([h, body]);
};

/** Insert APP1 Exif, APP1 XMP and a COM segment right after SOI. */
function withMetadata(jpeg: Buffer): Buffer {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("not a JPEG");
  const exif = seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exifTiff()]));
  const xmp = seg(0xe1, Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0", "latin1"), Buffer.from(XMP, "utf8")]));
  const com = seg(0xfe, Buffer.from("secret comment: home address", "latin1"));
  return Buffer.concat([jpeg.subarray(0, 2), exif, xmp, com, jpeg.subarray(2)]);
}

/** PNG chunk helper (CRC included). */
function crc32(buf: Buffer) {
  let c = ~0;
  for (const x of buf) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Insert eXIf, iTXt (XMP) and tEXt chunks after IHDR. */
function pngWithMetadata(png: Buffer): Buffer {
  const ihdrEnd = 8 + 8 + 13 + 4;
  const exif = chunk("eXIf", exifTiff());
  const xmp = chunk("iTXt", Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\0\0\0\0", "latin1"), Buffer.from(XMP, "utf8")]));
  const text = chunk("tEXt", Buffer.from("Comment\0secret comment: home address", "latin1"));
  return Buffer.concat([png.subarray(0, ihdrEnd), exif, xmp, text, png.subarray(ihdrEnd)]);
}

/** Every byte pattern that was put in and must not come out. */
function forbidden(): [string, Buffer][] {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const ratBytes = (v: number[]) => Buffer.concat([u32(v[0]), u32(1), u32(v[1]), u32(1), u32(v[2]), u32(100)]);
  return [
    ["Exif header", Buffer.from("Exif\0\0", "latin1")],
    ["eXIf chunk", Buffer.from("eXIf", "latin1")],
    ["TIFF header (MM)", Buffer.from([0x4d, 0x4d, 0x00, 0x2a])],
    ["TIFF header (II)", Buffer.from([0x49, 0x49, 0x2a, 0x00])],
    ["XMP namespace", Buffer.from("ns.adobe.com", "latin1")],
    ["xmpmeta", Buffer.from("xmpmeta", "latin1")],
    ["GPS text", Buffer.from("GPS", "latin1")],
    ["camera make", Buffer.from("SecretCam", "latin1")],
    ["comment", Buffer.from("secret comment", "latin1")],
    ["latitude rationals", ratBytes(GPS_LAT)],
    ["longitude rationals", ratBytes(GPS_LON)],
    ["latitude text", Buffer.from("44,21.2057N", "latin1")],
  ];
}

// ---------------------------------------------------------------- browser

let browser: import("playwright").Browser;
let page: import("playwright").Page;

beforeAll(async () => {
  const out = await build({
    configFile: false,
    logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: path.join(here, "entry.ts"), formats: ["iife"], name: "P", fileName: () => "p.js" } },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => ("output" in o ? o.output : []));
  const code = outputs.find((o) => o.type === "chunk")!.code as string;
  browser = await playwright().chromium.launch();
  page = await browser.newPage();
  // A secure context (crypto.subtle): serve the page from an intercepted https origin, offline.
  await page.route("https://pipeline.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>pipeline</title>" }));
  await page.goto("https://pipeline.test/");
  await page.addScriptTag({ content: code });
});

afterAll(async () => {
  await browser?.close();
});

/** A photo-like test card: blue field, a red band on the right, a green square at the top-left. */
async function makeCard(type: "image/jpeg" | "image/png", w: number, h: number, alpha = false): Promise<Buffer> {
  const arr = await page.evaluate(
    async ({ type, w, h, alpha }) => {
      const c = new OffscreenCanvas(w, h);
      const x = c.getContext("2d")!;
      if (!alpha) {
        x.fillStyle = "#2050c0";
        x.fillRect(0, 0, w, h);
      }
      x.fillStyle = "#c02020";
      x.fillRect(w * 0.75, 0, w * 0.25, h);
      x.fillStyle = "#10c020";
      x.fillRect(0, 0, Math.round(w * 0.12), Math.round(w * 0.12));
      const blob = await c.convertToBlob({ type, quality: 0.92 });
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    },
    { type, w, h, alpha },
  );
  return Buffer.from(arr);
}

interface Out {
  name: string;
  width: number;
  height: number;
  type: string;
  bytes: number[];
  report: { exif: boolean; gps: boolean; xmp: boolean; iptc: boolean; comment: boolean; orientation: number | null; width: number | null; height: number | null; malformed: boolean };
  priv: boolean;
  /** RGB at the top-left and top-right corners of the decoded output. */
  tl: number[];
  tr: number[];
}

async function run(input: Buffer, type: string, format: "image/webp" | "image/jpeg") {
  return page.evaluate(
    async ({ bytes, type, format }) => {
      const P = (window as unknown as { P: any }).P;
      const inReport = P.inspect(new Uint8Array(bytes));
      const r = await P.processImage(new Blob([new Uint8Array(bytes)], { type }), { format });
      const outs = [];
      for (const d of r.derivatives) {
        // Decode the output as-is (it has no orientation tag left to honour) and sample corners.
        const bmp = await createImageBitmap(new Blob([d.bytes], { type: d.type }), { imageOrientation: "none" } as ImageBitmapOptions);
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const x = c.getContext("2d")!;
        x.drawImage(bmp, 0, 0);
        const px = (X: number, Y: number) => Array.from(x.getImageData(X, Y, 1, 1).data.slice(0, 3));
        const m = Math.max(2, Math.round(bmp.width * 0.04));
        outs.push({ name: d.name, width: d.width, height: d.height, type: d.type, bytes: Array.from(d.bytes as Uint8Array), report: P.inspect(d.bytes), priv: P.hasPrivateMetadata(P.inspect(d.bytes)), tl: px(m, m), tr: px(bmp.width - 1 - m, m) });
      }
      return { inReport, width: r.width, height: r.height, id: r.id, original: Array.from(r.original.bytes as Uint8Array).length, outs: outs as unknown };
    },
    { bytes: Array.from(input), type, format },
  ) as Promise<{ inReport: Out["report"]; width: number; height: number; id: string; original: number; outs: Out[] }>;
}

const green = (c: number[]) => c[1] > 140 && c[0] < 90 && c[2] < 90;

function assertClean(o: Out) {
  expect(o.report.malformed, o.name).toBe(false);
  expect({ exif: o.report.exif, gps: o.report.gps, xmp: o.report.xmp, iptc: o.report.iptc, comment: o.report.comment, orientation: o.report.orientation }, o.name).toEqual({ exif: false, gps: false, xmp: false, iptc: false, comment: false, orientation: null });
  expect(o.priv, o.name).toBe(false);
  const bytes = Buffer.from(o.bytes);
  for (const [label, pat] of forbidden()) expect(bytes.indexOf(pat), `${o.name}: ${label} found in output`).toBe(-1);
}

describe("EXIF proof (headless Chromium)", () => {
  it("a JPEG with EXIF GPS, orientation 6, XMP and a comment: WebP outputs carry none of it, rotated", async () => {
    const src = withMetadata(await makeCard("image/jpeg", 1400, 1000));
    const r = await run(src, "image/jpeg", "image/webp");
    // The input really carries the metadata (the parser sees it).
    expect(r.inReport).toMatchObject({ exif: true, gps: true, xmp: true, comment: true, orientation: 6 });
    // Orientation applied: a 1400×1000 sensor image displayed as 1000×1400.
    expect([r.width, r.height]).toEqual([1000, 1400]);
    expect(r.outs.map((o) => o.name)).toEqual(["640.webp", "1000.webp"]);
    for (const o of r.outs) {
      expect(o.type).toBe("image/webp");
      expect(o.height).toBeGreaterThan(o.width);
      assertClean(o);
      // Orientation 6 rotates 90° clockwise: the green top-left marker ends up top-right.
      expect(green(o.tr), `${o.name} top-right ${o.tr}`).toBe(true);
      expect(green(o.tl), `${o.name} top-left ${o.tl}`).toBe(false);
    }
  });

  it("the same photo with JPEG output (Safari's path) is just as clean", async () => {
    const src = withMetadata(await makeCard("image/jpeg", 1400, 1000));
    const r = await run(src, "image/jpeg", "image/jpeg");
    expect(r.outs.map((o) => o.name)).toEqual(["640.jpg", "1000.jpg"]);
    for (const o of r.outs) {
      expect(o.type).toBe("image/jpeg");
      assertClean(o);
      expect(green(o.tr)).toBe(true);
    }
  });

  it("a large PNG with eXIf (orientation 6, GPS), iTXt XMP and tEXt chunks: all four widths, all clean", async () => {
    // Chromium honours orientation in a PNG's eXIf chunk too: a 1300×2600 image displays 2600×1300.
    const src = pngWithMetadata(await makeCard("image/png", 1300, 2600));
    const r = await run(src, "image/png", "image/webp");
    expect(r.inReport).toMatchObject({ exif: true, gps: true, xmp: true, comment: true });
    expect([r.width, r.height]).toEqual([2600, 1300]);
    expect(r.outs.map((o) => [o.name, o.width, o.height])).toEqual([
      ["640.webp", 640, 320],
      ["1024.webp", 1024, 512],
      ["1600.webp", 1600, 800],
      ["2400.webp", 2400, 1200],
    ]);
    for (const o of r.outs) {
      assertClean(o);
      expect(green(o.tr), `${o.name} top-right ${o.tr}`).toBe(true);
    }
  });

  it("chooses WebP by default where the canvas can encode it (Chromium)", async () => {
    const r = await page.evaluate(async () => {
      const P = (window as unknown as { P: any }).P;
      const c = new OffscreenCanvas(900, 600);
      const x = c.getContext("2d")!;
      x.fillStyle = "#2050c0";
      x.fillRect(0, 0, 900, 600);
      const blob = await c.convertToBlob({ type: "image/jpeg" });
      const out = await P.processImage(blob);
      return { can: await P.canEncodeWebp(), names: out.derivatives.map((d: { name: string }) => d.name), primary: out.primary.name };
    });
    expect(r).toEqual({ can: true, names: ["640.webp", "900.webp"], primary: "900.webp" });
  });

  it("refuses SVG and non-images before decoding anything", async () => {
    const res = await page.evaluate(async () => {
      const P = (window as unknown as { P: any }).P;
      const tryIt = async (text: string, type: string) => {
        try {
          await P.processImage(new Blob([text], { type }));
          return "accepted";
        } catch (e) {
          return (e as Error).message;
        }
      };
      return [await tryIt('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/png"), await tryIt("GIF89a... not really", "image/gif"), await tryIt("hello", "image/jpeg")];
    });
    expect(res[0]).toMatch(/SVG/);
    expect(res[1]).not.toBe("accepted");
    expect(res[2]).toMatch(/not a JPEG/);
  });

  it("the content id is the SHA-256 of the original bytes (dedupe), and the original is untouched", async () => {
    const src = withMetadata(await makeCard("image/jpeg", 700, 500));
    const r = await run(src, "image/jpeg", "image/webp");
    const { createHash } = await import("node:crypto");
    expect(r.id).toBe(createHash("sha256").update(src).digest("hex").slice(0, 16));
    // The original keeps its metadata: it is stored privately (R2), never published.
    expect(r.original).toBe(src.length);
  });
});
