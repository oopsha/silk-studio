import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import { EditorContextMenuService } from "./editorContextMenuService";
import { ConfigurationService } from "@silk-studio/workbench/platform/configuration/configurationService.ts";
// @ts-expect-error Monaco's internal configuration registry has no public declarations.
import { Registry } from "monaco-editor/esm/vs/platform/registry/common/platform.js";
// @ts-expect-error Monaco's internal configuration registry has no public declarations.
import { Extensions } from "monaco-editor/esm/vs/platform/configuration/common/configurationRegistry.js";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import TypeScriptWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";
import "./monacoComposition.css";

// Use bundled assets so editors also work on PCs without access to the Monaco CDN.
self.MonacoEnvironment = {
  getWorker(_moduleId, label) {
    if (label === "json") return new JsonWorker();
    if (["css", "scss", "less"].includes(label)) return new CssWorker();
    if (["html", "handlebars", "razor"].includes(label)) return new HtmlWorker();
    if (["typescript", "javascript"].includes(label)) return new TypeScriptWorker();
    return new EditorWorker();
  },
};

// Standalone Monaco omits VS Code's workbench configuration. Without a numeric
// hover delay, managed Find/Replace tooltips never start their TimeoutTimer.
Registry.as(Extensions.Configuration).registerConfiguration({
  id: "silkEditorHover",
  properties: {
    "workbench.hover.delay": { type: "number", default: 300, minimum: 0 },
  },
});

// `editor.find.autoFindInSelection` setting (VS Code's option of the same name, default "never"):
// whether opening Find/Replace with a selection turns on "Find in Selection". Applied to every
// editor when it is created and again whenever the setting changes.
const findInSelectionOptions = () => ({
  find: { autoFindInSelection: ConfigurationService.getValue("editor.find.autoFindInSelection") },
});
monaco.editor.onDidCreateEditor((editor) => editor.updateOptions(findInSelectionOptions()));

// Replace Monaco's built-in right-click menu with the app's own (translated, with DB actions).
monaco.editor.onDidCreateEditor((editor) => {
  editor.updateOptions({ contextmenu: false });
  editor.onContextMenu(({ event }) => {
    event.preventDefault();
    EditorContextMenuService.open({ editor, top: event.posy, left: event.posx });
  });
});

// Monaco re-highlights an edited line only when the browser is idle. Replacing all of a line's
// text (what an IME does for the first syllable on a line) drops its colors until then, so the
// text flickers while typing. Highlight the edited line right away instead.
type ModelWithTokenization = monaco.editor.ITextModel & {
  // Internal API: skips lines whose preceding lines are not highlighted yet.
  tokenization?: { tokenizeIfCheap?(lineNumber: number): void };
};
monaco.editor.onDidCreateEditor((editor) => {
  editor.onDidChangeModelContent((event) => {
    if (event.isFlush) return;
    const model = editor.getModel() as ModelWithTokenization | null;
    if (!model) return;
    for (const { range } of event.changes) {
      if (range.startLineNumber > model.getLineCount()) continue;
      model.tokenization?.tokenizeIfCheap?.(range.startLineNumber);
    }
  });
});

let appliedAutoFindInSelection = ConfigurationService.getValue("editor.find.autoFindInSelection");
ConfigurationService.onDidChange(() => {
  const next = ConfigurationService.getValue("editor.find.autoFindInSelection");
  if (next === appliedAutoFindInSelection) return;
  appliedAutoFindInSelection = next;
  for (const editor of monaco.editor.getEditors()) editor.updateOptions(findInSelectionOptions());
});

loader.config({ monaco });
