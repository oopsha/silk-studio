import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { AllCommunityModule, ModuleRegistry, themeQuartz, type ColDef, type ApplyColumnStateParams, type GridApi, type IRowNode, type CellContextMenuEvent, type CellMouseDownEvent, type CellMouseOverEvent, type CellDoubleClickedEvent, type NavigateToNextCellParams } from "ag-grid-community";
import { AgGridReact } from "ag-grid-react";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { isTauri } from "@tauri-apps/api/core";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { applyPinState } from "../../services/query/gridPinAnimation";
import { syncPinnedMarkerTitle } from "../../services/query/pinnedMarkerTooltip";
import { useConfiguration } from "@silk-studio/workbench/platform/configuration/useConfiguration.ts";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { AppNotificationService } from "@silk-studio/workbench/services/notifications/appNotificationService.ts";
import { resolveEffectiveColorTheme } from "@silk-studio/ui/platform/colorTheme.ts";
import { toCsv, toTsv } from "../../services/query/queryResultFormat";
import { ColumnGridOwnerContext, registerColumnGridTarget } from "../../services/query/columnGridCommandService";
import type { ExportFormat } from "../../services/query/queryResultGridService";
import ContextMenu, { type ContextMenuItem } from "../common/ContextMenu";
import { exportMenuItems } from "../common/exportMenuItems";
import { selectDraggedRows } from "../../services/query/dragRowSelection";
// Status badges are the query result grid's.
import "../layout/Panel/QueryResultGrid.css";
import "./ColumnGrid.css";

ModuleRegistry.registerModules([AllCommunityModule]);

export type ColumnGridRow = { rowId: string; [key: string]: unknown };
export type ColumnGridColumn<Row extends ColumnGridRow> = {
  field: string;
  title: string;
  width?: number;
  /** Written to Excel as a number rather than as text. */
  numeric?: boolean;
  value: (row: Row) => string;
  render?: ColDef<Row>["cellRenderer"];
  edit?: {
    enabled: (row: Row) => boolean;
    value: (row: Row) => unknown;
    apply: (row: Row, value: unknown) => void;
    editor?: ColDef<Row>["cellEditor"];
    editorParams?: ColDef<Row>["cellEditorParams"];
  };
};

/** An unsaved state of a row, drawn the same way as in the query result grid. */
export type ColumnGridRowStatus = "new" | "dirty" | "deleted";

// Module-level on purpose: AG Grid compares options by reference, and a new object on every
// render makes it rebuild the columns, resetting any width the user dragged.
const DEFAULT_COL_DEF: ColDef = {
  sortable: true, filter: "agTextColumnFilter", floatingFilter: true,
  filterParams: { buttons: ["reset"], debounceMs: 0 }, resizable: true, suppressHeaderMenuButton: true,
};
const ROW_SELECTION = { mode: "multiRow", checkboxes: false, headerCheckbox: false, enableClickSelection: false } as const;

/** Widest an automatic fit may make a column; a long comment would otherwise fill the screen. */
const MAX_AUTO_WIDTH = 480;

type Selection = { anchorRow: number; focusRow: number; anchorColumn: number; focusColumn: number };

type Props<Row extends ColumnGridRow> = {
  rows: Row[];
  columns: ColumnGridColumn<Row>[];
  /** Identifies the saved column layout. */
  filename: string;
  /** Base name offered for exported files; defaults to `filename`. */
  exportName?: string;
  actions?: React.ReactNode;
  /** Shown after the row count. */
  badges?: React.ReactNode;
  onSelectedRows?: (rows: Row[]) => void;
  rowStatus?: (row: Row) => ColumnGridRowStatus | undefined;
  onFocusedRow?: (row: Row) => void;
};

