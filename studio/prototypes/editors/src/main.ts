import { splitFrontmatter } from "@survey-studio/render";
import { longDocument, wordCount } from "./shared/longdoc.ts";

const notes = import.meta.glob("../../../../fixtures/content/notes/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const corpus = import.meta.glob("../../../corpus/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const body = (s: string) => splitFrontmatter(s).body;

const params = new URLSearchParams(location.search);
const kind = params.get("editor") ?? "pm";
const docKind = params.get("doc") ?? "specimen";
const words = Number(params.get("words") ?? 25000);
(document.getElementById("editor") as HTMLSelectElement).value = kind;
(document.getElementById("doc") as HTMLSelectElement).value = docKind;
for (const id of ["editor", "doc"]) document.getElementById(id)!.addEventListener("change", () => {
  const p = new URLSearchParams({ editor: (document.getElementById("editor") as HTMLSelectElement).value, doc: (document.getElementById("doc") as HTMLSelectElement).value });
  location.search = p.toString();
});

const specimen = Object.entries(notes).find(([k]) => k.includes("typography-specimen"))![1];
const directives = Object.entries(corpus).find(([k]) => k.includes("directives"))![1];
const realNotes = Object.entries(notes).filter(([k]) => !k.includes("typography-specimen")).map(([, v]) => body(v));
const source = docKind === "long" ? longDocument([...realNotes, body(directives), body(specimen)], words) : body(specimen) + "\n" + body(directives).replace(/^\n+/, "");

// ---- keystroke-to-paint harness (same for every editor) ----
const latencies: number[] = [];
document.addEventListener(
  "keydown",
  (e) => {
    const t0 = e.timeStamp;
    requestAnimationFrame(() => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => latencies.push(performance.now() - t0);
      ch.port2.postMessage(0);
    });
  },
  true,
);

const host = document.getElementById("editor-host")!;
const out = document.getElementById("out")!;
const status = document.getElementById("status")!;
const modeBtn = document.getElementById("mode") as HTMLButtonElement;

interface Handle {
  markdown(): string;
  setMode?(m: "rich" | "source"): void;
  undo?(): boolean;
  focusEnd?(): void;
}

async function boot(): Promise<Handle> {
  const t0 = performance.now();
  let h: Handle;
  if (kind === "pm") {
    const { PMStudioEditor } = await import("./pm/modes.ts");
    const ed = new PMStudioEditor(host, source, {
      plain: params.has("plain"),
      onSerialized: (md, ms) => {
        out.textContent = md;
        status.textContent = `serialized in ${ms.toFixed(1)} ms`;
      },
    });
    let mode: "rich" | "source" = "rich";
    modeBtn.onclick = () => {
      mode = mode === "rich" ? "source" : "rich";
      ed.setMode(mode);
      modeBtn.textContent = mode === "rich" ? "Source mode" : "Rich mode";
    };
    h = { markdown: () => ed.markdown, setMode: (m) => ed.setMode(m), undo: () => ed.undo() };
    (window as any).__pm = ed;
    (window as any).__convert = await import("./pm/convert.ts");
  } else if (kind === "tiptap") {
    const { TiptapEditor } = await import("./tiptap/editor.ts");
    const ed = new TiptapEditor(host, source);
    let timer: any;
    ed.editor.on("update", () => {
      clearTimeout(timer);
      timer = setTimeout(() => (out.textContent = ed.markdown), 400);
    });
    modeBtn.disabled = true;
    h = { markdown: () => ed.markdown };
  } else if (kind === "milkdown") {
    const { MilkdownEditor } = await import("./milkdown/editor.ts");
    const ed = await MilkdownEditor.create(host, source);
    modeBtn.disabled = true;
    h = { markdown: () => ed.markdown };
  } else if (kind === "textarea") {
    const { SourceEditor } = await import("./shared/source.ts");
    const ed = new SourceEditor(host, source);
    modeBtn.disabled = true;
    h = { markdown: () => ed.value };
  } else {
    const { CodeMirrorSource } = await import("./shared/codemirror.ts");
    const ed = new CodeMirrorSource(host, source);
    (window as any).__cm = ed.view;
    modeBtn.disabled = true;
    h = { markdown: () => ed.value };
  }
  const loadMs = performance.now() - t0;
  status.textContent = `${kind}: ${wordCount(source)} words, loaded in ${loadMs.toFixed(0)} ms`;
  (window as any).__app = { kind, docKind, words: wordCount(source), source, loadMs, latencies, handle: h, ready: true };
  return h;
}
boot();
