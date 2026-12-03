import { EditorServiceImpl } from "./editorService";
import { EditorHost } from "./editorHost";
import type { OpenEditorInput } from "./editorTypes";
import type { EditorSessionSnapshotV2 } from "./editorSessionTypes";
import {
  type EditorGroupId,
  type EditorLayoutNode,
  type SplitDirection,
  collectGroupIds,
  createInitialLayout,
  removeLeaf,
  resizeSplit,
  splitLeaf,
} from "./editorGroupTypes";

type EditorGroupsChangeListener = () => void;
type GroupLifecycleAddListener = (id: EditorGroupId, sourceId?: EditorGroupId) => void;
type GroupLifecycleRemoveListener = (id: EditorGroupId) => void;

function createGroupId(): EditorGroupId {
  return `group-${crypto.randomUUID()}`;
}

class EditorGroupsServiceImpl {
  private readonly groups = new Map<EditorGroupId, EditorServiceImpl>();
  private readonly groupUnsubs = new Map<EditorGroupId, () => void>();
  private layout: EditorLayoutNode;
  private focusedGroupId: EditorGroupId;
  private readonly listeners = new Set<EditorGroupsChangeListener>();
  /** Fires for every group's change, not just the focused one — session persistence needs this. */
  private readonly anyGroupListeners = new Set<EditorGroupsChangeListener>();
  /** Fires whenever a group is created/removed — lets other per-group state (e.g. panel layout) stay in sync without polling. */
  private readonly addListeners = new Set<GroupLifecycleAddListener>();
  private readonly removeListeners = new Set<GroupLifecycleRemoveListener>();
  private isRebuildingGroups = false;

  constructor() {
    const initialId = createGroupId();
    this.layout = createInitialLayout(initialId);
    this.focusedGroupId = initialId;
    this.registerGroup(initialId, new EditorServiceImpl());
  }

  private registerGroup(
    id: EditorGroupId,
    instance: EditorServiceImpl,
    sourceId?: EditorGroupId,
  ): void {
    this.groups.set(id, instance);
    // Must be configured before the group can possibly call openUntitled()
    // (e.g. ensureInitialTab()) — callers register before triggering that.
    instance.configureUntitledLabelFactory(() => this.nextUntitledLabel());
    const unsubscribeAggregate = instance.onDidChange(() => {
      if (this.focusedGroupId === id) {
        this.fireDidChange();
      }
    });
    // Every group pushes window-title/context-key updates to EditorHost on
    // its own mutations (see EditorServiceImpl.updateContextKeys), even when
    // unfocused. Re-derive from the focused group right after so an
    // unfocused group's change can't leave EditorHost showing its state.
    const unsubscribeHostSync = instance.onDidChange(() => {
      this.syncEditorHost();
    });
    const unsubscribeAnyGroup = instance.onDidChange(() => {
      this.fireAnyGroupDidChange();
    });
    // A dirty tab is removed only after the user confirms its close prompt. The explicit
    // closeTab wrapper has already returned by then, so it cannot observe the group becoming
    // empty. Watch every mutation as well, which also covers any other deferred tab removal.
    const unsubscribeEmptyGroup = instance.onDidChange(() => {
      if (!this.isRebuildingGroups && this.groups.get(id) === instance) {
        this.collapseIfEmpty(id, instance);
      }
    });
    this.groupUnsubs.set(id, () => {
      unsubscribeAggregate();
      unsubscribeHostSync();
      unsubscribeAnyGroup();
      unsubscribeEmptyGroup();
    });
    for (const listener of this.addListeners) {
      try {
        listener(id, sourceId);
      } catch (error) {
        console.error("[EditorGroupsService] onDidAddGroup listener failed", error);
      }
    }
  }

