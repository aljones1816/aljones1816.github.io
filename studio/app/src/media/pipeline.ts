/**
 * Browser image pipeline, hand-written on createImageBitmap + (Offscreen)Canvas. No dependencies.
 *
 *   original file ─► sniff real type (magic bytes; SVG refused) ─► decode with EXIF orientation
 *     applied ─► resize to the derivative widths ─► re-encode ─► inspect every output (no EXIF,
 *     XMP, GPS, IPTC or comments may survive) ─► upload derivatives + the original to the studio.
 *
 * Why here and not in the Worker: Workers Free allows 10 ms CPU per request, far too little to
 * decode and resize a photo (docs/INFRA_RESEARCH.md §2.6). Re-encoding through a canvas writes
 * fresh files from pixels only, so camera and location metadata cannot carry over.
 *
 * Format choice: one format per image, all widths. WebP where the browser can encode it (Chrome,
 * Edge, Firefox): every browser the public site supports decodes WebP (Safari 14+, 2020), and it is
 * ~25–35 % smaller than JPEG at the same quality, so a JPEG fallback would only add bytes to the
 * public repository. Safari cannot encode WebP from a canvas (toBlob silently returns PNG), so on an
 * iPhone or iPad the derivatives are JPEG (or PNG for images with transparency). AVIF is not used:
 * no browser's canvas reliably encodes it, and decoding it is not universal.
 */
import { hasPrivateMetadata, inspect, looksLikeMarkup, sniff, type ImageType } from "../../../worker/src/imagemeta.ts";

/** Widths of the public derivatives. Each is made only if the original is at least that wide. */
export const WIDTHS = [640, 1024, 1600, 2400] as const;
/** The width written into the Markdown (`src`); larger ones are only in `srcset`. */
export const DEFAULT_WIDTH = 1600;
/** Largest original accepted, in bytes. */
export const MAX_ORIGINAL_BYTES = 30 * 1024 * 1024;
/** Longest side the browser is asked to decode (protects memory on phones). */
export const MAX_PIXELS = 60_000_000;
export const ACCEPTED: ImageType[] = ["image/jpeg", "image/png", "image/webp", "image/avif", "image/heic", "image/gif"];
const QUALITY = { "image/webp": 0.82, "image/jpeg": 0.86 } as Record<string, number>;

export interface Derivative {
  name: string;
  width: number;
  height: number;
  type: "image/webp" | "image/jpeg" | "image/png";
  bytes: Uint8Array;
}

export interface Processed {
  /** Content id: the first 16 hex digits of the SHA-256 of the original file. */
  id: string;
  original: { bytes: Uint8Array; type: ImageType; name: string };
  /** Display size of the original after orientation. */
  width: number;
  height: number;
  derivatives: Derivative[];
  /** The derivative the Markdown points at. */
  primary: Derivative;
}

export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaError";
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

