/**
 * Allowlist sanitizer for raw HTML embedded in Markdown.
 *
 * It does not "clean" the input string: it tokenizes it and *rebuilds* output from the tokens.
 * Tag and attribute names in the output come only from the allowlists below; every text run
 * and attribute value is entity-decoded and then re-escaped. Unknown or dangerous elements are
 * removed (their text content is kept, except for raw-text elements such as <script> whose
 * content is dropped). Open elements are closed at the end of the fragment, so raw HTML can
 * never leak structure into the surrounding page. Comments, doctypes and processing
 * instructions are dropped.
 *
 * Safety is verified in test/sanitize.test.ts by parsing the output with a real HTML parser and
 * checking every element and attribute against the policy, for a corpus of XSS vectors and a
 * generated fuzz corpus.
 */
import { decodeEntity, escapeAttr, escapeText } from "./util.ts";

const INLINE = ["a", "abbr", "b", "bdi", "bdo", "br", "cite", "code", "data", "del", "dfn", "em", "i", "ins", "kbd", "mark", "q", "rp", "rt", "ruby", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr"];
const BLOCK = ["blockquote", "caption", "dd", "details", "div", "dl", "dt", "figcaption", "figure", "h2", "h3", "h4", "h5", "h6", "hr", "img", "li", "ol", "p", "pre", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"];
export const ALLOWED_TAGS = new Set([...INLINE, ...BLOCK]);
const VOID = new Set(["br", "hr", "img", "wbr"]);
/** Elements whose content is not text and is dropped with the element. */
const DROP_CONTENT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "template", "svg", "math", "object", "select", "option"]);

const GLOBAL_ATTRS = new Set(["title", "lang", "dir"]);
export const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href", "hreflang"]),
  img: new Set(["src", "alt", "width", "height"]),
  time: new Set(["datetime"]),
  data: new Set(["value"]),
  td: new Set(["colspan", "rowspan", "align"]),
  th: new Set(["colspan", "rowspan", "align", "scope"]),
  ol: new Set(["start", "reversed", "type"]),
  q: new Set(["cite"]),
  blockquote: new Set(["cite"]),
  del: new Set(["cite", "datetime"]),
  ins: new Set(["cite", "datetime"]),
  details: new Set(["open"]),
};
const URL_ATTRS = new Set(["href", "src", "cite"]);

/**
 * Raw-HTML policy. "default" applies to everything the studio publishes. "pages" adds the
 * attributes the hand-written site pages need, and nothing else (REVIEW_SECURITY SEC-03). That
 * is the colophon's colour swatches: `<span class="swatch" style="background:#F1EFE6">`. Each
 * value must match its pattern exactly, otherwise the attribute is removed.
 */
export type HtmlProfile = "default" | "pages";
export const PROFILE_ATTRS: Record<HtmlProfile, Record<string, Record<string, RegExp>>> = {
  default: {},
  pages: {
    span: {
      class: /^swatch$/,
      style: /^(?:background|--swatch):\s*#[0-9a-fA-F]{3,8};?$/,
    },
  },
};

/** Returns the URL if its scheme is allowed, else null. Relative URLs are allowed. */
export function safeUrl(url: string, kind: "href" | "src"): string | null {
  // Browsers ignore leading/trailing C0 controls and spaces, and strip tab/newline anywhere.
  const cleaned = url.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (!m) {
    // No scheme. Guard against "//evil" being fine (it is: protocol-relative http(s)).
    return url;
  }
  const scheme = m[1].toLowerCase();
  const allowed = kind === "href" ? ["http", "https", "mailto", "tel"] : ["http", "https"];
  return allowed.includes(scheme) ? url : null;
}

function decodeEntities(s: string): string {
  return s.replace(/&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});?/gi, (m) => {
    const withSemi = m.endsWith(";") ? m : m + ";";
    const d = decodeEntity(withSemi);
    return d === withSemi ? m : d;
  });
}

export interface SanitizeResult {
  html: string;
  removed: string[];
  /** With `slots`: how many times each slot was substituted (each must be 0 or 1). */
  slotUses?: number[];
}

/**
 * C0 controls (and DEL) other than tab, LF, FF and CR. They have no business in text or attribute
 * values, and keeping them out means no decoded value can ever spell an internal marker.
 */
const CONTROLS = /[\x00-\x08\x0B\x0E-\x1F\x7F]/g;
export const stripControls = (s: string) => s.replace(CONTROLS, "");

/**
 * Slots let a caller sanitize raw HTML interleaved with already-rendered (trusted) HTML: the caller
 * puts `${marker}${i}${marker}` in TEXT positions of the input, and the sanitizer substitutes
 * `pieces[i]` only where such a marker is found in a text run of its own output. A marker inside an
 * attribute value is never substituted (it stays inert, escaped text). The marker must be
 * unguessable (random per call) and use only characters the sanitizer passes through unchanged.
 */