  private syncEditorHost(): void {
    if (this.isRebuildingGroups) return;
    const active = this.getFocusedGroup().getActiveTab();
    EditorHost.setContextKey("activeEditorAvailable", Boolean(active));
    EditorHost.setContextKey("editorFocus", Boolean(active));
    EditorHost.setContextKey("resourceDirty", Boolean(active?.isDirty));
    EditorHost.updateWindowTitle(active);
  }

  private unregisterGroup(id: EditorGroupId): void {
    this.groupUnsubs.get(id)?.();
    this.groupUnsubs.delete(id);
    this.groups.delete(id);
    for (const listener of this.removeListeners) {
      try {
        listener(id);
      } catch (error) {
        console.error("[EditorGroupsService] onDidRemoveGroup listener failed", error);
      }
    }
  }

  /**
   * Computed fresh from currently-open tabs across all groups (not a
   * persisted counter) so numbering is unique app-wide and naturally
   * resets to 1 once no Untitled tabs remain open anywhere.
   */
  private nextUntitledLabel(): string {
    let max = 0;
    for (const group of this.groups.values()) {
      for (const tab of group.getTabs()) {
        const match = /^Untitled-(\d+)$/.exec(tab.label);
        if (match) {
          max = Math.max(max, Number(match[1]));
        }
      }
    }
    return `Untitled-${max + 1}`;
  }

  getLayout(): EditorLayoutNode {
    return this.layout;
  }

  getGroupIds(): EditorGroupId[] {
    return collectGroupIds(this.layout);
  }

  getGroup(id: EditorGroupId): EditorServiceImpl {
    const group = this.groups.get(id);
    if (!group) {
      throw new Error(`[EditorGroupsService] unknown group id: ${id}`);
    }
    return group;
  }

  /** Returns undefined for a group that was removed during a pending UI update. */
  getGroupIfExists(id: EditorGroupId): EditorServiceImpl | undefined {
    return this.groups.get(id);
  }

  /** Finds the owning group for a globally unique editor tab id. */
  getGroupForTab(tabId: string): EditorServiceImpl | undefined {
    for (const group of this.groups.values()) {
      if (group.findTab(tabId)) return group;
    }
    return undefined;
  }

  getGroupIdForTab(tabId: string): EditorGroupId | undefined {
    for (const [groupId, group] of this.groups) {
      if (group.findTab(tabId)) return groupId;
    }
    return undefined;
  }

  getFocusedGroupId(): EditorGroupId {
    return this.focusedGroupId;
  }

  getFocusedGroup(): EditorServiceImpl {
    return this.getGroup(this.focusedGroupId);
  }

  setFocusedGroup(id: EditorGroupId): void {
    if (this.focusedGroupId === id || !this.groups.has(id)) return;
    this.focusedGroupId = id;
    this.syncEditorHost();
    this.fireDidChange();
    this.fireAnyGroupDidChange();
  }

  isGroupLocked(id: EditorGroupId): boolean {
    return this.getGroup(id).isLocked();
  }

  toggleGroupLock(id: EditorGroupId): void {
    this.getGroup(id).toggleLocked();
    this.fireAnyGroupDidChange();
  }

  /**
   * Where a file opened from elsewhere (Explorer, search, "go to definition", ...) should
   * land. Normally that's the focused group — but a locked group is meant to keep showing
   * what the user pinned it to, so redirect to another unlocked group, or split a fresh one
   * off it if every existing group is locked (mirrors VS Code's editor-group-lock behavior).
   */
  private resolveOpenTargetGroup(): EditorServiceImpl {
    const focused = this.getGroup(this.focusedGroupId);
    if (!focused.isLocked()) return focused;

    for (const [id, group] of this.groups) {
      if (id !== this.focusedGroupId && !group.isLocked()) {
        this.setFocusedGroup(id);
        return group;
      }
    }

    const newGroupId = this.splitGroup(this.focusedGroupId, "right");
    return this.getGroup(newGroupId);
  }

