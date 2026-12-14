/**
 * Declarative charts: the data is a GFM table, the chart is described by attributes, and the
 * output is a static SVG built from validated numbers. No scripts, no expressions, no styles
 * from the document: series colours come from CSS classes (`chart__s1`…`chart__s6`).
 */
import { escapeAttr, escapeText } from "./util.ts";

export const CHART_TYPES = ["bar", "column", "line", "area", "scatter"] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartSpec {
  type: ChartType;
  title: string;
  columns: string[];
  rows: string[][];
  x: string;
  y: string[];
  unit?: string;
  yMin?: number;
  yMax?: number;
}

export interface ChartData {
  labels: string[];
  xNumeric: number[] | null;
  series: Array<{ name: string; values: Array<number | null> }>;
}

export const MAX_ROWS = 500;
export const MAX_SERIES = 6;

export function parseNumber(s: string): number | null {
  const t = s.trim().replace(/[,   ]/g, "").replace(/^−/, "-");
  if (t === "" || t === "—" || t === "-") return null;
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?$/i.test(t)) return NaN;
  return parseFloat(t);
}

export function chartData(spec: ChartSpec): { data?: ChartData; errors: string[] } {
  const errors: string[] = [];
  const xi = spec.columns.indexOf(spec.x);
  if (xi === -1) errors.push(`x column "${spec.x}" is not a table column`);
  const yi = spec.y.map((y) => {
    const i = spec.columns.indexOf(y);
    if (i === -1) errors.push(`y column "${y}" is not a table column`);
    return i;
  });
  if (spec.y.length === 0) errors.push("no y columns");
  if (spec.y.length > MAX_SERIES) errors.push(`at most ${MAX_SERIES} series`);
  if (spec.rows.length === 0) errors.push("the data table has no rows");
  if (spec.rows.length > MAX_ROWS) errors.push(`at most ${MAX_ROWS} rows`);
  if (errors.length) return { errors };
  const series = spec.y.map((name, s) => ({
    name,
    values: spec.rows.map((r, ri) => {
      const v = parseNumber(r[yi[s]] ?? "");
      if (Number.isNaN(v)) errors.push(`row ${ri + 1}: "${r[yi[s]]}" in column "${name}" is not a number`);
      return v === null || Number.isNaN(v) ? null : v;
    }),
  }));
  let xNumeric: number[] | null = null;
  if (spec.type === "scatter") {
    xNumeric = spec.rows.map((r, ri) => {
      const v = parseNumber(r[xi] ?? "");
      if (v === null || Number.isNaN(v)) errors.push(`row ${ri + 1}: x value "${r[xi]}" is not a number (scatter needs numeric x)`);
      return v ?? 0;
    });
  }
  return { data: { labels: spec.rows.map((r) => r[xi] ?? ""), xNumeric, series }, errors };
}

function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) {
    max = min + 1;
  }
  const span = max - min;
  const step0 = Math.pow(10, Math.floor(Math.log10(span / count)));
  const err = (count / span) * step0;
  const step = step0 * (err <= 0.15 ? 10 : err <= 0.35 ? 5 : err <= 0.75 ? 2 : 1);
  const ticks: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  if (ticks[ticks.length - 1] < max) ticks.push(Number((ticks[ticks.length - 1] + step).toPrecision(12)));
  return ticks;
}

