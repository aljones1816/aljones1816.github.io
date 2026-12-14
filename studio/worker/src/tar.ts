/** Minimal ustar writer (regular files only) for the Markdown archive export. */

const enc = new TextEncoder();

function header(name: string, size: number, mtime: number): Uint8Array {
  const h = new Uint8Array(512);
  const put = (s: string, off: number, len: number) => h.set(enc.encode(s).subarray(0, len), off);
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  let prefix = "";
  let base = name;
  if (enc.encode(name).length > 100) {
    const i = name.lastIndexOf("/", 154);
    prefix = name.slice(0, i);
    base = name.slice(i + 1);
  }
  put(base, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(mtime, 12), 136, 12);
  h.fill(0x20, 148, 156); // checksum placeholder: spaces
  put("0", 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

export function tar(files: { name: string; content: string }[], mtime = Math.floor(Date.now() / 1000)): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const f of files) {
    const body = enc.encode(f.content);
    const pad = (512 - (body.length % 512)) % 512;
    parts.push(header(f.name, body.length, mtime), body, new Uint8Array(pad));
    total += 512 + body.length + pad;
  }
  parts.push(new Uint8Array(1024));
  total += 1024;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