  /** Splits `sourceId` into two groups, focuses the new one, and returns its id. */
  splitGroup(sourceId: EditorGroupId, direction: "right"): EditorGroupId {
    const splitDirection: SplitDirection = direction === "right" ? "row" : "row";
    const newGroupId = createGroupId();
    const newGroup = new EditorServiceImpl();
    // `enablePreviewEditors` is meant to be a global setting, not per-group —
    // seed it from the source group so a fresh split doesn't silently reset it.
    newGroup.setEnablePreviewEditors(
      this.getGroup(sourceId).getEnablePreviewEditors(),
    );
    // Register before ensureInitialTab(): it may call openUntitled(), which
    // needs the untitled-label factory registerGroup() configures.
    this.registerGroup(newGroupId, newGroup, sourceId);
    newGroup.ensureInitialTab();
    this.layout = splitLeaf(this.layout, sourceId, splitDirection, newGroupId);
    this.focusedGroupId = newGroupId;
    this.syncEditorHost();
    this.fireDidChange();
    this.fireAnyGroupDidChange();
    return newGroupId;
  }

  /**
   * Moves an existing tab from one group into another *existing* group (drag-to-merge). Keeps
   * the tab's id (see `EditorServiceImpl.extractTab`'s doc comment for why — other services key
   * their own state by tabId). No-op if source and target are the same group, or the tab isn't
   * found. Closes the source group afterward if it's now empty.
   */
  moveTabToGroup(
    tabId: string,
    fromGroupId: EditorGroupId,
    toGroupId: EditorGroupId,
    index?: number,
  ): void {
    if (fromGroupId === toGroupId) return;
    const fromGroup = this.groups.get(fromGroupId);
    const toGroup = this.groups.get(toGroupId);
    if (!fromGroup || !toGroup) return;
    this.moveAsOneStep(() => {
      const entry = fromGroup.extractTab(tabId);
      if (!entry) return;

      toGroup.insertTab(entry, index);
      this.focusedGroupId = toGroupId;
      this.collapseIfEmpty(fromGroupId, fromGroup);
    });
  }

  /**
   * Moves `tabId` out of `fromGroupId` into a brand-new group split off from `referenceGroupId`
   * (drag-to-split) — `position` controls which side of the reference group the new group lands
   * on. Closes the source group afterward if it's now empty. Returns the new group's id, or
   * `null` if the tab wasn't found.
   */
  moveTabToNewSplit(
    tabId: string,
    fromGroupId: EditorGroupId,
    referenceGroupId: EditorGroupId,
    direction: SplitDirection,
    position: "before" | "after",
  ): EditorGroupId | null {
    const fromGroup = this.groups.get(fromGroupId);
    if (!fromGroup || !fromGroup.getTabs().some((tab) => tab.id === tabId)) return null;

    const newGroupId = createGroupId();
    this.moveAsOneStep(() => {
      const entry = fromGroup.extractTab(tabId)!;
      const newGroup = new EditorServiceImpl();
      newGroup.setEnablePreviewEditors(fromGroup.getEnablePreviewEditors());
      // Register before insertTab(): registerGroup() wires the untitled-label factory and
      // change listeners other code assumes are present as soon as the group exists.
      this.registerGroup(newGroupId, newGroup, fromGroupId);
      newGroup.insertTab(entry);
      this.layout = splitLeaf(
        this.layout,
        referenceGroupId,
        direction,
        newGroupId,
        position,
      );
      this.focusedGroupId = newGroupId;
      this.collapseIfEmpty(fromGroupId, fromGroup);
    });
    return newGroupId;
  }

  /**
   * Runs a tab move with change notifications held back until it is complete. Between leaving
   * one group and entering the other the tab belongs to neither; a listener seeing that would
   * treat it as closed and drop its per-tab state (e.g. which connection an editor is bound to).
   */
  private moveAsOneStep(move: () => void): void {
    this.isRebuildingGroups = true;
    try {
      move();
    } finally {
      this.isRebuildingGroups = false;
    }
    this.syncEditorHost();
    this.fireDidChange();
    this.fireAnyGroupDidChange();
  }

