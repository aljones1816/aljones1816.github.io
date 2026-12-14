/**
 * Frontmatter: split, parse (a documented YAML subset) and update in place.
 *
 * The raw frontmatter text is the source of truth and is preserved byte-for-byte; the parsed
 * object is a read view. Edits made in the inspector are applied with `setFrontmatterField`,
 * which rewrites only the affected key's lines.
 *
 * Supported subset (everything Survey Studio writes, and everything in src/content today for
 * notes / workbench / projects): top-level `key: value` pairs; plain, "double" and 'single'
 * quoted scalars; numbers, booleans, null; ISO dates (kept as strings); flow sequences
 * `[a, "b"]`; block sequences of scalars; block sequences of flat mappings (`- label: x`);
 * one level of nested mapping; `|` and `>` block scalars; `#` comments. Anything else is
 * reported as an error and the document stays editable in source mode.
 */

export interface Frontmatter {
  raw: string | null; // text between the --- fences (no fences), or null if absent
  body: string;
  /** Number of lines before the body (fences included), for mapping body lines to file lines. */
  bodyLineOffset: number;
}

export function splitFrontmatter(source: string): Frontmatter {
  const src = source.replace(/\r\n?/g, "\n");
  const m = /^---[ \t]*\n([\s\S]*?\n)?---[ \t]*(?:\n|$)/.exec(src);
  if (!m) return { raw: null, body: src, bodyLineOffset: 0 };
  const raw = (m[1] ?? "").replace(/\n$/, "");
  return { raw, body: src.slice(m[0].length), bodyLineOffset: (m[0].match(/\n/g) ?? []).length };
}

export function joinFrontmatter(raw: string | null, body: string): string {
  if (raw === null) return body;
  return `---\n${raw}${raw ? "\n" : ""}---\n${body}`;
}

export type YamlValue = string | number | boolean | null | YamlValue[] | { [k: string]: YamlValue };