type Canvas = OffscreenCanvas | HTMLCanvasElement;
function canvas(w: number, h: number): Canvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}
const ctx2d = (c: Canvas) => c.getContext("2d", { alpha: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

async function toBytes(c: Canvas, type: string, quality?: number): Promise<{ type: string; bytes: Uint8Array }> {
  const blob: Blob | null =
    "convertToBlob" in c ? await c.convertToBlob({ type, quality }) : await new Promise<Blob | null>((res) => (c as HTMLCanvasElement).toBlob(res, type, quality));
  if (!blob) throw new MediaError("The browser could not encode the image.");
  return { type: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

/**
 * Decode with the EXIF orientation applied. `createImageBitmap(..., {imageOrientation: "from-image"})`
 * is the spec default in current browsers; it is passed explicitly for older ones. The <img>
 * fallback (browsers without createImageBitmap for this type, e.g. HEIC outside Safari) also honours
 * orientation (`image-orientation: from-image` is the CSS default).
 */
async function decode(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  try {
    const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" } as ImageBitmapOptions);
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
  } catch {
    if (typeof document === "undefined") throw new MediaError("This browser cannot read that image.");
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await img.decode();
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
    } catch {
      throw new MediaError("This browser cannot read that image. Try exporting it as JPEG first.");
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

/** High-quality downscale: halve repeatedly, then one final step (avoids aliasing on big ratios). */
function resize(src: CanvasImageSource, sw: number, sh: number, w: number, h: number): Canvas {
  let cur: CanvasImageSource = src;
  let cw = sw;
  let ch = sh;
  while (cw / 2 >= w * 1.25 && ch / 2 >= h * 1.25) {
    const nw = Math.round(cw / 2);
    const nh = Math.round(ch / 2);
    const c = canvas(nw, nh);
    const x = ctx2d(c);
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = "high";
    x.drawImage(cur, 0, 0, nw, nh);
    cur = c as CanvasImageSource;
    cw = nw;
    ch = nh;
  }
  const out = canvas(w, h);
  const x = ctx2d(out);
  x.imageSmoothingEnabled = true;
  x.imageSmoothingQuality = "high";
  x.drawImage(cur, 0, 0, w, h);
  return out;
}

/** Does the image use transparency? Sampled on a small copy (cheap). */
function hasAlpha(src: CanvasImageSource, w: number, h: number): boolean {
  const sw = Math.min(64, w);
  const sh = Math.max(1, Math.round((h * sw) / w));
  const c = canvas(sw, sh);
  const x = ctx2d(c);
  x.drawImage(src, 0, 0, sw, sh);
  const d = x.getImageData(0, 0, sw, sh).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

let webpSupport: Promise<boolean> | undefined;
/** Can this browser's canvas encode WebP? (Safari returns PNG instead; check the actual output.) */
export function canEncodeWebp(): Promise<boolean> {
  webpSupport ??= (async () => {
    // An OffscreenCanvas without a context cannot encode at all: draw a pixel first.
    const c = canvas(2, 2);
    const x = ctx2d(c);
    x.fillStyle = "#808080";
    x.fillRect(0, 0, 2, 2);
    const r = await toBytes(c, "image/webp", 0.8);
    return r.type === "image/webp" && sniff(r.bytes) === "image/webp";
  })().catch(() => false);
  return webpSupport;
}

export interface ProcessOptions {
  /** Force an output format (tests); default: WebP when encodable, else JPEG/PNG. */
  format?: "image/webp" | "image/jpeg";
  widths?: readonly number[];
  onProgress?: (done: number, total: number) => void;
}

/** Validate the file type from its bytes (never trust the name or the browser's MIME type). */
export function checkOriginal(bytes: Uint8Array): ImageType {
  if (bytes.byteLength > MAX_ORIGINAL_BYTES) throw new MediaError(`That file is ${(bytes.byteLength / 1048576).toFixed(0)} MB; the limit is ${MAX_ORIGINAL_BYTES / 1048576} MB.`);
  if (looksLikeMarkup(bytes)) throw new MediaError("SVG and other markup files cannot be uploaded: they can carry scripts. Export the drawing as PNG.");
  const type = sniff(bytes);
  if (!type || !ACCEPTED.includes(type)) throw new MediaError("That file is not a JPEG, PNG, WebP, AVIF, HEIC or GIF image.");
  return type;
}

export async function processImage(file: Blob & { name?: string }, opts: ProcessOptions = {}): Promise<Processed> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = checkOriginal(bytes);
  const id = (await sha256Hex(bytes)).slice(0, 16);
  const img = await decode(new Blob([bytes as BlobPart], { type }));
  try {
    const { width, height } = img;
    if (!width || !height) throw new MediaError("The image has no pixels.");
    if (width * height > MAX_PIXELS) throw new MediaError(`The image is ${width}×${height}; the limit is ${Math.round(MAX_PIXELS / 1e6)} megapixels.`);
    const alpha = hasAlpha(img.source, width, height);
    const format: Derivative["type"] = opts.format ?? ((await canEncodeWebp()) ? "image/webp" : alpha ? "image/png" : "image/jpeg");
    const steps = opts.widths ?? WIDTHS;
    // Every step narrower than the original, plus the original width itself when it is within range
    // (a 1200 px photo gives 640, 1024 and 1200). Never upscaled.
    const widths = steps.filter((w) => w < width);
    if (width <= Math.max(...steps)) widths.push(width);
    const derivatives: Derivative[] = [];
    for (const w of widths) {
      const h = Math.max(1, Math.round((height * w) / width));
      let c = resize(img.source, width, height, w, h);
      if (format === "image/jpeg" && alpha) {
        // JPEG has no alpha: flatten onto the site's paper colour rather than black.
        const flat = canvas(w, h);
        const x = ctx2d(flat);
        x.fillStyle = "#f1efe6";
        x.fillRect(0, 0, w, h);
        x.drawImage(c as CanvasImageSource, 0, 0);
        c = flat;
      }
      const enc = await toBytes(c, format, QUALITY[format]);
      if (enc.type !== format) throw new MediaError(`This browser cannot encode ${format}.`);
      derivatives.push(finish(enc, w, h));
      opts.onProgress?.(derivatives.length, widths.length);
    }
    const primary = [...derivatives].reverse().find((d) => d.width <= DEFAULT_WIDTH) ?? derivatives[0];
    return { id, original: { bytes, type, name: file.name ?? "image" }, width, height, derivatives, primary };
  } finally {
    img.close();
  }
}

const EXT: Record<string, string> = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };

function finish(enc: { type: string; bytes: Uint8Array }, w: number, h: number): Derivative {
  const report = inspect(enc.bytes);
  // Defence in depth: a canvas never writes camera metadata, but nothing private leaves the browser
  // on the strength of that assumption.
  if (hasPrivateMetadata(report) || report.malformed) throw new MediaError("The re-encoded image still carried metadata; it was not uploaded.");
  if (report.width !== w || report.height !== h) throw new MediaError("The re-encoded image has an unexpected size.");
  return { name: `${w}.${EXT[enc.type]}`, width: w, height: h, type: enc.type as Derivative["type"], bytes: enc.bytes };
}
