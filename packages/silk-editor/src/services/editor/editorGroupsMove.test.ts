import { describe, expect, it, vi } from "vitest";
import { EditorGroupsService } from "./editorGroupsService";

// Monaco has no Node entry point; the group model does not need it.
vi.mock("./monacoModelPath", () => ({ disposeMonacoModelForTab: vi.fn() }));

describe("moving a tab between editor groups", () => {
  it("never shows listeners a state where the tab is in no group", () => {
    const first = EditorGroupsService.getFocusedGroupId();
    EditorGroupsService.getGroup(first).openUntitled();
    EditorGroupsService.getGroup(first).openUntitled();
    const moved = EditorGroupsService.getGroup(first).getActiveTab()!.id;

    const seen: boolean[] = [];
    const observe = () => seen.push(EditorGroupsService.getGroupIds()
      .some((id) => EditorGroupsService.getGroup(id).getTabs().some((tab) => tab.id === moved)));
    const unsubscribe = EditorGroupsService.onDidChange(observe);
    const unsubscribeAny = EditorGroupsService.onDidChangeAnyGroup(observe);

    const second = EditorGroupsService.moveTabToNewSplit(moved, first, first, "horizontal", "after")!;
    EditorGroupsService.moveTabToGroup(moved, second, first);
    unsubscribe();
    unsubscribeAny();

    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(false);
  });
});
