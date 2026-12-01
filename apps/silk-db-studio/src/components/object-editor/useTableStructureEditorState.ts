import { useCallback, useEffect, useMemo, useState } from "react";
import type { MetadataColumn } from "@silk-studio/db-protocol";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { AppNotificationService } from "@silk-studio/workbench/services/notifications/appNotificationService.ts";
import { EditorService } from "@silk-studio/editor/services/editor/editorServiceFacade.ts";
import {
  bridgeGetTableComment,
  bridgeListColumns,
} from "../../services/connection/connectionBridge";
import { bridgeListPrimaryKeys } from "../../services/connection/connectionPrimaryKeysBridge";
import { formatErrorMessage } from "../../services/formatErrorMessage";
import { ConfirmDialogService } from "../../services/ui/confirmDialogService";
import type { ObjectEditorRef } from "../../services/connection/objectEditorConstants";
import type { ConnectionDriverId } from "../../services/connection/connectionTypes";
import {
  diffTableStructure,
  type EditableColumnDraft,
  type OriginalColumnRow,
  type TableStructureChangeSet,
} from "../../services/connection/tableStructureDiff";
import {
  getTableStructureSaveBlockedReason,
  openTableStructureSaveDialog,
} from "../../services/connection/tableStructureSaveService";
import { TableStructureRefreshService } from "../../services/connection/tableStructureRefreshService";
import { ConnectionService } from "../../services/connection/connectionService";
import {
  getCachedObjectPreview,
  setCachedObjectPreview,
} from "../../services/connection/objectPreviewCache";

type CachedTableStructure = {
  columns: MetadataColumn[];
  primaryKeyOrders: Map<string, number>;
  tableComment: string | null;
};

type LoadStatus = "loading" | "error" | "ready";

/**
 * All state and actions for the table structure editor — shared by {@link TableStructureEditor}
 * (the Columns tab's grid: Add Column + per-row edits) and {@link ObjectEditorHeader} (table
 * name/comment fields + Save/Discard/Refresh, which act on the table as a whole regardless of
 * which Properties section is active). Lives in one hook, owned by `PropertiesView`, so both
 * consumers share one diff/dirty state instead of racing two independent copies.
 */
export type TableStructureEditorState = {
  status: LoadStatus;
  errorMessage: string | null;
  driverId: ConnectionDriverId;
  editedColumns: EditableColumnDraft[];
  /** One-based PK position supplied by JDBC metadata (the agent orders KEY_SEQ before returning). */
  primaryKeyOrders: Map<string, number>;
  pendingDeleteRowIds: Set<string>;
  editedTableName: string;
  editedTableComment: string | null;
  changes: TableStructureChangeSet;
  isDirty: boolean;
  blockedReason: string | null;
  setEditedTableName: (name: string) => void;
  setEditedTableComment: (comment: string | null) => void;
  updateColumn: (rowId: string, patch: Partial<EditableColumnDraft>) => void;
  addColumn: () => void;
  duplicateColumn: (draft: EditableColumnDraft) => void;
  toggleDrop: (draft: EditableColumnDraft) => void;
  discard: () => void;
  refresh: () => void;
  save: () => Promise<void>;
};

function draftFromColumn(rowId: string, column: MetadataColumn): EditableColumnDraft {
  return {
    rowId,
    name: column.name,
    typeName: column.typeName ?? "",
    length: column.columnSize,
    scale: column.decimalDigits,
    nullable: column.nullable ?? true,
    defaultValue: column.defaultValue ?? null,
    comment: column.comment ?? null,
    origin: column,
    readOnlyReason: column.autoIncrement
      ? "autoIncrement"
      : column.generated
        ? "generated"
        : undefined,
  };
}

function newColumnDraft(): EditableColumnDraft {
  return {
    rowId: crypto.randomUUID(),
    name: "",
    typeName: "",
    length: undefined,
    scale: undefined,
    nullable: true,
    defaultValue: null,
    comment: null,
    origin: null,
  };
}

export type UseTableStructureEditorStateParams = {
  objectRef: ObjectEditorRef;
  tabId: string;
  driverId: ConnectionDriverId | undefined;
  /** False when this object/driver combination doesn't support structure editing — no fetch happens. */
  enabled: boolean;
};

