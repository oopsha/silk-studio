import type { editor } from "monaco-editor";

export type EditorContextMenuState = {
  editor: editor.ICodeEditor;
  top: number;
  left: number;
};

type Listener = () => void;

let state: EditorContextMenuState | null = null;
const listeners = new Set<Listener>();

function set(next: EditorContextMenuState | null): void {
  state = next;
  for (const listener of listeners) listener();
}

/** Which editor's right-click menu is open (rendered by `EditorContextMenu`). */
export const EditorContextMenuService = {
  getState: () => state,
  open: (next: EditorContextMenuState) => set(next),
  close: () => set(null),
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