export default function ColumnGrid<Row extends ColumnGridRow>({ rows, columns, filename, exportName, actions, badges, onSelectedRows, rowStatus, onFocusedRow }: Props<Row>) {
  const { t } = useI18n();
  const configuration = useConfiguration();
  const owner = useContext(ColumnGridOwnerContext);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [exportMenu, setExportMenu] = useState<{ top: number; left: number } | null>(null);
  const [cellMenu, setCellMenu] = useState<{ top: number; left: number } | null>(null);
  const [headerMenu, setHeaderMenu] = useState<{
    top: number; left: number; colId: string; pinned: boolean; sorted: boolean; anyPinned: boolean;
  } | null>(null);
  const apiRef = useRef<GridApi<Row> | null>(null);
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const selectionRef = useRef<Selection | null>(null);
  const draggingRef = useRef(false);
  /** Row the drag last reached, and the rows a Ctrl/Cmd drag adds to. */
  const dragRowRef = useRef<number | null>(null);
  const dragKeptRowsRef = useRef<IRowNode<Row>[]>([]);
  const applyingLayoutRef = useRef(false);
  const [filterActive, setFilterActive] = useState(false);
  const [sortActive, setSortActive] = useState(false);
  const [layoutDirty, setLayoutDirty] = useState(false);
  const [hasLayout, setHasLayout] = useState(false);
  const layoutKey = `silk.columnGrid.layout.${filename}.${columns.map((column) => column.field).join(".")}`;

  useEffect(() => {
    const stop = () => { draggingRef.current = false; };
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);

  const colorTheme = resolveEffectiveColorTheme(configuration["workbench.colorTheme"]);
  const palette = colorTheme === "light"
    ? { background: "#fafafd", foreground: "#202020", header: "#fafafd", odd: "#f5f5f7", hover: "rgba(0,0,0,.06)", border: "#f0f1f2", input: "#fff", inputBorder: "#e8e8ec", selected: "rgba(0,105,204,.15)" }
    : { background: "#191a1b", foreground: "#bfbfbf", header: "#202122", odd: "#1e1f20", hover: "#242526", border: "#2a2b2c", input: "#121314", inputBorder: "#333536", selected: "rgba(57,148,188,.22)" };
  const rowHeight = configuration["queryResult.rowHeight"];
  const fontSize = configuration["queryResult.fontSize"];
  const pinAnimation = configuration["queryResult.pinAnimation"];
  const applyPin = (api: GridApi, params: ApplyColumnStateParams) => applyPinState(api, params, pinAnimation);
  const theme = useMemo(() => themeQuartz.withParams({
    backgroundColor: palette.background, dataBackgroundColor: palette.background,
    foregroundColor: palette.foreground, borderColor: palette.border,
    headerBackgroundColor: palette.header, headerTextColor: palette.foreground,
    headerFontWeight: 600, headerRowBorder: false, headerColumnBorder: false,
    oddRowBackgroundColor: palette.odd, rowBorder: false, rowHoverColor: palette.hover,
    selectedRowBackgroundColor: palette.selected, inputBackgroundColor: palette.input,
    inputTextColor: palette.foreground, inputBorder: { color: palette.inputBorder },
    fontFamily: "inherit", fontSize, headerFontSize: fontSize, cellHorizontalPadding: 8,
    rowHeight, headerHeight: rowHeight + 2,
  }), [colorTheme, rowHeight, fontSize]);

  const fields = useMemo(() => columns.filter((column) => column.field !== "action").map((column) => column.field), [columns]);
  const visibleColumns = () => apiRef.current?.getAllDisplayedColumns()
    .filter((column) => fields.includes(column.getColId()))
    .map((column) => column.getColId()) ?? fields;
  const displayRows = () => {
    const result: Row[] = [];
    apiRef.current?.forEachNodeAfterFilterAndSort((node) => { if (node.data) result.push(node.data); });
    return result;
  };
  const label = (field: string) => columns.find((column) => column.field === field)?.title ?? field;
  const value = (row: Row, field: string) => columns.find((column) => column.field === field)?.value(row) ?? "";
  const matrix = (selectedFields: string[], selectedRows: Row[]) => ({
    headers: selectedFields.map(label),
    cells: selectedRows.map((row) => selectedFields.map((field) => value(row, field))),
  });
  const copy = async (mode: "selection" | "rows" | "all") => {
    const api = apiRef.current;
    if (!api) return;
    const all = displayRows();
    const fields = visibleColumns();
    if (mode === "all") {
      const data = matrix(fields, all);
      await navigator.clipboard.writeText(toTsv(data.headers, data.cells, ""));
      return;
    }
    if (mode === "rows") {
      const selected = all.filter((row) => api.getRowNode(row.rowId)?.isSelected());
      const focused = api.getFocusedCell();
      const fallback = focused ? api.getDisplayedRowAtIndex(focused.rowIndex)?.data : null;
      const data = matrix(fields, selected.length ? selected : fallback ? [fallback] : []);
      if (data.cells.length) await navigator.clipboard.writeText(toTsv(data.headers, data.cells, ""));
      return;
    }
    const selection = selectionRef.current;
    if (selection) {
      const selectedFields = fields.slice(Math.min(selection.anchorColumn, selection.focusColumn), Math.max(selection.anchorColumn, selection.focusColumn) + 1);
      const selectedRows = all.slice(Math.min(selection.anchorRow, selection.focusRow), Math.max(selection.anchorRow, selection.focusRow) + 1);
      const data = matrix(selectedFields, selectedRows);
      if (data.cells.length) await navigator.clipboard.writeText(toTsv(data.headers, data.cells, "", { includeHeader: false }));
    }
  };
  const runAction = (action: Promise<void>, failureMessage: string) => {
    void action.catch((error) => {
      console.warn("[column-grid] action failed", error);
      AppNotificationService.show(failureMessage, "error");
    });
  };
  const exportFile = async (format: ExportFormat) => {
    const selectedFields = visibleColumns();
    const data = matrix(selectedFields, displayRows());
    const now = new Date();
    const pad = (part: number) => String(part).padStart(2, "0");
    const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const name = `${exportName ?? filename}-${timestamp}.${format}`;
    let content: string | Uint8Array<ArrayBuffer>;
    if (format === "csv") {
      content = toCsv(data.headers, data.cells);
    } else {
      const XLSX = await import("xlsx");
      const numeric = selectedFields.map((field) => columns.find((column) => column.field === field)?.numeric);
      const sheet = XLSX.utils.aoa_to_sheet([
        data.headers,
        ...data.cells.map((row) => row.map((cell, index) => (numeric[index] && cell !== "" ? Number(cell) : cell))),
      ]);
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, "Columns");
      content = new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    }
    if (isTauri()) {
      const path = await save({
        title: format === "xlsx" ? "Export Excel" : "Export CSV",
        defaultPath: name,
        filters: [{ name: format === "xlsx" ? "Excel" : "CSV", extensions: [format] }],
      });
      if (!path) {
        AppNotificationService.show(t("app.query.exportCancelled"), "info");
        return;
      }
      if (typeof content === "string") await writeTextFile(path, content);
      else await writeFile(path, content);
    } else {
      const url = URL.createObjectURL(new Blob([content], {
        type: format === "csv" ? "text/csv;charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    }
    AppNotificationService.show(t(format === "xlsx" ? "app.query.xlsxExported" : "app.query.csvExported"), "success");
  };
  const runExport = (format: ExportFormat) => runAction(exportFile(format), t("app.query.exportFailed"));
  // The registration outlives renders, so it calls through a ref to see the current rows.
  const runExportRef = useRef(runExport);
  runExportRef.current = runExport;
  useEffect(() => {
    if (!owner) return;
    return registerColumnGridTarget({
      ...owner,
      element: () => rootRef.current,
      exportFile: (format) => runExportRef.current(format),
    });
  }, [owner?.groupId, owner?.tabId]);
  const statusKey = rowStatus ? rows.map((row) => rowStatus(row) ?? "").join(",") : "";
  useEffect(() => { apiRef.current?.refreshCells({ force: true }); }, [statusKey]);
  const updateSelection = (anchorRow: number, anchorColumn: number, focusRow: number, focusColumn: number) => {
    selectionRef.current = { anchorRow, anchorColumn, focusRow, focusColumn };
    apiRef.current?.refreshCells({ force: true });
  };
  const onMouseDown = (event: CellMouseDownEvent<Row>) => {
    const mouse = event.event;
    if (!(mouse instanceof MouseEvent) || mouse.button !== 0 || event.rowIndex == null) return;
    if (event.data) onFocusedRow?.(event.data);
    const index = visibleColumns().indexOf(event.column.getColId());
    if (mouse.target instanceof Element && mouse.target.closest("button")) {
      if (index >= 0) {
        if (mouse.shiftKey && selectionRef.current) updateSelection(selectionRef.current.anchorRow, selectionRef.current.anchorColumn, event.rowIndex, index);
        else selectionRef.current = { anchorRow: event.rowIndex, focusRow: event.rowIndex, anchorColumn: index, focusColumn: index };
        draggingRef.current = true;
      }
      event.node.setSelected(true, true);
      return;
    }
    if (index < 0) {
      // Selecting the row-number gutter replaces the cell range with row selection.
      selectionRef.current = null;
      draggingRef.current = false;
      event.node.setSelected(true, true);
      event.api.refreshCells({ force: true });
      return;
    }
    if (mouse.shiftKey && selectionRef.current) {
      updateSelection(selectionRef.current.anchorRow, selectionRef.current.anchorColumn, event.rowIndex, index);
    } else {
      updateSelection(event.rowIndex, index, event.rowIndex, index);
    }
    if (mouse.shiftKey && selectionRef.current) {
      const from = Math.min(selectionRef.current.anchorRow, event.rowIndex);
      const to = Math.max(selectionRef.current.anchorRow, event.rowIndex);
      if (!mouse.ctrlKey && !mouse.metaKey) event.api.deselectAll();
      for (let index = from; index <= to; index += 1) event.api.getDisplayedRowAtIndex(index)?.setSelected(true, false);
    } else if (mouse.ctrlKey || mouse.metaKey) event.node.setSelected(!event.node.isSelected(), false);
    else event.node.setSelected(true, true);
    draggingRef.current = true;
    dragRowRef.current = event.rowIndex;
    dragKeptRowsRef.current = mouse.ctrlKey || mouse.metaKey ? event.api.getSelectedNodes() : [];
  };
  const onMouseOver = (event: CellMouseOverEvent<Row>) => {
    if (!draggingRef.current || event.rowIndex == null || !selectionRef.current) return;
    const index = visibleColumns().indexOf(event.column.getColId());
    if (index < 0) return;
    if (event.rowIndex !== dragRowRef.current) {
      dragRowRef.current = event.rowIndex;
      selectDraggedRows(event.api, selectionRef.current.anchorRow, event.rowIndex, dragKeptRowsRef.current);
    }
    updateSelection(selectionRef.current.anchorRow, selectionRef.current.anchorColumn, event.rowIndex, index);
  };
  const rowStatusRef = useRef(rowStatus);
  rowStatusRef.current = rowStatus;
  const statusClassRules = Object.fromEntries((["new", "dirty", "deleted"] as const).map((status) => [
    `column-grid__cell--${status}`,
    (params: { data?: Row }) => !!params.data && rowStatusRef.current?.(params.data) === status,
  ]));
  const clearFiltersAndSort = () => {
    apiRef.current?.setFilterModel(null);
    apiRef.current?.applyColumnState({ defaultState: { sort: null } });
    updateFlags();
  };
  const onCellContextMenu = (event: CellContextMenuEvent<Row>) => {
    const mouse = event.event;
    if (!(mouse instanceof MouseEvent) || event.rowIndex == null) return;
    if (event.data) onFocusedRow?.(event.data);
    // A right click outside the selection moves it there; inside it, the selection is kept.
    const index = visibleColumns().indexOf(event.column.getColId());
    const range = selectionRef.current;
    const inRange = !!range && index >= 0 &&
      event.rowIndex >= Math.min(range.anchorRow, range.focusRow) && event.rowIndex <= Math.max(range.anchorRow, range.focusRow) &&
      index >= Math.min(range.anchorColumn, range.focusColumn) && index <= Math.max(range.anchorColumn, range.focusColumn);
    if (!inRange && index >= 0) updateSelection(event.rowIndex, index, event.rowIndex, index);
    if (!event.node.isSelected()) event.node.setSelected(true, true);
    setCellMenu({ top: mouse.clientY, left: mouse.clientX });
  };
  const copyFailed = t("app.query.copyFailed");
  const cellMenuItems: ContextMenuItem[] = [
    { id: "copySelection", label: t("app.query.copySelection"), enabled: true },
    { id: "copyRows", label: t("app.query.copySelectedRows"), enabled: true },
    { id: "copyAll", label: t("app.query.copyAllFiltered"), enabled: true },
    ...exportMenuItems(t, true).map((item, index) => ({ ...item, separator: index === 0 })),
    { id: "clearFilters", label: t("app.query.clearFilters"), enabled: filterActive || sortActive, separator: true },
  ];
  const onCellMenuSelect = (id: string) => {
    if (id === "copySelection") runAction(copy("selection"), copyFailed);
    else if (id === "copyRows") runAction(copy("rows"), copyFailed);
    else if (id === "copyAll") runAction(copy("all"), copyFailed);
    else if (id === "exportCsv") runExport("csv");
    else if (id === "exportXlsx") runExport("xlsx");
    else if (id === "clearFilters") clearFiltersAndSort();
  };
  const columnSignature = columns.map((column) => `${column.field}:${column.title}:${column.width ?? 150}`).join("|");
  const defs = useMemo<ColDef<Row>[]>(() => [
    { colId: "__row_number", headerName: "#", valueGetter: (params) => (params.node?.rowIndex ?? 0) + 1, width: 56, minWidth: 40, pinned: "left", lockPosition: "left", suppressMovable: true, sortable: false, filter: false, cellClassRules: statusClassRules },
    ...columns.map((column) => ({
      colId: column.field, headerName: column.title, width: column.width ?? 150,
      sortable: column.field !== "action", filter: column.field === "action" ? false : "agTextColumnFilter",
      floatingFilter: column.field !== "action",
      editable: (params: { data?: Row }) => {
        const edit = columnsRef.current.find((item) => item.field === column.field)?.edit;
        return !!params.data && !!edit?.enabled(params.data);
      },
      cellEditor: column.edit?.editor,
      cellEditorParams: column.edit?.editorParams,
      valueGetter: (params: { data?: Row }) => {
        if (!params.data) return "";
        const current = columnsRef.current.find((item) => item.field === column.field);
        return current?.edit ? current.edit.value(params.data) : current?.value(params.data) ?? "";
      },
      valueFormatter: (params: { data?: Row; value: unknown }) => params.data
        ? columnsRef.current.find((item) => item.field === column.field)?.value(params.data) ?? ""
        : String(params.value ?? ""),
      valueSetter: (params: { data?: Row; newValue: unknown }) => {
        const edit = columnsRef.current.find((item) => item.field === column.field)?.edit;
        if (!params.data || !edit || !edit.enabled(params.data)) return false;
        edit.apply(params.data, params.newValue);
        return false;
      },
      cellRenderer: column.render ? (params: unknown) => {
        const renderer = columnsRef.current.find((item) => item.field === column.field)?.render;
        return typeof renderer === "function" ? renderer(params) : null;
      } : undefined,
      cellClassRules: {
        ...statusClassRules,
        "column-grid__cell--selected": (params: { node: { rowIndex: number | null }; column: { getColId(): string } }) => {
          const selection = selectionRef.current;
          const row = params.node.rowIndex;
          const col = visibleColumns().indexOf(params.column.getColId());
          return !!selection && row != null && col >= 0 && row >= Math.min(selection.anchorRow, selection.focusRow) && row <= Math.max(selection.anchorRow, selection.focusRow) && col >= Math.min(selection.anchorColumn, selection.focusColumn) && col <= Math.max(selection.anchorColumn, selection.focusColumn);
        },
      },
    })),
  // The definitions stay stable while row values change, preserving focus in editable cells.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [columnSignature]);
  /** Fits columns to their content (all of them when `colIds` is omitted). */
  const autoSize = (colIds?: string[]) => {
    const api = apiRef.current;
    if (!api) return;
    const ids = colIds ?? fields;
    applyingLayoutRef.current = true;
    api.autoSizeColumns({ colIds: ids, columnLimits: ids.map((colId) => ({ colId, minWidth: 60, maxWidth: MAX_AUTO_WIDTH })) });
    window.setTimeout(() => { applyingLayoutRef.current = false; }, 150);
  };
  const onHeaderContextMenu = (event: React.MouseEvent) => {
    const header = event.target instanceof Element ? event.target.closest(".ag-header-cell") : null;
    const colId = header?.getAttribute("col-id") ?? "";
    if (!header || !fields.includes(colId)) return;
    event.preventDefault();
    const state = apiRef.current?.getColumnState().find((column) => column.colId === colId);
    setHeaderMenu({
      top: event.clientY, left: event.clientX, colId,
      pinned: state?.pinned === "left", sorted: state?.sort != null,
      anyPinned: apiRef.current?.getColumnState().some((column) => column.colId !== "__row_number" && column.pinned === "left") ?? false,
    });
  };
  const headerMenuItems = (menu: NonNullable<typeof headerMenu>): ContextMenuItem[] => [
    { id: "sortAsc", label: t("app.query.sortAscending"), enabled: true },
    { id: "sortDesc", label: t("app.query.sortDescending"), enabled: true },
    { id: "clearSort", label: t("app.query.clearSort"), enabled: menu.sorted },
    { id: "autoSizeColumn", label: t("app.query.autoSizeColumn"), enabled: true, separator: true },
    { id: "autoSizeAllColumns", label: t("app.query.autoSizeAllColumns"), enabled: true },
    { id: menu.pinned ? "unpinColumn" : "pinColumnLeft", label: t(menu.pinned ? "app.query.unpinColumn" : "app.query.pinColumnLeft"), enabled: true },
    { id: "pinColumnsUpTo", label: t("app.query.pinColumnsUpTo"), enabled: true },
    { id: "unpinAllColumns", label: t("app.query.unpinAllColumns"), enabled: menu.anyPinned },
    { id: "hideColumn", label: t("app.query.hideColumn"), enabled: true },
    { id: "resetColumnLayout", label: t("app.query.resetLayout"), enabled: true, separator: true },
  ];
  const onHeaderMenuSelect = (itemId: string, colId: string) => {
    const api = apiRef.current;
    if (!api) return;
    switch (itemId) {
      case "sortAsc":
      case "sortDesc":
        api.applyColumnState({ state: [{ colId, sort: itemId === "sortAsc" ? "asc" : "desc" }], defaultState: { sort: null } });
        return;
      case "clearSort": api.applyColumnState({ state: [{ colId, sort: null }] }); return;
      case "autoSizeColumn": autoSize([colId]); return;
      case "autoSizeAllColumns": autoSize(); return;
      case "pinColumnLeft": applyPin(api, { state: [{ colId, pinned: "left" }] }); return;
      case "unpinColumn": applyPin(api, { state: [{ colId, pinned: null }] }); return;
      case "pinColumnsUpTo": {
        // Pins this column and everything left of it; their order on screen does not change.
        const ids = api.getAllDisplayedColumns().map((column) => column.getColId()).filter((id) => id !== "__row_number");
        applyPin(api, { state: ids.slice(0, ids.indexOf(colId) + 1).map((id) => ({ colId: id, pinned: "left" as const })) });
        return;
      }
      case "unpinAllColumns":
        applyPin(api, {
          state: api.getColumnState().filter((column) => column.colId !== "__row_number" && column.pinned === "left")
            .map((column) => ({ colId: column.colId, pinned: null })),
        });
        return;
      case "hideColumn": api.setColumnsVisible([colId], false); return;
      case "resetColumnLayout": resetLayout(); return;
    }
  };
  const saveLayout = () => {
    const state = apiRef.current?.getColumnState()
      .filter((column) => column.colId !== "__row_number")
      .map(({ colId, width, flex, hide, pinned }) => ({ colId, width, flex, hide, pinned }));
    if (!state) return;
    localStorage.setItem(layoutKey, JSON.stringify(state));
    setHasLayout(true);
    setLayoutDirty(false);
  };
  const resetLayout = () => {
    localStorage.removeItem(layoutKey);
    applyingLayoutRef.current = true;
    apiRef.current?.resetColumnState();
    window.setTimeout(() => { applyingLayoutRef.current = false; }, 150);
    setHasLayout(false);
    setLayoutDirty(false);
  };
  const updateFlags = () => {
    const api = apiRef.current;
    setFilterActive(api?.isAnyFilterPresent() ?? false);
    setSortActive(api?.getColumnState().some((column) => column.sort != null) ?? false);
  };
  return <div className="column-grid" ref={rootRef}>
    <div className="column-grid__toolbar"><span className="column-grid__status">{displayRows().length || rows.length} / {rows.length}{badges}
      {filterActive ? <span className="query-result-grid__badge">{t("app.query.badgeFiltered")}</span> : null}
      {sortActive ? <span className="query-result-grid__badge">{t("app.query.badgeSorted")}</span> : null}
      {layoutDirty ? <span className="query-result-grid__badge">{t("app.query.badgeLayoutDirty")}</span>
        : hasLayout ? <span className="query-result-grid__badge">{t("app.query.badgeLayout")}</span> : null}
    </span><div className="column-grid__actions">
      {actions}
      <button title={t("app.query.copySelectionTitle")} aria-label={t("app.query.copySelection")} onClick={() => runAction(copy("selection"), t("app.query.copyFailed"))}><Codicon name="copy" /></button>
      <button title={t("app.query.copyRowsTitle")} aria-label={t("app.query.copySelectedRows")} onClick={() => runAction(copy("rows"), t("app.query.copyFailed"))}><Codicon name="list-selection" /></button>
      <button title={t("app.query.copyFilteredTitle")} aria-label={t("app.query.copyAllFiltered")} onClick={() => runAction(copy("all"), t("app.query.copyFailed"))}><Codicon name="clippy" /></button>
      <button title={t("app.query.exportMenuTitle")} aria-label={t("app.query.exportMenuTitle")} aria-haspopup="menu" onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setExportMenu({ top: rect.bottom + 2, left: rect.left }); }}><Codicon name="export" /></button>
      <button title={t("app.query.clearFiltersTitle")} aria-label={t("app.query.clearFiltersTitle")} disabled={!filterActive && !sortActive} onClick={clearFiltersAndSort}><Codicon name="clear-all" /></button>
      <button title={t("app.query.saveLayoutTitle")} aria-label={t("app.query.saveLayout")} disabled={!layoutDirty} onClick={saveLayout}><Codicon name="bookmark" /></button>
      <button title={t("app.query.resetLayoutTitle")} aria-label={t("app.query.resetLayout")} disabled={!hasLayout && !layoutDirty} onClick={resetLayout}><Codicon name="layout" /></button>
    </div></div>
    <div className="column-grid__body" onMouseOver={(event) => syncPinnedMarkerTitle(event, t("app.query.pinnedColumnsTooltip"))} onContextMenuCapture={onHeaderContextMenu} onKeyDownCapture={(event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && !(event.target instanceof HTMLInputElement)) { event.preventDefault(); runAction(copy("selection"), t("app.query.copyFailed")); } }}>
      <AgGridReact<Row> theme={theme} rowData={rows} columnDefs={defs} getRowId={(params) => params.data.rowId}
        defaultColDef={DEFAULT_COL_DEF}
        rowSelection={ROW_SELECTION}
        suppressFieldDotNotation animateRows={false} rowHeight={rowHeight} suppressColumnVirtualisation suppressClickEdit stopEditingWhenCellsLoseFocus
        onGridReady={(event) => { apiRef.current = event.api; const saved = localStorage.getItem(layoutKey); if (saved) { try { applyingLayoutRef.current = true; event.api.applyColumnState({ state: JSON.parse(saved), applyOrder: true }); setHasLayout(true); window.setTimeout(() => { applyingLayoutRef.current = false; }, 150); } catch { applyingLayoutRef.current = false; localStorage.removeItem(layoutKey); } } updateFlags(); }} onCellMouseDown={onMouseDown} onCellMouseOver={onMouseOver}
        onCellDoubleClicked={(event: CellDoubleClickedEvent<Row>) => {
          if (event.rowIndex == null || !event.data) return;
          const edit = columnsRef.current.find((column) => column.field === event.column.getColId())?.edit;
          if (edit?.enabled(event.data)) event.api.startEditingCell({ rowIndex: event.rowIndex, colKey: event.column });
        }}
        navigateToNextCell={(params: NavigateToNextCellParams<Row>) => { const next = params.nextCellPosition; if (next) { const index = visibleColumns().indexOf(next.column.getColId()); if (index >= 0) updateSelection(next.rowIndex, index, next.rowIndex, index); } return next; }}
        onFilterChanged={updateFlags} onSortChanged={updateFlags}
        preventDefaultOnContextMenu onCellContextMenu={onCellContextMenu}
        onSelectionChanged={(event) => onSelectedRows?.(event.api.getSelectedRows())}
        onColumnResized={(event) => { if (event.finished && !applyingLayoutRef.current) setLayoutDirty(true); }}
        onColumnMoved={(event) => { if (event.finished && !applyingLayoutRef.current) setLayoutDirty(true); }}
        onColumnVisible={() => { if (!applyingLayoutRef.current) setLayoutDirty(true); }}
        onColumnPinned={() => { if (!applyingLayoutRef.current) setLayoutDirty(true); }} />
    </div>
    {headerMenu ? <ContextMenu anchor={headerMenu} items={headerMenuItems(headerMenu)}
      onClose={() => setHeaderMenu(null)}
      onSelect={(item) => { const colId = headerMenu.colId; setHeaderMenu(null); onHeaderMenuSelect(item.id, colId); }} /> : null}
    {cellMenu ? <ContextMenu anchor={cellMenu} items={cellMenuItems} onClose={() => setCellMenu(null)}
      onSelect={(item) => { setCellMenu(null); onCellMenuSelect(item.id); }} /> : null}
    {exportMenu ? <ContextMenu anchor={exportMenu} items={exportMenuItems(t, true)}
      onClose={() => setExportMenu(null)}
      onSelect={(item) => { setExportMenu(null); runExport(item.id === "exportXlsx" ? "xlsx" : "csv"); }} /> : null}
  </div>;
}