  /** Closes `id`. No-op when it is the last remaining group. */
  closeGroup(id: EditorGroupId): void {
    if (this.getGroupIds().length <= 1) return;
    const nextLayout = removeLeaf(this.layout, id);
    if (!nextLayout) return;

    this.layout = nextLayout;
    if (this.focusedGroupId === id) {
      this.focusedGroupId = this.getGroupIds()[0]!;
    }
    // Update the focused ID before notifying removal listeners. Some of those
    // listeners derive context from the focused group synchronously.
    this.unregisterGroup(id);
    this.syncEditorHost();
    this.fireDidChange();
    this.fireAnyGroupDidChange();
  }

  /** Closes a tab; if that empties the group, closes the group too (unless it's the last one). */
  closeTab(groupId: EditorGroupId, tabId: string): void {
    const group = this.getGroup(groupId);
    group.closeTab(tabId);
    this.collapseIfEmpty(groupId, group);
  }

  closeActiveTab(groupId: EditorGroupId): void {
    const group = this.getGroup(groupId);
    const active = group.getActiveTab();
    if (!active) return;
    group.closeTab(active.id);
    this.collapseIfEmpty(groupId, group);
  }

  closeAllTabsInGroup(groupId: EditorGroupId): void {
    const group = this.getGroup(groupId);
    group.closeAllTabs();
    this.collapseIfEmpty(groupId, group);
  }

  private collapseIfEmpty(groupId: EditorGroupId, group: EditorServiceImpl): void {
    if (group.getTabs().length > 0) return;
    if (this.getGroupIds().length > 1) {
      this.closeGroup(groupId);
    }
    // Sole remaining group: leave it with 0 tabs — EditorArea already
    // renders an empty state rather than inventing a new Untitled tab.
  }

  setSplitRatio(splitId: string, sizes: number[]): void {
    this.layout = resizeSplit(this.layout, splitId, sizes);
    this.fireDidChange();
    this.fireAnyGroupDidChange();
  }

  /**
   * Opens a file, revealing/focusing it in whichever group already has it
   * open instead of creating a duplicate tab pointing at the same Monaco model.
   */
  openFile(path: string, content: string, preview?: boolean): string {
    const existing = this.revealByUri(path, preview);
    if (existing) return existing;
    return this.resolveOpenTargetGroup().openFile(path, content, preview);
  }

  openEditor(input: OpenEditorInput): string {
    if (input.uri) {
      const existing = this.revealByUri(input.uri, input.preview);
      if (existing) return existing;
    }
    return this.resolveOpenTargetGroup().openEditor(input);
  }

  private revealByUri(uri: string, preview?: boolean): string | null {
    for (const [groupId, group] of this.groups) {
      const tab = group.getTabs().find((item) => item.uri === uri);
      if (!tab) continue;
      this.setFocusedGroup(groupId);
      group.setActiveTab(tab.id);
      if (!preview) group.pinTab(tab.id);
      return tab.id;
    }
    return null;
  }

  prepareSessionRestore(): void {
    this.getFocusedGroup().prepareSessionRestore();
  }

  captureSessionSnapshot(): EditorSessionSnapshotV2 {
    return {
      version: 2,
      savedAt: Date.now(),
      layout: this.layout,
      focusedGroupId: this.focusedGroupId,
      groups: [...this.groups.entries()].map(([groupId, group]) => ({
        groupId,
        ...group.captureSessionSnapshot(),
      })),
    };
  }

