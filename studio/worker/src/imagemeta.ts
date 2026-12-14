/**
 * Image container inspection, written for this project (no dependencies): sniff the real type from
 * magic bytes, read the pixel size, and find every metadata block that could carry private data
 * (EXIF and its GPS IFD, XMP, IPTC/Photoshop, comments, text chunks).
 *
 * Used in three places with the same code:
 *   - the browser pipeline (app/src/media/pipeline.ts) checks every derivative before upload;
 *   - the Worker refuses an upload whose bytes are not the declared image type, and refuses a
 *     public derivative that still carries metadata (src/media.ts);
 *   - the tests parse pipeline output with it (and independently by brute-force byte search).
 *
 * Strict for public derivatives (REVIEW_SECURITY SEC-06). The container must end exactly where
 * its own structure says it ends: nothing may follow PNG IEND, JPEG EOI or the RIFF size. Every
 * block must be on an allowlist of blocks that carry pixels or colour data. Anything else, even a
 * harmless-looking private chunk, is listed in `unknown`, and `hasPrivateMetadata` treats it as
 * metadata. This stops a "stripped" derivative from smuggling an EXIF/GPS block after the image or
 * in a private chunk.
 *
 * Cost: one pass over segment and chunk headers. The JPEG entropy-coded data is scanned byte by
 * byte for the next marker. Pixels are never decoded, so the cost is linear in the file size and
 * stays far inside the Worker's 10 ms CPU budget for derivative sizes.
 */

export type ImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/avif" | "image/heic";

export interface MetaReport {
  type: ImageType | null;
  width: number | null;
  height: number | null;
  /** EXIF block present (JPEG APP1 "Exif", PNG eXIf, WebP EXIF). */
  exif: boolean;
  /** EXIF contains a GPS IFD pointer (tag 0x8825), or XMP mentions exif:GPS*. */
  gps: boolean;
  /** EXIF orientation (1–8) when present. */
  orientation: number | null;
  xmp: boolean;
  /** IPTC / Photoshop resources (JPEG APP13). */
  iptc: boolean;
  /** JPEG COM segments, PNG tEXt/zTXt/iTXt chunks. */
  comment: boolean;
  /** An embedded colour profile. Not private; reported for completeness. */
  icc: boolean;
  /** Every segment or chunk seen, in order (for diagnostics and tests). */
  blocks: string[];
  /** Blocks not on the public-derivative allowlist (private or unknown chunks/segments). */
  unknown: string[];
  /** Bytes after the container's end (PNG IEND, JPEG EOI, RIFF size). Also sets `malformed`. */
  trailing: boolean;
  /** The container could not be walked to its end (truncated, trailing bytes or malformed). */
  malformed: boolean;
}

/** PNG chunks a public derivative may carry: pixels, palette, transparency and colour data. */
export const PNG_ALLOWED = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "pHYs"]);
/** WebP chunks a public derivative may carry. */
export const WEBP_ALLOWED = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
/** JPEG segments a public derivative may carry (APP0 JFIF, APP2 ICC and APP14 Adobe are named). */
const JPEG_ALLOWED = new Set(["APP0", "APP2:ICC", "APP14", "DQT", "DHT", "DRI", "DNL", "SOF", "SOS", "EOI"]);
/** JPEG metadata segments reported through their own flags (exif, xmp, iptc, comment). */
const JPEG_FLAGGED = new Set(["APP1:Exif", "APP1:XMP", "APP1:XMPext", "APP13", "COM"]);

const ascii = (b: Uint8Array, at: number, n: number) => {
  let s = "";
  for (let i = 0; i < n && at + i < b.length; i++) s += String.fromCharCode(b[at + i]);
  return s;
};
const u16be = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32be = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const u32le = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + ((b[at + 3] << 24) >>> 0);

/** The real type from magic bytes, or null. SVG/XML/HTML is never an image here. */
export function sniff(b: Uint8Array): ImageType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "image/webp";
  if (b.length >= 6 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return "image/gif";
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") {
    const brands = [ascii(b, 8, 4)];
    const size = Math.min(u32be(b, 0), b.length, 64);
    for (let at = 16; at + 4 <= size; at += 4) brands.push(ascii(b, at, 4));
    if (brands.some((x) => x === "avif" || x === "avis")) return "image/avif";
    if (brands.some((x) => ["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1"].includes(x))) return "image/heic";
  }
  return null;
}

