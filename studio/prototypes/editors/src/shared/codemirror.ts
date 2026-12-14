/** Source-mode baseline: CodeMirror 6 (basicSetup + lang-markdown). */
import { EditorView, basicSetup } from "codemirror";
import { markdown } from "@codemirror/lang-markdown";

export class CodeMirrorSource {
  view: EditorView;
  constructor(mount: HTMLElement, value: string) {
    this.view = new EditorView({ doc: value, extensions: [basicSetup, markdown(), EditorView.lineWrapping], parent: mount });
  }
  get value() {
    return this.view.state.doc.toString();
  }
  destroy() {
    this.view.destroy();
  }
}