  /**
   * Replace all groups with a Hot Exit snapshot. Falls back to a single
   * fresh group (which opens Untitled) when `snapshot` is null/empty/corrupt.
   */
  applySessionSnapshot(snapshot: EditorSessionSnapshotV2 | null): void {
    // While groups are torn down and rebuilt below, `this.focusedGroupId`
    // transiently points at an already-unregistered group — each group's own
    // onDidChange (fired by its applySessionSnapshot) would otherwise trigger
    // syncEditorHost()/getFocusedGroup() against that dangling id and throw.
    this.isRebuildingGroups = true;
    try {
      for (const id of [...this.groups.keys()]) {
        this.unregisterGroup(id);
      }

      if (!snapshot || !this.restoreFromSnapshot(snapshot)) {
        const id = createGroupId();
        this.layout = createInitialLayout(id);
        this.focusedGroupId = id;
        const group = new EditorServiceImpl();
        this.registerGroup(id, group);
        group.applySessionSnapshot(null);
      }
    } finally {
      this.isRebuildingGroups = false;
    }

    this.syncEditorHost();
    this.fireDidChange();
    this.fireAnyGroupDidChange();
  }

  /** Returns false (no groups registered) when the snapshot's layout/groups don't line up. */
  private restoreFromSnapshot(snapshot: EditorSessionSnapshotV2): boolean {
    const layoutGroupIds = collectGroupIds(snapshot.layout);
    const snapshotGroupIds = new Set(snapshot.groups.map((entry) => entry.groupId));
    const isConsistent =
      layoutGroupIds.length > 0 &&
      layoutGroupIds.length === snapshotGroupIds.size &&
      layoutGroupIds.every((id) => snapshotGroupIds.has(id));
    if (!isConsistent) return false;

    for (const groupSnapshot of snapshot.groups) {
      const group = new EditorServiceImpl();
      this.registerGroup(groupSnapshot.groupId, group);
      group.applySessionSnapshot(groupSnapshot);
    }
    this.layout = snapshot.layout;
    this.focusedGroupId = this.groups.has(snapshot.focusedGroupId)
      ? snapshot.focusedGroupId
      : layoutGroupIds[0]!;
    return true;
  }

  /** `enablePreviewEditors` is a global setting mirrored onto every group instance. */
  setEnablePreviewEditors(enabled: boolean): void {
    for (const group of this.groups.values()) {
      group.setEnablePreviewEditors(enabled);
    }
  }

  toggleEnablePreviewEditors(): void {
    this.setEnablePreviewEditors(!this.getFocusedGroup().getEnablePreviewEditors());
  }

  onDidChange(listener: EditorGroupsChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Like {@link onDidChange}, but fires for every group's own change, not
   * just the focused group's — required for session persistence, which must
   * capture edits made in an unfocused pane too.
   */
  onDidChangeAnyGroup(listener: EditorGroupsChangeListener): () => void {
    this.anyGroupListeners.add(listener);
    return () => this.anyGroupListeners.delete(listener);
  }

  /** Fires once a new group is registered (initial group, split, or session restore). */
  onDidAddGroup(listener: GroupLifecycleAddListener): () => void {
    this.addListeners.add(listener);
    return () => this.addListeners.delete(listener);
  }

  /** Fires once a group is torn down (close, or session-restore rebuild). */
  onDidRemoveGroup(listener: GroupLifecycleRemoveListener): () => void {
    this.removeListeners.add(listener);
    return () => this.removeListeners.delete(listener);
  }

  private fireDidChange(): void {
    // See applySessionSnapshot: layout/groups are transiently inconsistent
    // mid-rebuild, so external listeners must not observe intermediate state.
    if (this.isRebuildingGroups) return;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("[EditorGroupsService] onDidChange listener failed", error);
      }
    }
  }

  private fireAnyGroupDidChange(): void {
    if (this.isRebuildingGroups) return;
    for (const listener of this.anyGroupListeners) {
      try {
        listener();
      } catch (error) {
        console.error("[EditorGroupsService] onDidChangeAnyGroup listener failed", error);
      }
    }
  }
}

export const EditorGroupsService = new EditorGroupsServiceImpl();