/** Does this look like SVG / XML / HTML (text markup)? Used to give a clear refusal. */
export function looksLikeMarkup(b: Uint8Array): boolean {
  let i = 0;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3;
  while (i < b.length && i < 512 && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) i++;
  const head = ascii(b, i, 256).toLowerCase();
  return head.startsWith("<") && /<(\?xml|svg|!doctype|html|!--)/.test(head);
}

function emptyReport(type: ImageType | null): MetaReport {
  return { type, width: null, height: null, exif: false, gps: false, orientation: null, xmp: false, iptc: false, comment: false, icc: false, blocks: [], unknown: [], trailing: false, malformed: false };
}

/** Read a TIFF (EXIF) structure: GPS IFD pointer and orientation in IFD0. */
function readTiff(b: Uint8Array, start: number, end: number, r: MetaReport) {
  if (end - start < 8) return;
  const le = ascii(b, start, 2) === "II";
  if (!le && ascii(b, start, 2) !== "MM") return;
  const u16 = (at: number) => (le ? b[at] | (b[at + 1] << 8) : u16be(b, at));
  const u32 = (at: number) => (le ? u32le(b, at) : u32be(b, at));
  const ifd0 = start + u32(start + 4);
  if (ifd0 + 2 > end) return;
  const n = u16(ifd0);
  for (let i = 0; i < n; i++) {
    const e = ifd0 + 2 + i * 12;
    if (e + 12 > end) break;
    const tag = u16(e);
    if (tag === 0x8825) r.gps = true;
    if (tag === 0x0112) r.orientation = u16(e + 8);
  }
}

function jpegName(marker: number): string {
  if (marker >= 0xe0 && marker <= 0xef) return `APP${marker - 0xe0}`;
  if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return "SOF";
  const named: Record<number, string> = { 0xc4: "DHT", 0xdb: "DQT", 0xdd: "DRI", 0xdc: "DNL", 0xda: "SOS", 0xfe: "COM" };
  return named[marker] ?? `M${marker.toString(16).toUpperCase()}`;
}

function jpeg(b: Uint8Array, r: MetaReport) {
  let at = 2;
  while (at + 2 <= b.length) {
    if (b[at] !== 0xff) {
      r.malformed = true;
      return;
    }
    const marker = b[at + 1];
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker === 0xd9) {
      r.blocks.push("EOI");
      if (at + 2 !== b.length) r.trailing = r.malformed = true;
      return;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // A second SOI, TEM or a stray RST outside entropy data: not something an encoder writes.
      r.unknown.push(`M${marker.toString(16).toUpperCase()}`);
      at += 2;
      continue;
    }
    if (at + 4 > b.length) break;
    const len = u16be(b, at + 2);
    const body = at + 4;
    const end = at + 2 + len;
    if (len < 2 || end > b.length) {
      r.malformed = true;
      return;
    }
    let name = jpegName(marker);
    if (marker === 0xe1 && ascii(b, body, 6) === "Exif\u0000\u0000") {
      r.exif = true;
      name = "APP1:Exif";
      readTiff(b, body + 6, end, r);
    } else if (marker === 0xe1 && ascii(b, body, 28) === "http://ns.adobe.com/xap/1.0/") {
      r.xmp = true;
      name = "APP1:XMP";
      if (/exif:GPS|GPSLatitude|GPSLongitude/.test(ascii(b, body, end - body))) r.gps = true;
    } else if (marker === 0xe1 && ascii(b, body, 34) === "http://ns.adobe.com/xmp/extension/") {
      r.xmp = true;
      name = "APP1:XMPext";
    } else if (marker === 0xed) {
      r.iptc = true;
      name = "APP13";
    } else if (marker === 0xe2 && ascii(b, body, 12) === "ICC_PROFILE\u0000") {
      r.icc = true;
      name = "APP2:ICC";
    } else if (marker === 0xfe) r.comment = true;
    r.blocks.push(name);
    if (!JPEG_ALLOWED.has(name) && !JPEG_FLAGGED.has(name)) r.unknown.push(name);
    if (name === "SOF" && len >= 7) {
      r.height = u16be(b, body + 1);
      r.width = u16be(b, body + 3);
    }
    at = end;
    if (marker === 0xda) {
      // Entropy-coded data: skip to the next real marker (FF00 is a stuffed byte, FFD0-D7 restarts).
      while (at + 1 < b.length) {
        if (b[at] === 0xff) {
          const m = b[at + 1];
          if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
            at += 2;
            continue;
          }
          if (m !== 0xff) break;
        }
        at++;
      }
      if (at + 1 >= b.length) break;
    }
  }
  r.malformed = true;
}

