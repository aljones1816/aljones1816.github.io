/**
 * Upload one image to the studio Worker: process it in the browser (pipeline.ts), register it,
 * then PUT the private original and each public derivative. Every step is idempotent on the
 * content id, so a retry after a dropped connection resumes instead of duplicating: the record
 * answers with what is already stored and only the missing files are sent.
 */
import type { MediaItem, MediaMeta, UploadProgress } from "../api/types.ts";
import { processImage, type Processed } from "./pipeline.ts";

export interface UploadTransport {
  /** POST /api/media (JSON). */
  register(body: Record<string, unknown>): Promise<MediaItem>;
  /** PUT /api/media/:id/files/:name (raw bytes). */
  put(id: string, name: string, bytes: Uint8Array, type: string): Promise<MediaItem>;
}

export async function uploadImage(file: Blob & { name?: string }, meta: MediaMeta, t: UploadTransport, onProgress?: (p: UploadProgress) => void, process: (f: Blob & { name?: string }) => Promise<Processed> = (f) => processImage(f, { onProgress: (d, n) => onProgress?.({ phase: "process", fraction: d / n }) })): Promise<MediaItem> {
  onProgress?.({ phase: "process", fraction: 0 });
  const p = await process(file);
  let item = await t.register({
    id: p.id,
    originalName: p.original.name.slice(0, 200),
    originalType: p.original.type,
    originalBytes: p.original.bytes.byteLength,
    width: p.width,
    height: p.height,
    files: p.derivatives.map((d) => ({ name: d.name, width: d.width, height: d.height, type: d.type, bytes: d.bytes.byteLength })),
    ...meta,
  });
  if (item.status === "ready") return item; // the same image was uploaded before
  // Derivatives first (the editor can show the image as soon as they land), the original last.
  const jobs: { name: string; bytes: Uint8Array; type: string }[] = [...p.derivatives.map((d) => ({ name: d.name, bytes: d.bytes, type: d.type })), { name: "orig", bytes: p.original.bytes, type: p.original.type }];
  const total = jobs.reduce((n, j) => n + j.bytes.byteLength, 0);
  let sent = 0;
  onProgress?.({ phase: "upload", fraction: 0 });
  for (const j of jobs) {
    const done = j.name === "orig" ? false : item.files.find((f) => f.name === j.name)?.uploaded;
    if (!done) item = await t.put(p.id, j.name, j.bytes, j.type);
    sent += j.bytes.byteLength;
    onProgress?.({ phase: "upload", fraction: sent / total });
  }
  return item;
}

/** `/media/<id>/<name>` in Markdown → the URL the studio serves it from (authenticated). */
export function studioMediaUrl(base: string, id: string, name: string): string {
  return `${base}/api/media/${id}/files/${encodeURIComponent(name)}`;
}
