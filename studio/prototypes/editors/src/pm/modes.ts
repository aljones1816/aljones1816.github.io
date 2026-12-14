/**
 * Rich <-> source mode controller for the direct-ProseMirror candidate.
 *
 * The rich editor's EditorState is never thrown away. Leaving source mode applies the edited
 * Markdown to it as one replace transaction (only the changed blocks), so ProseMirror history
 * spans mode switches. In source mode, undo uses the textarea's snapshot stack first and then
 * falls through to the rich history, so the same sequence of undos works in either mode.
 */
import { PMRichEditor, type RichEditorOptions } from "./editor.ts";
import { SourceEditor } from "../shared/source.ts";

export type Mode = "rich" | "source";

export class PMStudioEditor {
  rich: PMRichEditor;
  source: SourceEditor;
  mode: Mode = "rich";
  private richHost: HTMLElement;
  private sourceHost: HTMLElement;

  constructor(mount: HTMLElement, body: string, opts: RichEditorOptions = {}) {
    this.richHost = document.createElement("div");
    this.richHost.className = "mode mode--rich";
    this.sourceHost = document.createElement("div");
    this.sourceHost.className = "mode mode--source";
    this.sourceHost.hidden = true;
    mount.append(this.richHost, this.sourceHost);
    this.rich = new PMRichEditor(this.richHost, body, opts);
    this.source = new SourceEditor(this.sourceHost, body, {
      fallbackUndo: () => (this.rich.undo() ? this.rich.flush() : null),
      fallbackRedo: () => (this.rich.redo() ? this.rich.flush() : null),
    });
  }

  /** Current Markdown body. */
  get markdown(): string {
    return this.mode === "rich" ? this.rich.flush() : this.source.value;
  }

  setMode(mode: Mode) {
    if (mode === this.mode) return;
    if (mode === "source") {
      this.rich.closeHistory();
      this.source.value = this.rich.flush();
      this.richHost.hidden = true;
      this.sourceHost.hidden = false;
      this.source.focus();
    } else {
      this.rich.applyMarkdown(this.source.value);
      this.sourceHost.hidden = true;
      this.richHost.hidden = false;
      this.rich.focus();
    }
    this.mode = mode;
  }

  undo() {
    return this.mode === "rich" ? this.rich.undo() : this.source.undo();
  }
  redo() {
    return this.mode === "rich" ? this.rich.redo() : this.source.redo();
  }
  destroy() {
    this.rich.destroy();
    this.source.destroy();
  }
}
