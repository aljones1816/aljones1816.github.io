/**
 * Media library API against real local D1 and R2 (miniflare): registration and dedupe, upload
 * checks (declared size and type, magic bytes, SVG refusal, metadata in public derivatives, pixel
 * size), serving with private cache headers behind authentication, usage and safe delete.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.ts";
import { exifWithGps, png, testImage, type TestImage } from "./images.ts";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h?.dispose();
});
beforeEach(async () => {
  await h.reset();
});

function register(img: TestImage, extra: Record<string, unknown> = {}) {
  return h.call("POST", "/api/media", { id: img.id, originalName: "IMG_0001.png", originalType: "image/png", originalBytes: img.original.byteLength, width: 1031, height: 40, alt: "", files: img.files.map((f) => ({ name: f.name, width: f.width, height: f.height, type: f.type, bytes: f.bytes.byteLength })), ...extra });
}
async function uploadAll(img: TestImage) {
  expect((await register(img)).status).toBe(201);
  for (const f of img.files) expect((await h.put(`/api/media/${img.id}/files/${f.name}`, f.bytes, f.type)).status).toBe(200);
  const r = await h.put(`/api/media/${img.id}/files/orig`, img.original, "image/png");
  expect(r.status).toBe(200);
  return r.body.media;
}

describe("upload", () => {
  it("registers, stores every file, and becomes ready; registering again is idempotent", async () => {
    const img = testImage([640, 1024]);
    const r = await register(img, { alt: "A granite ledge" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: img.id, status: "uploading", alt: "A granite ledge", markdownUrl: `/media/${img.id}/1024.png` });
    const again = await register(img);
    expect(again.status).toBe(200);
    expect(again.body.alt).toBe("A granite ledge");
    for (const f of img.files) expect((await h.put(`/api/media/${img.id}/files/${f.name}`, f.bytes, f.type)).body.media.status).toBe("uploading");
    const done = await h.put(`/api/media/${img.id}/files/orig`, img.original, "image/png");
    expect(done.body.media.status).toBe("ready");
    // A retried upload of a stored file is accepted and changes nothing.
    const retry = await h.put(`/api/media/${img.id}/files/640.png`, img.files[0].bytes, "image/png");
    expect(retry.status).toBe(200);
    expect(retry.body.stored).toBe(false);
    expect((await h.env.MEDIA.get(`media/${img.id}/orig`))!.size).toBe(img.original.byteLength);
  });

  it("refuses SVG at registration and at upload, even disguised as PNG", async () => {
    const img = testImage([640]);
    expect((await register(img, { originalType: "image/svg+xml" })).status).toBe(415);
    expect((await register(img)).status).toBe(201);
    const svg = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const padded = new Uint8Array(img.original.byteLength);
    padded.set(svg);
    const r = await h.put(`/api/media/${img.id}/files/orig`, padded, "image/png");
    expect(r.status).toBe(415);
    expect(r.body.message).toMatch(/SVG/);
  });

  it("checks magic bytes, declared size, content type and pixel size", async () => {
    const img = testImage([640]);
    await register(img);
    const f = img.files[0];
    const jpegHeader = new Uint8Array(f.bytes.byteLength);
    jpegHeader.set([0xff, 0xd8, 0xff, 0xe0]);
    expect((await h.put(`/api/media/${img.id}/files/640.png`, jpegHeader, "image/png")).status).toBe(415);
    expect((await h.put(`/api/media/${img.id}/files/640.png`, f.bytes, "image/jpeg")).status).toBe(415);
    expect((await h.put(`/api/media/${img.id}/files/640.png`, f.bytes.slice(0, 100), "image/png")).status).toBe(400);
    // A derivative whose pixels are not the registered size (registered 640×31, file is 640×30).
    const reg2 = testImage([640], { seed: 77 });
    await register({ ...reg2, files: [{ ...reg2.files[0], height: 31 }] });
    const dims = await h.put(`/api/media/${reg2.id}/files/640.png`, reg2.files[0].bytes, "image/png");
    expect(dims.status).toBe(422);
    expect(dims.body.message).toMatch(/640×30/);
    expect((await h.put(`/api/media/${img.id}/files/9999.png`, f.bytes, "image/png")).status).toBe(404);
    expect((await h.put(`/api/media/${img.id}/files/..%2Forig`, f.bytes, "image/png")).status).toBe(404);
  });

  it("refuses a public derivative that still carries EXIF/GPS, XMP or text metadata", async () => {
    for (const extra of [[["eXIf", exifWithGps()]], [["tEXt", Buffer.from("Comment\u0000shot at home")]], [["iTXt", Buffer.from("XML:com.adobe.xmp\u0000\u0000\u0000\u0000\u0000<x:xmpmeta><exif:GPSLatitude>44</exif:GPSLatitude></x:xmpmeta>")]]] as [string, Buffer][][]) {
      const bytes = png(640, 30, { extra });
      const img = testImage([640]);
      img.files[0].bytes = bytes;
      await register(img);
      const r = await h.put(`/api/media/${img.id}/files/640.png`, bytes, "image/png");
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error).toBe("metadata_present");
      await h.reset();
    }
  });

  it("refuses a derivative with EXIF after IEND or in a private chunk (SEC-06)", async () => {
    const base = png(640, 30);
    const trailing = new Uint8Array(Buffer.concat([Buffer.from(base), exifWithGps()]));
    const priv = png(640, 30, { extra: [["prVt", exifWithGps()]] });
    for (const bytes of [trailing, priv]) {
      const img = testImage([640]);
      img.files[0].bytes = bytes;
      await register(img);
      const r = await h.put(`/api/media/${img.id}/files/640.png`, bytes, "image/png");
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error).toBe("metadata_present");
      await h.reset();
    }
  });

  it("validates registration fields", async () => {
    const img = testImage([640]);
    expect((await register(img, { id: "NOT-HEX" })).status).toBe(400);
    expect((await register(img, { files: [] })).status).toBe(400);
    expect((await register(img, { files: [{ name: "640.webp", width: 640, height: 30, type: "image/png", bytes: 10 }] })).status).toBe(400);
    expect((await register(img, { originalBytes: 40 * 1024 * 1024 })).status).toBe(400);
    expect((await register(img, { surprise: 1 })).status).toBe(400);
  });
});

describe("serving draft media", () => {
  it("serves bytes only to the signed-in author, with private, non-sniffable headers", async () => {
    const img = testImage([640]);
    await uploadAll(img);
    const r = await h.call("GET", `/api/media/${img.id}/files/640.png`);
    expect(r.status).toBe(200);
    expect(r.res.headers.get("Content-Type")).toBe("image/png");
    expect(r.res.headers.get("Cache-Control")).toBe("private, max-age=86400");
    expect(r.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.res.headers.get("Content-Security-Policy")).toContain("sandbox");
    const bytes = new Uint8Array(await r.res.arrayBuffer());
    expect(Buffer.from(bytes).equals(Buffer.from(img.files[0].bytes))).toBe(true);
    // Conditional request.
    const etag = r.res.headers.get("ETag")!;
    expect((await h.call("GET", `/api/media/${img.id}/files/640.png`, undefined, { "If-None-Match": etag })).status).toBe(304);
    // The original downloads as an attachment.
    expect((await h.call("GET", `/api/media/${img.id}/files/orig`)).res.headers.get("Content-Disposition")).toMatch(/^attachment/);
    // No session: 401, whatever the URL.
    const anon = await h.call("GET", `/api/media/${img.id}/files/640.png`, undefined, { "X-Studio-Dev-Token": "wrong-token-wrong-token-wrong" });
    expect(anon.status).toBe(401);
    // Unknown names never reach R2 keys.
    expect((await h.call("GET", `/api/media/${img.id}/files/x.svg`)).status).toBe(404);
  });
});

describe("library, usage and safe delete", () => {
  it("lists usage from documents and warns before deleting media a draft uses", async () => {
    const img = testImage([640]);
    await uploadAll(img);
    const src = `---\ntitle: "With image"\ndescription: "d"\ndate: 2026-12-14\n---\n\n:::figure\n![Ledge](/media/${img.id}/640.png)\n:::\n`;
    expect((await h.call("POST", "/api/documents", { id: "doc1", collection: "notes", slug: "with-image", source: src })).status).toBe(201);
    const list = (await h.call("GET", "/api/media")).body;
    expect(list).toHaveLength(1);
    expect(list[0].usage).toEqual([{ id: "doc1", collection: "notes", slug: "with-image", title: "With image", draft: true, published: false }]);
    const del = await h.call("DELETE", `/api/media/${img.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toBe("media_in_use");
    expect(del.body.usage).toHaveLength(1);
    const forced = await h.call("DELETE", `/api/media/${img.id}?force=1`);
    expect(forced.status).toBe(200);
    expect(await h.env.MEDIA.get(`media/${img.id}/orig`)).toBeNull();
    expect((await h.call("GET", `/api/media/${img.id}`)).status).toBe(404);
  });

  it("refuses to delete media that a published copy uses", async () => {
    const img = testImage([640]);
    await uploadAll(img);
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes", slug: "p", source: `---\ntitle: "P"\n---\n\n![x](/media/${img.id}/640.png)\n` });
    await h.db.prepare("UPDATE documents SET published_media = ? WHERE id = 'doc1'").bind(JSON.stringify([img.id])).run();
    const r = await h.call("DELETE", `/api/media/${img.id}?force=1`);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("media_published");
  });

  it("edits alt text, caption and credit", async () => {
    const img = testImage([640]);
    await uploadAll(img);
    const r = await h.call("PATCH", `/api/media/${img.id}`, { alt: "  Granite ledge at low tide ", caption: "Schoodic", credit: "Alan Jones" });
    expect(r.body).toMatchObject({ alt: "Granite ledge at low tide", caption: "Schoodic", credit: "Alan Jones" });
    expect((await h.call("PATCH", `/api/media/${img.id}`, { alt: "x".repeat(2000) })).status).toBe(400);
  });
});