export function parseFrontmatter(raw: string): { data: Record<string, YamlValue>; errors: string[] } {
  const errors: string[] = [];
  const data: Record<string, YamlValue> = {};
  const lines = raw.split("\n");
  let i = 0;
  const indentOf = (l: string) => /^ */.exec(l)![0].length;
  const isBlank = (l: string) => /^\s*(#.*)?$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    const km = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
    if (!km) {
      errors.push(`line ${i + 1}: expected "key: value"`);
      i++;
      continue;
    }
    const key = km[1];
    const rest = stripComment(km[2] ?? "");
    i++;
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const block: string[] = [];
      while (i < lines.length && (lines[i].trim() === "" || indentOf(lines[i]) > 0)) block.push(lines[i++]);
      const ind = Math.min(...block.filter((l) => l.trim()).map(indentOf));
      const body = block.map((l) => l.slice(ind));
      let v = rest[0] === "|" ? body.join("\n") : body.join(" ").replace(/\s+/g, " ");
      v = v.replace(/\n+$/, "");
      data[key] = rest.endsWith("-") ? v : v + "\n";
      continue;
    }
    if (rest !== "") {
      try {
        data[key] = scalarOrFlow(rest);
      } catch (e) {
        errors.push(`line ${i}: ${(e as Error).message}`);
      }
      continue;
    }
    // nested block: sequence or mapping
    const block: string[] = [];
    while (i < lines.length && (isBlank(lines[i]) || indentOf(lines[i]) > 0 || /^-[ \t]/.test(lines[i]))) {
      if (/^-[ \t]/.test(lines[i]) && indentOf(lines[i]) === 0 && block.length === 0 && false) break;
      block.push(lines[i++]);
    }
    const content = block.filter((l) => !isBlank(l));
    if (!content.length) {
      data[key] = null;
      continue;
    }
    if (/^\s*-(?:[ \t]|$)/.test(content[0])) {
      const items: YamlValue[] = [];
      let cur: Record<string, YamlValue> | null = null;
      const base = indentOf(content[0]);
      for (const l of content) {
        const im = /^(\s*)-(?:[ \t]+(.*))?$/.exec(l);
        if (im && im[1].length === base) {
          const v = stripComment(im[2] ?? "");
          const kv = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(v);
          if (kv) {
            cur = { [kv[1]]: kv[2] ? scalarOrFlowSafe(stripComment(kv[2]), errors) : null };
            items.push(cur);
          } else {
            cur = null;
            items.push(v === "" ? null : scalarOrFlowSafe(v, errors));
          }
        } else {
          const kv = /^\s+([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(l);
          if (kv && cur) cur[kv[1]] = kv[2] ? scalarOrFlowSafe(stripComment(kv[2]), errors) : null;
          else errors.push(`"${key}": unsupported nested structure`);
        }
      }
      data[key] = items;
    } else {
      const obj: Record<string, YamlValue> = {};
      for (const l of content) {
        const kv = /^\s+([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(l);
        if (kv) obj[kv[1]] = kv[2] ? scalarOrFlowSafe(stripComment(kv[2]), errors) : null;
        else errors.push(`"${key}": unsupported nested structure`);
      }
      data[key] = obj;
    }
  }
  return { data, errors };
}

function stripComment(s: string): string {
  // remove " #..." outside quotes
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s.trim();
}

function scalarOrFlowSafe(s: string, errors: string[]): YamlValue {
  try {
    return scalarOrFlow(s);
  } catch (e) {
    errors.push((e as Error).message);
    return s;
  }
}

function scalarOrFlow(s: string): YamlValue {
  s = s.trim();
  if (s.startsWith("[")) {
    if (!s.endsWith("]")) throw new Error("unterminated flow sequence");
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let cur = "";
    let q: string | null = null;
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (q) {
        cur += c;
        if (c === "\\" && q === '"') cur += inner[++i];
        else if (c === q) q = null;
      } else if (c === '"' || c === "'") {
        q = c;
        cur += c;
      } else if (c === ",") {
        items.push(cur.trim());
        cur = "";
      } else if (c === "[" || c === "{") throw new Error("nested flow collections are not supported");
      else cur += c;
    }
    if (q) throw new Error("unterminated quoted string");
    items.push(cur.trim());
    return items.map((x) => scalar(x));
  }
  if (s.startsWith("{")) throw new Error("flow mappings are not supported");
  return scalar(s);
}

function scalar(s: string): YamlValue {
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error("unterminated double-quoted string");
    return JSON.parse(s.replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1").replace(/\\'/g, "'"));
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error("unterminated single-quoted string");
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^(?:true|True|TRUE)$/.test(s)) return true;
  if (/^(?:false|False|FALSE)$/.test(s)) return false;
  if (/^(?:null|Null|NULL|~)$/.test(s) || s === "") return null;
  if (/^[-+]?\d+$/.test(s)) return parseInt(s, 10);
  if (/^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) return parseFloat(s);
  if (/^[&*!%@`|>]/.test(s)) throw new Error(`unsupported YAML syntax: ${s}`);
  return s;
}

/** Format a scalar for writing: quote only when needed. */
export function formatScalar(v: YamlValue): string {
  if (v === null) return "null";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (Array.isArray(v)) return "[" + v.map(formatScalar).join(", ") + "]";
  if (typeof v === "object") throw new Error("mappings are written as blocks");
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  return JSON.stringify(v);
}

/** Replace (or append) one top-level key, leaving every other line untouched. */
export function setFrontmatterField(raw: string, key: string, value: YamlValue | undefined): string {
  const lines = raw === "" ? [] : raw.split("\n");
  let start = -1;
  let end = -1;
  for (let i = 0; i < lines.length; i++) {
    if (new RegExp(`^${key}[ \\t]*:`).test(lines[i])) {
      start = i;
      end = i + 1;
      while (end < lines.length && (/^\s+\S/.test(lines[end]) || /^-[ \t]/.test(lines[end]))) end++;
      break;
    }
  }
  const replacement = value === undefined ? [] : [`${key}: ${formatScalar(value)}`];
  if (start === -1) return [...lines, ...replacement].join("\n");
  lines.splice(start, end - start, ...replacement);
  return lines.join("\n");
}