export interface Slots {
  marker: string;
  pieces: string[];
}

const reAttr = /^[\s/]*([^\s"'>/=\x00-\x1f]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/;

export interface SanitizeOptions {
  slots?: Slots;
  profile?: HtmlProfile;
}

export function sanitizeHtml(input: string, opts: SanitizeOptions = {}): SanitizeResult {
  const profile = PROFILE_ATTRS[opts.profile ?? "default"] ?? {};
  const removed = new Set<string>();
  const out: string[] = [];
  const stack: string[] = [];
  const slots = opts.slots;
  const slotUses = slots ? slots.pieces.map(() => 0) : undefined;
  const slotRe = slots ? new RegExp(`${slots.marker}(\\d{1,6})${slots.marker}`, "g") : null;
  let i = 0;
  const text = (s: string) => {
    if (!s) return;
    const escaped = escapeText(stripControls(decodeEntities(s)));
    if (!slotRe) {
      out.push(escaped);
      return;
    }
    out.push(
      escaped.replace(slotRe, (m, n: string) => {
        const k = Number(n);
        if (k >= slots!.pieces.length) return m;
        slotUses![k]++;
        return slots!.pieces[k];
      }),
    );
  };
  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt === -1) {
      text(input.slice(i));
      break;
    }
    text(input.slice(i, lt));
    i = lt;
    const rest = input.slice(i);
    let m: RegExpExecArray | null;
    if (rest.startsWith("<!--")) {
      const end = /^<!-->|^<!--->/.exec(rest) ? (/^<!--->/.test(rest) ? 6 : 5) : rest.indexOf("-->", 4) === -1 ? rest.length : rest.indexOf("-->", 4) + 3;
      i += end;
      continue;
    }
    if ((m = /^<[!?][^>]*>?/.exec(rest))) {
      i += m[0].length;
      continue;
    }
    if ((m = /^<\/([A-Za-z][A-Za-z0-9-]*)[^>]*>/.exec(rest))) {
      const name = m[1].toLowerCase();
      i += m[0].length;
      if (!ALLOWED_TAGS.has(name)) continue;
      const at = stack.lastIndexOf(name);
      if (at === -1) continue; // stray end tag
      while (stack.length > at) out.push(`</${stack.pop()}>`);
      continue;
    }
    if ((m = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(rest))) {
      const name = m[1].toLowerCase();
      let j = m[0].length;
      const attrs: Array<[string, string | null]> = [];
      let closed = false;
      let selfClosing = false;
      for (;;) {
        const tail = rest.slice(j);
        const end = /^\s*(\/?)>/.exec(tail);
        if (end) {
          selfClosing = end[1] === "/";
          j += end[0].length;
          closed = true;
          break;
        }
        const am = reAttr.exec(tail);
        if (!am || am[0].length === 0) break;
        let v: string | null = am[2] ?? null;
        if (v !== null && (v[0] === '"' || v[0] === "'")) v = v.slice(1, -1);
        attrs.push([am[1].toLowerCase(), v === null ? null : stripControls(decodeEntities(v))]);
        j += am[0].length;
      }
      if (!closed) {
        // Not a well-formed tag: treat "<" as text.
        text("<");
        i += 1;
        continue;
      }
      i += j;
      if (DROP_CONTENT.has(name)) {
        removed.add(`<${name}>`);
        const close = new RegExp(`</${name}\\s*>`, "i").exec(input.slice(i));
        i = close ? i + close.index + close[0].length : input.length;
        continue;
      }
      if (!ALLOWED_TAGS.has(name)) {
        removed.add(`<${name}>`);
        continue;
      }
      let a = "";
      for (const [k, v] of attrs) {
        const extra = Object.prototype.hasOwnProperty.call(profile, name) ? profile[name][k] : undefined;
        const ok = GLOBAL_ATTRS.has(k) || ALLOWED_ATTRS[name]?.has(k) || (extra !== undefined && v !== null && extra.test(v));
        if (!ok) {
          removed.add(`${k}="…" on <${name}>`);
          continue;
        }
        let value = v;
        if (URL_ATTRS.has(k) && value !== null) {
          const safe = safeUrl(value, k === "src" ? "src" : "href");
          if (safe === null) {
            removed.add(`unsafe ${k} on <${name}>`);
            continue;
          }
          value = safe;
        }
        a += value === null ? ` ${k}` : ` ${k}="${escapeAttr(value)}"`;
      }
      if (VOID.has(name)) {
        out.push(`<${name}${a}>`);
        continue;
      }
      out.push(`<${name}${a}>`);
      if (selfClosing) out.push(`</${name}>`);
      else stack.push(name);
      continue;
    }
    text("<");
    i += 1;
  }
  while (stack.length) out.push(`</${stack.pop()}>`);
  return { html: out.join(""), removed: [...removed], slotUses };
}
