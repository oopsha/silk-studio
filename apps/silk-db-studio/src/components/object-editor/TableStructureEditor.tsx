import { useState } from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useConfiguration } from "@silk-studio/workbench/platform/configuration/useConfiguration.ts";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { classifyColumnSize } from "../../services/connection/tableColumnTypeFormat";
import type { EditableColumnDraft } from "../../services/connection/tableStructureDiff";
import ColumnTypeGridEditor from "./ColumnTypeGridEditor";
import ColumnGrid, { type ColumnGridColumn, type ColumnGridRowStatus } from "./ColumnGrid";
import type { TableStructureEditorState } from "./useTableStructureEditorState";
import "./TableStructureEditor.css";

type Props = { state: TableStructureEditorState };

function TableStructureEditor({ state }: Props) {
  const { t } = useI18n();
  const configuration = useConfiguration();
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<string[]>([]);
  const isSqlite = state.driverId === "sqlite";
  const showComment = !isSqlite || configuration["experimental.sqliteComments.enabled"];
  const rows = state.editedColumns;
  const canEdit = (row: EditableColumnDraft) =>
    !state.blockedReason && !row.readOnlyReason && !state.pendingDeleteRowIds.has(row.rowId);
  const editText = (field: "name" | "defaultValue" | "comment", readOnly = false) => ({
    enabled: (row: EditableColumnDraft) => canEdit(row) && !readOnly && !(isSqlite && row.origin && field === "defaultValue"),
    value: (row: EditableColumnDraft) => row[field] ?? "",
    apply: (row: EditableColumnDraft, value: unknown) =>
      state.updateColumn(row.rowId, { [field]: field !== "name" && String(value ?? "") === "" ? null : String(value ?? "") }),
  });
  // Selected rows that can be dropped; new rows are removed outright, existing ones are marked.
  const droppableRows = state.blockedReason
    ? []
    : rows.filter((row) => selectedRowIds.includes(row.rowId) && !row.readOnlyReason);
  const deletedCount = state.pendingDeleteRowIds.size;
  const newCount = rows.filter((row) => row.origin === null).length;
  // Changed cells per existing column, taken from the same diff that Save applies.
  const changedCells = new Map<string, number>();
  for (const change of state.changes.columns) {
    if (change.op !== "alter") continue;
    const { draft, original } = change;
    const typeCells = change.type
      ? Math.max(1, [
          draft.typeName !== (original.typeName ?? ""),
          draft.length !== original.columnSize,
          draft.scale !== original.decimalDigits,
        ].filter(Boolean).length)
      : 0;
    const otherCells = [change.renamed, change.nullable, change.defaultValue, change.comment].filter(Boolean).length;
    changedCells.set(change.rowId, typeCells + otherCells);
  }
  const dirtyCount = [...changedCells.values()].reduce((sum, count) => sum + count, 0);
  const rowStatus = (row: EditableColumnDraft): ColumnGridRowStatus | undefined => {
    if (state.pendingDeleteRowIds.has(row.rowId)) return "deleted";
    if (row.origin === null) return "new";
    return changedCells.has(row.rowId) ? "dirty" : undefined;
  };
  const badge = (kind: "dirty" | "deleted" | "new", count: number, label: string, title?: string) =>
    count > 0 ? (
      <span className={`query-result-grid__badge query-result-grid__badge--${kind}`} title={title?.replace("{n}", String(count))}>
        {label.replace("{n}", String(count))}
      </span>
    ) : null;
  const columns: ColumnGridColumn<EditableColumnDraft>[] = [
    { field: "name", title: t("app.columns.name"), width: 190, value: (row) => row.name, edit: editText("name") },
    { field: "pk", title: t("app.columns.primaryKeyOrder"), width: 90, numeric: true,
      value: (row) => String(state.primaryKeyOrders.get(row.name.toLowerCase()) ?? "") },
    { field: "typeName", title: t("app.columns.type"), width: 180, value: (row) => row.typeName,
      edit: {
        enabled: (row) => canEdit(row) && !(isSqlite && row.origin !== null),
        value: (row) => row.typeName,
        apply: (row, value) => state.updateColumn(row.rowId, { typeName: String(value ?? "") }),
        editor: ColumnTypeGridEditor,
        editorParams: { driverId: state.driverId, placeholder: t("app.tableStructure.selectType") },
      } },
  ];
  if (!isSqlite) {
    columns.push({ field: "length", title: t("app.tableStructure.length"), width: 85, numeric: true,
      value: (row) => String(row.length ?? ""),
      edit: {
        enabled: (row) => canEdit(row) && classifyColumnSize(row.typeName) !== "unsized",
        value: (row) => row.length ?? null,
        apply: (row, value) => state.updateColumn(row.rowId, { length: value === "" || value == null ? undefined : Number(value) }),
        editor: "agNumberCellEditor",
      } });
    columns.push({ field: "scale", title: t("app.tableStructure.scale"), width: 85, numeric: true,
      value: (row) => String(row.scale ?? ""),
      edit: {
        enabled: (row) => canEdit(row) && classifyColumnSize(row.typeName) === "sized-numeric",
        value: (row) => row.scale ?? null,
        apply: (row, value) => state.updateColumn(row.rowId, { scale: value === "" || value == null ? undefined : Number(value) }),
        editor: "agNumberCellEditor",
      } });
  }
  columns.push({ field: "nullable", title: t("app.columns.nullable"), width: 90,
    value: (row) => isSqlite && row.origin ? row.nullable ? "NULL" : "NOT NULL" :
      row.nullable ? t("app.columns.yes") : t("app.columns.no"),
    edit: {
      enabled: (row) => canEdit(row) && !(isSqlite && row.origin !== null),
      value: (row) => row.nullable ? t("app.columns.yes") : t("app.columns.no"),
      apply: (row, value) => state.updateColumn(row.rowId, { nullable: value === t("app.columns.yes") }),
      editor: "agSelectCellEditor",
      editorParams: { values: [t("app.columns.yes"), t("app.columns.no")] },
    } });
  columns.push({ field: "defaultValue", title: t("app.columns.defaultValue"), width: 160,
    value: (row) => row.defaultValue ?? "", edit: editText("defaultValue") });
  if (showComment) columns.push({ field: "comment", title: t("app.columns.comment"), width: 220,
    value: (row) => row.comment ?? "", edit: editText("comment", isSqlite) });

  if (state.status === "loading") return <div className="table-structure-editor__status">{t("app.columns.loading")}</div>;
  if (state.status === "error") return <div className="table-structure-editor__status table-structure-editor__status--error">{state.errorMessage}</div>;

  return <ColumnGrid rows={rows} columns={columns} filename="table-columns" exportName={`${state.editedTableName}-columns`}
    onSelectedRows={(selected) => setSelectedRowIds(selected.map((row) => row.rowId))}
    rowStatus={rowStatus}
    badges={<>
      {badge("dirty", dirtyCount, t("app.query.badgeUnsaved"), t("app.query.dirtyCellsTitle"))}
      {badge("deleted", deletedCount, t("app.query.badgeDeleted"))}
      {badge("new", newCount, t("app.query.badgeNew"))}
    </>}
    onFocusedRow={(row) => setSelectedRowId(row.rowId)}
    actions={<>
    <button title={t("app.tableStructure.addColumn")} aria-label={t("app.tableStructure.addColumn")}
      disabled={!!state.blockedReason} onClick={state.addColumn}><Codicon name="add" /></button>
    <button title={t("app.tableStructure.duplicateColumn")} aria-label={t("app.tableStructure.duplicateColumn")} disabled={!!state.blockedReason || !selectedRowId}
      onClick={() => { const row = rows.find((item) => item.rowId === selectedRowId); if (row) state.duplicateColumn(row); }}><Codicon name="files" /></button>
    <button title={t("app.tableStructure.toggleDropTitle")} aria-label={t("app.tableStructure.dropColumn")} disabled={droppableRows.length === 0}
      onClick={() => droppableRows.forEach(state.toggleDrop)}><Codicon name="trash" /></button>
  </>} />;
}

export default TableStructureEditor;