function png(b: Uint8Array, r: MetaReport) {
  let at = 8;
  while (at + 8 <= b.length) {
    const len = u32be(b, at);
    const type = ascii(b, at + 4, 4);
    const body = at + 8;
    if (body + len + 4 > b.length) {
      r.malformed = true;
      return;
    }
    r.blocks.push(type);
    const known = type === "eXIf" || type === "tEXt" || type === "zTXt" || type === "iTXt";
    if (!PNG_ALLOWED.has(type) && !known) r.unknown.push(type);
    if (type === "IHDR") {
      r.width = u32be(b, body);
      r.height = u32be(b, body + 4);
    } else if (type === "eXIf") {
      r.exif = true;
      readTiff(b, body, body + len, r);
    } else if (type === "iCCP") r.icc = true;
    else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const text = ascii(b, body, Math.min(len, 4096));
      if (text.startsWith("XML:com.adobe.xmp")) {
        r.xmp = true;
        if (/exif:GPS|GPSLatitude/.test(ascii(b, body, len))) r.gps = true;
      } else r.comment = true;
    } else if (type === "IEND") {
      if (body + len + 4 !== b.length) r.trailing = r.malformed = true;
      return;
    }
    at = body + len + 4;
  }
  r.malformed = true;
}

function webp(b: Uint8Array, r: MetaReport) {
  const declared = 8 + u32le(b, 4);
  if (declared < b.length) r.trailing = r.malformed = true;
  const riffEnd = Math.min(b.length, declared);
  let at = 12;
  while (at + 8 <= riffEnd) {
    const type = ascii(b, at, 4);
    const len = u32le(b, at + 4);
    const body = at + 8;
    if (body + len > riffEnd) {
      r.malformed = true;
      return;
    }
    r.blocks.push(type.trim());
    if (!WEBP_ALLOWED.has(type) && type !== "EXIF" && type !== "XMP ") r.unknown.push(type.trim());
    if (type === "VP8X") {
      r.width = 1 + (b[body + 4] | (b[body + 5] << 8) | (b[body + 6] << 16));
      r.height = 1 + (b[body + 7] | (b[body + 8] << 8) | (b[body + 9] << 16));
    } else if (type === "VP8 " && r.width === null) {
      r.width = (b[body + 6] | (b[body + 7] << 8)) & 0x3fff;
      r.height = (b[body + 8] | (b[body + 9] << 8)) & 0x3fff;
    } else if (type === "VP8L" && r.width === null) {
      const bits = u32le(b, body + 1);
      r.width = (bits & 0x3fff) + 1;
      r.height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (type === "EXIF") {
      r.exif = true;
      const off = ascii(b, body, 6) === "Exif\u0000\u0000" ? 6 : 0;
      readTiff(b, body + off, body + len, r);
    } else if (type === "XMP ") {
      r.xmp = true;
      if (/exif:GPS|GPSLatitude/.test(ascii(b, body, len))) r.gps = true;
    } else if (type === "ICCP") r.icc = true;
    at = body + len + (len & 1);
  }
  if (at !== riffEnd || riffEnd !== declared) r.malformed = true;
}

/** Walk the container and report its size and every metadata block. */
export function inspect(bytes: Uint8Array): MetaReport {
  const type = sniff(bytes);
  const r = emptyReport(type);
  if (type === "image/jpeg") jpeg(bytes, r);
  else if (type === "image/png") png(bytes, r);
  else if (type === "image/webp") webp(bytes, r);
  return r;
}

/**
 * True when the bytes carry anything that could identify a place, a person or a device, or any
 * block or trailing data the strict walk does not recognise (which could hide such data).
 */
export function hasPrivateMetadata(r: MetaReport): boolean {
  return r.exif || r.gps || r.xmp || r.iptc || r.comment || r.unknown.length > 0 || r.trailing;
}