/** Returns `undefined` when `enabled` is false or the driver isn't known yet. */
export function useTableStructureEditorState(
  params: UseTableStructureEditorStateParams,
): TableStructureEditorState | undefined {
  const { objectRef, tabId, driverId, enabled } = params;
  const { t } = useI18n();

  const [status, setStatus] = useState<LoadStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [originalColumns, setOriginalColumns] = useState<OriginalColumnRow[]>([]);
  const [primaryKeyOrders, setPrimaryKeyOrders] = useState<Map<string, number>>(new Map());
  const [editedColumns, setEditedColumns] = useState<EditableColumnDraft[]>([]);
  const [pendingDeleteRowIds, setPendingDeleteRowIds] = useState<Set<string>>(new Set());

  const [originalTableComment, setOriginalTableComment] = useState<string | null>(null);
  const [editedTableName, setEditedTableName] = useState(objectRef.objectName);
  const [editedTableComment, setEditedTableComment] = useState<string | null>(null);

  const load = useCallback(async (forceRefresh = false): Promise<void> => {
    setStatus("loading");
    try {
      let metadata = forceRefresh
        ? undefined
        : getCachedObjectPreview<CachedTableStructure>("tableStructure", objectRef);
      if (!metadata) {
        const [columnsResult, primaryKeysResult, commentResult] = await Promise.all([
          bridgeListColumns(
            objectRef.profileId,
            objectRef.schemaName,
            objectRef.objectName,
            objectRef.catalogName ?? undefined,
          ),
          bridgeListPrimaryKeys(
            objectRef.profileId,
            objectRef.schemaName,
            objectRef.objectName,
            objectRef.catalogName ?? undefined,
          ),
          bridgeGetTableComment(
            objectRef.profileId,
            objectRef.schemaName,
            objectRef.objectName,
            objectRef.catalogName ?? undefined,
          ).catch(() => ({ comment: undefined })),
        ]);
        metadata = {
          columns: columnsResult.columns,
          primaryKeyOrders: new Map(
            primaryKeysResult.keys.map((key, index) => [key.name.toLowerCase(), index + 1]),
          ),
          tableComment: commentResult.comment ?? null,
        };
        setCachedObjectPreview("tableStructure", objectRef, metadata);
      }

      const rows: OriginalColumnRow[] = [];
      const drafts: EditableColumnDraft[] = [];
      for (const column of metadata.columns) {
        const rowId = crypto.randomUUID();
        rows.push({ rowId, column });
        drafts.push(draftFromColumn(rowId, column));
      }

      setOriginalColumns(rows);
      setEditedColumns(drafts);
      setPendingDeleteRowIds(new Set());
      setPrimaryKeyOrders(new Map(metadata.primaryKeyOrders));
      setOriginalTableComment(metadata.tableComment);
      setEditedTableName(objectRef.objectName);
      setEditedTableComment(metadata.tableComment);
      setStatus("ready");
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, t("app.columns.loadFailed")));
      setStatus("error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objectRef.profileId, objectRef.schemaName, objectRef.objectName, objectRef.catalogName]);

  useEffect(() => {
    if (!enabled || !driverId) return;
    void load();
  }, [enabled, driverId, load]);

  useEffect(() => {
    return TableStructureRefreshService.onDidRequest((ref) => {
      if (
        ref.profileId === objectRef.profileId &&
        ref.schemaName === objectRef.schemaName &&
        ref.objectName === objectRef.objectName &&
        ref.catalogName === objectRef.catalogName
      ) {
        void load(true);
      }
    });
  }, [objectRef, load]);

  const visibleEditedColumns = useMemo(
    () => editedColumns.filter((c) => !pendingDeleteRowIds.has(c.rowId)),
    [editedColumns, pendingDeleteRowIds],
  );

  const changes = useMemo<TableStructureChangeSet>(() => {
    if (!driverId) {
      return { tableRename: null, tableComment: null, columns: [], isEmpty: true };
    }
    return diffTableStructure({
      driverId,
      originalColumns,
      editedColumns: visibleEditedColumns,
      originalTableName: objectRef.objectName,
      editedTableName,
      originalTableComment,
      editedTableComment,
    });
  }, [
    driverId,
    originalColumns,
    visibleEditedColumns,
    objectRef.objectName,
    editedTableName,
    originalTableComment,
    editedTableComment,
  ]);

  const isDirty = !changes.isEmpty;
  const blockedReason = getTableStructureSaveBlockedReason(objectRef);

  useEffect(() => {
    let wasConnecting = ConnectionService.getState().connectingProfileIds.includes(
      objectRef.profileId,
    );
    return ConnectionService.onDidChange(() => {
      const connection = ConnectionService.getState();
      const isConnecting = connection.connectingProfileIds.includes(objectRef.profileId);
      if (
        wasConnecting &&
        !isConnecting &&
        ConnectionService.isConnected(objectRef.profileId) &&
        !isDirty
      ) {
        void load();
      }
      wasConnecting = isConnecting;
    });
  }, [objectRef.profileId, isDirty, load]);

  // Structure edits live outside Monaco's text model. Mirror their dirty state to the editor
  // tab so its shared close guard also protects object-editor tabs.
  useEffect(() => {
    EditorService.setTabDirtyOverride(tabId, isDirty);
  }, [tabId, isDirty]);

  const updateColumn = useCallback((rowId: string, patch: Partial<EditableColumnDraft>): void => {
    setEditedColumns((prev) =>
      prev.map((draft) => (draft.rowId === rowId ? { ...draft, ...patch } : draft)),
    );
  }, []);

  const toggleDrop = useCallback((draft: EditableColumnDraft): void => {
    if (draft.origin === null) {
      setEditedColumns((prev) => prev.filter((d) => d.rowId !== draft.rowId));
      return;
    }
    setPendingDeleteRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(draft.rowId)) {
        next.delete(draft.rowId);
      } else {
        next.add(draft.rowId);
      }
      return next;
    });
  }, []);

  const addColumn = useCallback((): void => {
    setEditedColumns((prev) => [...prev, newColumnDraft()]);
  }, []);

  const duplicateColumn = useCallback((draft: EditableColumnDraft): void => {
    setEditedColumns((prev) => {
      const index = prev.findIndex((column) => column.rowId === draft.rowId);
      const copy: EditableColumnDraft = {
        ...draft,
        rowId: crypto.randomUUID(),
        name: "",
        origin: null,
        readOnlyReason: undefined,
      };
      const next = [...prev];
      next.splice(index + 1, 0, copy);
      return next;
    });
  }, []);

  const reloadAfterConfirm = useCallback(async (title: string, message: string, confirmLabel: string) => {
    if (isDirty) {
      const confirmed = await ConfirmDialogService.confirm({ title, message, confirmLabel, danger: true });
      if (!confirmed) return;
    }
    void load(true);
  }, [isDirty, load]);

  const discard = useCallback(() => {
    const label = t("app.tableStructure.discard");
    void reloadAfterConfirm(label, t("app.tableStructure.discardConfirm"), label);
  }, [reloadAfterConfirm, t]);

  const refresh = useCallback(() => {
    const label = t("app.tableStructure.refresh");
    void reloadAfterConfirm(label, t("app.tableStructure.refreshConfirm"), label);
  }, [reloadAfterConfirm, t]);

  const save = useCallback(async (): Promise<void> => {
    try {
      const saved = await openTableStructureSaveDialog(
        tabId,
        objectRef,
        changes,
        originalColumns.length,
      );
      if (saved) {
        await load();
      }
    } catch (error) {
      AppNotificationService.show(
        formatErrorMessage(error, t("app.tableStructure.saveFailed")),
        "error",
      );
    }
  }, [tabId, objectRef, changes, originalColumns.length, load, t]);

  if (!enabled || !driverId) {
    return undefined;
  }

  return {
    status,
    errorMessage,
    driverId,
    editedColumns,
    primaryKeyOrders,
    pendingDeleteRowIds,
    editedTableName,
    editedTableComment,
    changes,
    isDirty,
    blockedReason,
    setEditedTableName,
    setEditedTableComment,
    updateColumn,
    addColumn,
    duplicateColumn,
    toggleDrop,
    discard,
    refresh,
    save,
  };
}
