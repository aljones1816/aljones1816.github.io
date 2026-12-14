/**
 * One document, two views. The rich editor edits the body; the title and deck on the canvas and
 * the inspector edit frontmatter fields (line-preserving setFrontmatterField); source mode edits
 * the whole file. The rich EditorState is never discarded, so one undo history spans modes
 * (Phase A design, now covering frontmatter too).
 */
import { joinFrontmatter, parseFrontmatter, setFrontmatterField, splitFrontmatter } from "@survey-studio/render";
import { RichEditor, type RichEditorOptions } from "./editor.ts";
import { SourceEditor } from "./source.ts";
import type { YamlValue } from "../lib/collections.ts";

export type Mode = "rich" | "source";

export interface DocumentEditorOptions extends RichEditorOptions {
  /** Fires on every edit, in any mode or field. */
  onEdit?: () => void;
  lineNumbers?: boolean;
}

export class DocumentEditor {
  rich: RichEditor;
  source: SourceEditor;
  mode: Mode = "rich";
  private fm: string | null;
  private srcEdited = false;

  constructor(richHost: HTMLElement, sourceHost: HTMLElement, file: string, private opts: DocumentEditorOptions = {}) {
    const split = splitFrontmatter(file);
    this.fm = split.raw;
    this.rich = new RichEditor(richHost, split.body, { ...opts, onChange: () => opts.onEdit?.() });
    this.source = new SourceEditor(sourceHost, file, {
      lineNumbers: opts.lineNumbers,
      label: "Markdown source, including frontmatter",
      onInput: () => {
        this.srcEdited = true;
        opts.onEdit?.();
      },
      fallbackUndo: () => (this.rich.undo() ? joinFrontmatter(this.fm, this.rich.flush()) : null),
      fallbackRedo: () => (this.rich.redo() ? joinFrontmatter(this.fm, this.rich.flush()) : null),
    });
  }

  /** The whole file as it would be saved. */
  get value(): string {
    if (this.mode === "source") return this.source.value;
    return joinFrontmatter(this.fm, this.rich.flush());
  }

  get frontmatter(): Record<string, YamlValue> {
    const raw = this.mode === "source" ? splitFrontmatter(this.source.value).raw : this.fm;
    return raw === null ? {} : (parseFrontmatter(raw).data as Record<string, YamlValue>);
  }

  get frontmatterErrors(): string[] {
    const raw = this.mode === "source" ? splitFrontmatter(this.source.value).raw : this.fm;
    return raw === null ? [] : parseFrontmatter(raw).errors;
  }

  /** Change one frontmatter field, rewriting only its lines. `undefined` removes the key. */
  setField(key: string, value: YamlValue | undefined) {
    if (this.mode === "source") {
      const s = splitFrontmatter(this.source.value);
      this.source.value = joinFrontmatter(setFrontmatterField(s.raw ?? "", key, value), s.body);
    } else {
      this.fm = setFrontmatterField(this.fm ?? "", key, value);
    }
    this.opts.onEdit?.();
  }

  setMode(mode: Mode) {
    if (mode === this.mode) return;
    if (mode === "source") {
      this.rich.closeHistory();
      this.source.value = joinFrontmatter(this.fm, this.rich.flush());
      this.srcEdited = false;
    } else {
      const s = splitFrontmatter(this.source.value);
      this.fm = s.raw;
      if (this.srcEdited) this.rich.applyMarkdown(s.body);
    }
    this.mode = mode;
  }

  /** Replace the whole file (restore a revision, load the server's copy after a conflict). */
  load(file: string) {
    const s = splitFrontmatter(file);
    this.fm = s.raw;
    this.rich.applyMarkdown(s.body);
    if (this.mode === "source") this.source.value = file;
  }

  /** Read-only while another tab edits this document or a recovery decision is pending. */
  setEditable(on: boolean) {
    this.rich.view.setProps({ editable: () => on });
    this.source.textarea.readOnly = !on;
  }

  undo() {
    return this.mode === "rich" ? this.rich.undo() : this.source.undo();
  }
  redo() {
    return this.mode === "rich" ? this.rich.redo() : this.source.redo();
  }
  focus() {
    if (this.mode === "rich") this.rich.focus();
    else this.source.focus();
  }
  destroy() {
    this.rich.destroy();
    this.source.destroy();
  }
}