function fmt(v: number): string {
  if (Math.abs(v) >= 1e6) return (v / 1e6).toPrecision(3).replace(/\.?0+$/, "") + "M";
  if (Math.abs(v) >= 1e4) return (v / 1e3).toPrecision(3).replace(/\.?0+$/, "") + "k";
  return String(Number(v.toPrecision(6)));
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function chartSvg(spec: ChartSpec, data: ChartData, id: string): string {
  const W = 640;
  const H = 360;
  const horizontal = spec.type === "bar";
  const m = { top: 16, right: 16, bottom: 44, left: horizontal ? 120 : 52 };
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const all = data.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  let lo = Math.min(0, ...all);
  let hi = Math.max(...all, 0);
  if (spec.type === "line" || spec.type === "scatter") lo = Math.min(...all);
  if (spec.yMin !== undefined) lo = spec.yMin;
  if (spec.yMax !== undefined) hi = spec.yMax;
  const ticks = niceTicks(lo, hi);
  lo = ticks[0];
  hi = ticks[ticks.length - 1];
  const val = (v: number) => (hi === lo ? 0 : (v - lo) / (hi - lo));
  const n = data.labels.length;
  const parts: string[] = [];
  const unit = spec.unit ? " " + spec.unit : "";
  // grid + value axis
  for (const t of ticks) {
    if (horizontal) {
      const x = r1(m.left + val(t) * pw);
      parts.push(`<line class="chart__grid" x1="${x}" x2="${x}" y1="${m.top}" y2="${m.top + ph}"/>`);
      parts.push(`<text class="chart__tick" x="${x}" y="${H - m.bottom + 18}" text-anchor="middle">${escapeText(fmt(t))}</text>`);
    } else {
      const y = r1(m.top + ph - val(t) * ph);
      parts.push(`<line class="chart__grid" x1="${m.left}" x2="${m.left + pw}" y1="${y}" y2="${y}"/>`);
      parts.push(`<text class="chart__tick" x="${m.left - 8}" y="${y + 4}" text-anchor="end">${escapeText(fmt(t))}</text>`);
    }
  }
  const sCount = data.series.length;
  if (spec.type === "bar" || spec.type === "column") {
    const band = (horizontal ? ph : pw) / n;
    const inner = band * 0.72;
    const bw = inner / sCount;
    data.labels.forEach((label, i) => {
      const b0 = (horizontal ? m.top : m.left) + i * band + (band - inner) / 2;
      data.series.forEach((s, si) => {
        const v = s.values[i];
        if (v === null) return;
        const a = val(Math.max(lo, Math.min(0, v)));
        const b = val(Math.max(v, 0) === 0 ? 0 : v);
        if (horizontal) {
          const x0 = m.left + Math.min(val(0), val(v)) * pw;
          const w = Math.abs(val(v) - val(0)) * pw;
          parts.push(`<rect class="chart__s${si + 1}" x="${r1(x0)}" y="${r1(b0 + si * bw)}" width="${r1(w)}" height="${r1(bw)}"><title>${escapeText(`${label}, ${s.name}: ${fmt(v)}${unit}`)}</title></rect>`);
        } else {
          const y0 = m.top + ph - Math.max(val(0), val(v)) * ph;
          const h = Math.abs(val(v) - val(0)) * ph;
          parts.push(`<rect class="chart__s${si + 1}" x="${r1(b0 + si * bw)}" y="${r1(y0)}" width="${r1(bw)}" height="${r1(h)}"><title>${escapeText(`${label}, ${s.name}: ${fmt(v)}${unit}`)}</title></rect>`);
        }
        void a;
        void b;
      });
      if (horizontal) parts.push(`<text class="chart__label" x="${m.left - 8}" y="${r1(b0 + inner / 2 + 4)}" text-anchor="end">${escapeText(label)}</text>`);
      else parts.push(`<text class="chart__label" x="${r1(b0 + inner / 2)}" y="${H - m.bottom + 18}" text-anchor="middle">${escapeText(label)}</text>`);
    });
  } else {
    let xs: number[];
    if (data.xNumeric) {
      const xt = niceTicks(Math.min(...data.xNumeric), Math.max(...data.xNumeric));
      const xl = xt[0];
      const xh = xt[xt.length - 1];
      xs = data.xNumeric.map((x) => m.left + ((x - xl) / (xh - xl || 1)) * pw);
      for (const t of xt) {
        const x = r1(m.left + ((t - xl) / (xh - xl || 1)) * pw);
        parts.push(`<text class="chart__tick" x="${x}" y="${H - m.bottom + 18}" text-anchor="middle">${escapeText(fmt(t))}</text>`);
      }
    } else {
      xs = data.labels.map((_, i) => m.left + (n === 1 ? pw / 2 : (i / (n - 1)) * pw));
      const every = Math.max(1, Math.ceil(n / 8));
      data.labels.forEach((label, i) => {
        if (i % every === 0 || i === n - 1)
          parts.push(`<text class="chart__label" x="${r1(xs[i])}" y="${H - m.bottom + 18}" text-anchor="middle">${escapeText(label)}</text>`);
      });
    }
    data.series.forEach((s, si) => {
      const pts = s.values.map((v, i) => (v === null ? null : ([r1(xs[i]), r1(m.top + ph - val(v) * ph)] as const)));
      if (spec.type === "scatter") {
        pts.forEach((p, i) => {
          if (p) parts.push(`<circle class="chart__s${si + 1}" cx="${p[0]}" cy="${p[1]}" r="4"><title>${escapeText(`${data.labels[i]}, ${s.name}: ${fmt(s.values[i]!)}${unit}`)}</title></circle>`);
        });
        return;
      }
      const segs: string[] = [];
      let d = "";
      pts.forEach((p) => {
        if (!p) {
          if (d) segs.push(d);
          d = "";
          return;
        }
        d += (d ? "L" : "M") + p[0] + " " + p[1];
      });
      if (d) segs.push(d);
      for (const seg of segs) {
        if (spec.type === "area") {
          const base = r1(m.top + ph - val(Math.max(lo, 0)) * ph);
          const first = seg.slice(1).split("L")[0].split(" ")[0];
          const last = seg.split("L").pop()!.replace(/^M/, "").split(" ")[0];
          parts.push(`<path class="chart__area chart__s${si + 1}" d="${seg}L${last} ${base}L${first} ${base}Z"/>`);
        }
        parts.push(`<path class="chart__line chart__s${si + 1}" d="${seg}"/>`);
      }
    });
  }
  parts.push(
    horizontal
      ? `<line class="chart__axis" x1="${m.left}" x2="${m.left}" y1="${m.top}" y2="${m.top + ph}"/>`
      : `<line class="chart__axis" x1="${m.left}" x2="${m.left + pw}" y1="${m.top + ph}" y2="${m.top + ph}"/>`,
  );
  const desc = describe(spec, data);
  return (
    `<svg class="chart__svg" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="${escapeAttr(id)}-t ${escapeAttr(id)}-d" preserveAspectRatio="xMidYMid meet">` +
    `<title id="${escapeAttr(id)}-t">${escapeText(spec.title)}</title><desc id="${escapeAttr(id)}-d">${escapeText(desc)}</desc>` +
    parts.join("") +
    `</svg>`
  );
}

export function describe(spec: ChartSpec, data: ChartData): string {
  const kind = { bar: "Bar chart", column: "Column chart", line: "Line chart", area: "Area chart", scatter: "Scatter plot" }[spec.type];
  const vals = data.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const unit = spec.unit ? " " + spec.unit : "";
  return `${kind} of ${spec.y.join(", ")} by ${spec.x}: ${data.labels.length} points, from ${fmt(Math.min(...vals))} to ${fmt(Math.max(...vals))}${unit}. The data table follows.`;
}
