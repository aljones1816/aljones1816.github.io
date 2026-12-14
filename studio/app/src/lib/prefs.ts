/** Writing preferences, persisted per browser (spec §9: preferences persist across sessions). */
export type Theme = "limestone" | "paper" | "deep-ink";

export interface Prefs {
  theme: Theme;
  /** Dim paragraphs around the one being written, in focus mode. */
  focusDim: boolean;
  lineNumbers: boolean;
  sidebar: boolean;
  /** Writing size step: -1, 0, +1. */
  textSize: number;
}

const KEY = "survey-studio:prefs:v1";
const DEFAULTS: Prefs = { theme: "limestone", focusDim: true, lineNumbers: false, sidebar: true, textSize: 0 };

let current: Prefs = load();
const subs = new Set<(p: Prefs) => void>();

function load(): Prefs {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Prefs>) };
  } catch {
    return { ...DEFAULTS };
  }
}

export const prefs = () => current;

export function setPrefs(patch: Partial<Prefs>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode */
  }
  applyPrefs();
  subs.forEach((f) => f(current));
}

export function onPrefs(f: (p: Prefs) => void) {
  subs.add(f);
  return () => subs.delete(f);
}

export function applyPrefs(root = document.documentElement) {
  root.dataset.theme = current.theme;
  root.style.setProperty("--writing-scale", String(1 + current.textSize * 0.08));
}
