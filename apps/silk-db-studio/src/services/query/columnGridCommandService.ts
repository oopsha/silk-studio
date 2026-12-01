import { createContext } from "react";
import { EditorGroupsService } from "@silk-studio/editor/services/editor/editorGroupsService.ts";
import type { EditorGroupId } from "@silk-studio/editor/services/editor/editorGroupTypes.ts";
import type { ExportFormat } from "./queryResultGridService";

export type ColumnGridOwner = { groupId: EditorGroupId; tabId: string };

/** Which editor tab a column grid belongs to; without it the grid takes no workbench commands. */
export const ColumnGridOwnerContext = createContext<ColumnGridOwner | null>(null);

type ColumnGridTarget = ColumnGridOwner & {
  element: () => HTMLElement | null;
  exportFile: (format: ExportFormat) => void;
};

const targets = new Set<ColumnGridTarget>();

export function registerColumnGridTarget(target: ColumnGridTarget): () => void {
  targets.add(target);
  return () => {
    targets.delete(target);
  };
}

/** Runs the export on the column grid the user is looking at. False when there is none. */
export function exportActiveColumnGrid(format: ExportFormat): boolean {
  const groupId = EditorGroupsService.getFocusedGroupId();
  const activeTabId = EditorGroupsService.getGroupIfExists(groupId)?.getActiveTabId();
  for (const target of targets) {
    // `offsetParent` is null while the grid sits in a hidden tab or the Data section is shown.
    if (target.groupId === groupId && target.tabId === activeTabId && target.element()?.offsetParent) {
      target.exportFile(format);
      return true;
    }
  }
  return false;
}
