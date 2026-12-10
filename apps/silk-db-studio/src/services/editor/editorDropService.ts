import * as monaco from "monaco-editor";
import "./editorDrop.css";

type Point = { clientX: number; clientY: number };

/** The editable Monaco editor under the pointer, with the text position there. */
function resolveDropPosition(point: Point) {
  const element = document.elementFromPoint(point.clientX, point.clientY);
  if (!element) return null;
  const editor = monaco.editor
    .getEditors()
    .find((candidate) => candidate.getDomNode()?.contains(element));
  if (!editor || editor.getOption(monaco.editor.EditorOption.readOnly)) return null;
  const position = editor.getTargetAtClientPoint(point.clientX, point.clientY)?.position;
  return position ? { editor, position } : null;
}

let caret: monaco.editor.IEditorDecorationsCollection | null = null;

/** Shows where a dragged object would be inserted (VS Code's drop caret); null hides it. */
export function showEditorDropCaret(point: Point | null): void {
  caret?.clear();
  caret = null;
  const target = point ? resolveDropPosition(point) : null;
  if (!target) return;
  const { lineNumber, column } = target.position;
  caret = target.editor.createDecorationsCollection([
    {
      range: new monaco.Range(lineNumber, column, lineNumber, column),
      options: { beforeContentClassName: "silk-drop-caret" },
    },
  ]);
}

/** Inserts `text` where it was dropped. False when there is no editable editor there. */
export function insertTextAtDropPoint(point: Point, text: string): boolean {
  const target = resolveDropPosition(point);
  if (!target) return false;
  const { editor, position } = target;
  const { lineNumber, column } = position;
  editor.focus();
  editor.pushUndoStop();
  editor.executeEdits("silk.drop", [
    {
      range: new monaco.Range(lineNumber, column, lineNumber, column),
      text,
      forceMoveMarkers: true,
    },
  ]);
  editor.pushUndoStop();
  editor.setPosition({ lineNumber, column: column + text.length });
  return true;
}
