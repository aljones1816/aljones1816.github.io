import { decodeNamedEntity } from "./entities.ts";

export const ESCAPABLE = "[!\"#$%&'()*+,./:;<=>?@[\\\\\\]^_`{|}~-]";
export const reEscapable = new RegExp("^" + ESCAPABLE);
export const reEntityOrEscapedChar = new RegExp("\\\\" + ESCAPABLE + "|&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});", "gi");
export const reEntityHere = /^&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/i;

export function decodeEntity(ent: string): string {
  // ent includes & and ;
  const body = ent.slice(1, -1);
  if (body[0] === "#") {
    const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || Number.isNaN(cp)) return "�";
    return String.fromCodePoint(cp);
  }
  return decodeNamedEntity(body) ?? ent;
}

/** Resolve backslash escapes and entities (CommonMark "unescapeString"). */
export function unescapeString(s: string): string {
  if (!/[\\&]/.test(s)) return s;
  return s.replace(reEntityOrEscapedChar, (m) => (m[0] === "\\" ? m[1] : decodeEntity(m)));
}

/** Normalize a link label for matching (CommonMark: case fold + collapse whitespace). */
export function normalizeLabel(label: string): string {
  return label.trim().replace(/[ \t\r\n]+/g, " ").toLowerCase().toUpperCase();
}

const URL_SAFE = /[A-Za-z0-9;/?:@&=+$,\-_.!~*'()#]/;
/** Percent-encode a URL the way markdown-it/commonmark.js (mdurl) do; keeps existing %XX. */
export function normalizeURI(uri: string): string {
  let out = "";
  for (let i = 0; i < uri.length; i++) {
    const ch = uri[i];
    if (ch === "%" && /^[0-9a-fA-F]{2}$/.test(uri.slice(i + 1, i + 3))) {
      out += uri.slice(i, i + 3);
      i += 2;
      continue;
    }
    if (URL_SAFE.test(ch)) {
      out += ch;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < uri.length) {
      const next = uri.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += encodeURIComponent(ch + uri[i + 1]);
        i++;
        continue;
      }
      out += "%EF%BF%BD";
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += "%EF%BF%BD";
      continue;
    }
    out += encodeURIComponent(ch);
  }
  return out;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));
}

/** C0 controls and DEL except tab, LF, FF, CR: never emitted (they could spell internal markers). */
const CONTROL_CHARS = /[\x00-\x08\x0B\x0E-\x1F\x7F]/g;

/** Text escaping matching hast-util-to-html (what Astro's Sätteri output uses): & and <. */
export function escapeText(s: string): string {
  return s.replace(CONTROL_CHARS, "").replace(/[&<]/g, (c) => (c === "&" ? "&amp;" : "&lt;"));
}

/** Attribute-value escaping for double-quoted attributes: & and ". */
export function escapeAttr(s: string): string {
  return s.replace(CONTROL_CHARS, "").replace(/[&"]/g, (c) => (c === "&" ? "&amp;" : "&quot;"));
}

export const reUnicodeWhitespace = /^[\t\n\f\r    -   　]/;
export const rePunctuation = /^[\p{P}\p{S}]/u;

/** Short non-cryptographic hash (FNV-1a, 32-bit, base 36), used to recognise neighbouring blocks. */
export function textHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
