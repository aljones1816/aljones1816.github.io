/**
 * Survey Studio icons. Drawn for this app on a 20-unit grid: 1.5 strokes, square caps, mitred
 * joins, no fills except small survey points. Decorative by default (aria-hidden); give the
 * owning control an accessible name instead.
 */
const P: Record<string, string> = {
  plus: `<path d="M10 4v12M4 10h12"/>`,
  search: `<circle cx="8.5" cy="8.5" r="4.75"/><path d="M12 12l4.5 4.5"/>`,
  close: `<path d="M5 5l10 10M15 5L5 15"/>`,
  check: `<path d="M4.5 10.5l3.5 3.5 7.5-8"/>`,
  chevronDown: `<path d="M6 8l4 4 4-4"/>`,
  chevronRight: `<path d="M8 6l4 4-4 4"/>`,
  chevronLeft: `<path d="M12 6l-4 4 4 4"/>`,
  arrowUpRight: `<path d="M7 13l6-6M8 7h5v5"/>`,
  more: `<path d="M5 10h.01M10 10h.01M15 10h.01" stroke-width="2.4"/>`,
  // navigation
  overview: `<path d="M3.5 16.5h13M5 16.5V9l5-4.5L15 9v7.5"/><rect x="9" y="12" width="2" height="2" fill="currentColor" stroke="none"/>`,
  writing: `<path d="M5 3.5h7l3 3v10H5z"/><path d="M12 3.5v3h3M7.5 10h5M7.5 13h5"/>`,
  draft: `<path d="M5 3.5h7l3 3v10H5z" stroke-dasharray="2 1.6"/><path d="M7.5 10h5M7.5 13h3"/>`,
  published: `<path d="M5 3.5h7l3 3v10H5z"/><rect x="8" y="9.5" width="4" height="4" fill="currentColor" stroke="none"/>`,
  scratch: `<path d="M4 4.5h12v11H4z"/><path d="M6.5 8h7M6.5 11h4"/><path d="M13 14.5l2.5-2.5" />`,
  notes: `<path d="M5.5 3.5v13M5.5 3.5h9v13h-9M8.5 7h3.5M8.5 10h3.5"/>`,
  projects: `<path d="M3.5 6.5h13v9h-13zM7.5 6.5v-2h5v2"/>`,
  workbench: `<path d="M3 9h14M5 9v7M15 9v7M6.5 9V6h3v3M11.5 9V4.5h2V9"/>`,
  pages: `<path d="M6 3.5h8v11H6z"/><path d="M4 6v10.5h8"/>`,
  media: `<path d="M3.5 4.5h13v11h-13z"/><path d="M3.5 13l4-4 3 3 2-2 4 4"/><rect x="12" y="6.5" width="2" height="2" fill="currentColor" stroke="none"/>`,
  settings: `<path d="M3.5 6h13M3.5 14h13"/><rect x="6" y="4" width="3" height="4" fill="var(--canvas, #fff)"/><rect x="11" y="12" width="3" height="4" fill="var(--canvas, #fff)"/>`,
  external: `<path d="M9 4.5H4.5v11h11V11"/><path d="M11 3.5h5.5V9M16.5 3.5L9 11"/>`,
  sidebar: `<path d="M3.5 4.5h13v11h-13zM8 4.5v11"/>`,
  // editor
  history: `<circle cx="10" cy="10" r="6.5"/><path d="M10 6.5V10l2.5 2"/><path d="M2.5 6.5l1 2.2 2.2-1"/>`,
  eye: `<path d="M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="10" cy="10" r="2"/>`,
  write: `<path d="M4 16l1-4 8.5-8.5 3 3L8 15z"/><path d="M11.5 5.5l3 3"/>`,
  source: `<path d="M4 7.5h12M4 12.5h12M8 4l-1.5 12M13.5 4L12 16"/>`,
  focus: `<path d="M3.5 7.5v-4h4M12.5 3.5h4v4M16.5 12.5v4h-4M7.5 16.5h-4v-4"/>`,
  inspector: `<path d="M3.5 4.5h13v11h-13zM12 4.5v11"/><path d="M13.75 7.5h1M13.75 10h1"/>`,
  desktop: `<path d="M3 4.5h14v9H3zM7.5 16.5h5M10 13.5v3"/>`,
  phone: `<path d="M6.5 3h7v14h-7z"/><path d="M9 14.5h2"/>`,
  publish: `<path d="M10 14V4.5M6 8.5l4-4 4 4M4 16.5h12"/>`,
  cloudOff: `<path d="M6.5 15H5.25a3.25 3.25 0 01-.4-6.48A4.75 4.75 0 0114 7.2 3.25 3.25 0 0115.2 15H12"/><path d="M3.5 3.5l13 13"/>`,
  warning: `<path d="M10 3.5L17 16H3z"/><path d="M10 8.5v3.5"/><path d="M10 14v.01" stroke-width="2"/>`,
  error: `<circle cx="10" cy="10" r="6.5"/><path d="M6 14L14 6"/>`,
  info: `<circle cx="10" cy="10" r="6.5"/><path d="M10 9v4.5"/><path d="M10 6.5v.01" stroke-width="2"/>`,
  conflict: `<path d="M4 6.5h8.5M10 4l2.5 2.5L10 9M16 13.5H7.5M10 11l-2.5 2.5L10 16"/>`,
  restore: `<path d="M4.5 10a5.5 5.5 0 105.5-5.5H6"/><path d="M8 2.5L6 4.5l2 2"/>`,
  undo: `<path d="M7 5.5L4 8.5l3 3"/><path d="M4 8.5h7.5a4 4 0 010 8H8"/>`,
  redo: `<path d="M13 5.5l3 3-3 3"/><path d="M16 8.5H8.5a4 4 0 000 8H12"/>`,
  trash: `<path d="M4 6h12M8 6V4h4v2M5.5 6l.75 10.5h7.5L14.5 6"/>`,
  pin: `<path d="M10 12v5M6 12h8l-1.5-3V4h-5v5z"/>`,
  // blocks
  heading: `<path d="M5 4v12M13 4v12M5 10h8"/><path d="M15.5 16v-4"/>`,
  text: `<path d="M4.5 5h11M10 5v11"/>`,
  image: `<path d="M3.5 4.5h13v11h-13z"/><path d="M3.5 13l4-4 3 3 2-2 4 4"/>`,
  wide: `<path d="M1.5 6h17v8h-17z"/><path d="M5 3.5h10M5 16.5h10"/>`,
  compare: `<path d="M3 5h6v10H3zM11 5h6v10h-6z"/>`,
  gallery: `<path d="M3 3.5h6v6H3zM11 3.5h6v6h-6zM3 10.5h6v6H3zM11 10.5h6v6h-6z"/>`,
  inset: `<path d="M3 4.5h6v6H3z"/><path d="M11.5 5.5H17M11.5 8.5H17M3 13.5h14M3 16.5h10"/>`,
  quote: `<path d="M5 4v12"/><path d="M8.5 7h7M8.5 10h7M8.5 13h4.5"/>`,
  fieldnote: `<path d="M4.5 3.5v13"/><path d="M8 6.5h8M8 9.5h8M8 12.5h5"/><rect x="3.5" y="5.5" width="2" height="2" fill="currentColor" stroke="none"/>`,
  code: `<path d="M3.5 4.5h13v11h-13z"/><path d="M6.5 8l2 2-2 2M10 12h3.5"/>`,
  math: `<path d="M15 4.5H5.5l5 5.5-5 5.5H15"/>`,
  chart: `<path d="M3.5 3.5v13h13"/><path d="M7 13.5v-4M10.5 13.5V6.5M14 13.5v-6"/>`,
  terrain: `<path d="M2.5 13c2-3 4-4.5 7-4.5s5 1.5 8 4"/><path d="M5 15.5c1.5-1.8 3-2.7 5-2.7s3.6.9 5 2.5"/><path d="M6.5 9.5C8 6.5 9.5 5 11 5s3 1.5 4 4"/>`,
  project: `<path d="M3.5 6.5h13v9h-13zM7.5 6.5v-2h5v2"/><path d="M8 11h4"/>`,
  article: `<path d="M5 3.5h10v13H5z"/><path d="M7.5 7h5M7.5 10h5M7.5 13h3"/>`,
  divider: `<path d="M3 10h14"/><path d="M7 6h6M7 14h6" stroke-dasharray="1.5 1.5"/>`,
  list: `<path d="M8 6h8.5M8 10h8.5M8 14h8.5"/><rect x="3.5" y="5.25" width="1.5" height="1.5" fill="currentColor"/><rect x="3.5" y="9.25" width="1.5" height="1.5" fill="currentColor"/><rect x="3.5" y="13.25" width="1.5" height="1.5" fill="currentColor"/>`,
  table: `<path d="M3.5 4.5h13v11h-13zM3.5 8.5h13M3.5 12h13M8.5 4.5v11"/>`,
  // inline formatting
  link: `<path d="M8.5 11.5l3-3"/><path d="M7 9l-2 2a2.5 2.5 0 003.5 3.5l2-2M13 11l2-2a2.5 2.5 0 00-3.5-3.5l-2 2"/>`,
  strike: `<path d="M3.5 10h13"/><path d="M13.5 6.5c-.5-1.5-2-2-3.5-2-2 0-3.5 1-3.5 2.6 0 1 .6 1.9 2 2.4M7 13.5c.4 1.4 1.8 2 3.3 2 2 0 3.7-1 3.7-2.6"/>`,
  codeInline: `<path d="M7 6l-4 4 4 4M13 6l4 4-4 4"/>`,
  bold: `<path d="M6 4h5a3 3 0 010 6H6zM6 10h5.75a3 3 0 010 6H6z" stroke-width="1.8"/>`,
  italic: `<path d="M8.5 4h6M5.5 16h6M11.5 4l-3 12"/>`,
  alt: `<path d="M3.5 4.5h13v11h-13z"/><path d="M6.5 12.5l2-6 2 6M7.25 10.5h2.5M13 6.5v6"/>`,
  grip: `<path d="M8 5h.01M12 5h.01M8 10h.01M12 10h.01M8 15h.01M12 15h.01" stroke-width="2.2"/>`,
  menu: `<path d="M3.5 6h13M3.5 10h13M3.5 14h13"/>`,
  theme: `<circle cx="10" cy="10" r="6.5"/><path d="M10 3.5a6.5 6.5 0 000 13z" fill="currentColor"/>`,
};

export type IconName = keyof typeof P;

export function icon(name: IconName | string, cls = "icon"): string {
  const body = P[name] ?? P.info;
  return `<svg class="${cls}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true" focusable="false">${body}</svg>`;
}

export function iconEl(name: IconName | string, cls = "icon"): SVGElement {
  const t = document.createElement("template");
  t.innerHTML = icon(name, cls);
  return t.content.firstElementChild as SVGElement;
}

export const ICON_NAMES = Object.keys(P);

/** The aj. monogram (src/components/Monogram.astro geometry). */
export function monogram(size = 26): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="3.5"><circle cx="8.75" cy="15" r="4.25"/><path d="M20.5 9V24A4.25 4.25 0 0 1 16.25 28.25H12.75"/></g><rect x="11.25" y="9" width="3.5" height="12" fill="currentColor"/><rect x="18.75" y="3.5" width="3.5" height="3.5" fill="currentColor"/><rect x="25.75" y="17.5" width="3.5" height="3.5" fill="var(--mark)"/></svg>`;
}
