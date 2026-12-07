import { QueryResultQueryService, RESULT_PAGE_SIZE } from "../../../services/query/queryResultQueryService";
import type { EditorGroupId } from "@silk-studio/editor/services/editor/editorGroupTypes.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent } from "react";
import {
  AllCommunityModule,
  ModuleRegistry,
  themeQuartz,
  type CellContextMenuEvent,
  type CellEditorSelectorFunc,
  type CellDoubleClickedEvent,
  type CellMouseDownEvent,
  type CellMouseOverEvent,
  type CellClassParams,
  type CellEditRequestEvent,
  type ColDef,
  type FirstDataRenderedEvent,
  type ApplyColumnStateParams,
  type GridApi,
  type GridReadyEvent,
  type NavigateToNextCellParams,
  type ValueFormatterParams,
  type ValueParserParams,
  type IRowNode,
} from "ag-grid-community";
import { AgGridReact } from "ag-grid-react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useConfiguration } from "@silk-studio/workbench/platform/configuration/useConfiguration.ts";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import {
  resolveEffectiveColorTheme,
  type EffectiveColorThemeId,
} from "@silk-studio/ui/platform/colorTheme.ts";
import {
  isResultTruncated,
  getQueryResultRowIndex,
  QUERY_RESULT_ROW_NUMBER_COL_ID,
  type QueryResultPayload,
  type QueryResultRow,
} from "../../../services/query/queryResult";
import { QueryResultGridService, QueryResultGridController } from "../../../services/query/queryResultGridService";
import ContextMenu, { type ContextMenuItem } from "../../common/ContextMenu";
import { exportMenuItems } from "../../common/exportMenuItems";
import { selectDraggedRows } from "../../../services/query/dragRowSelection";
import { invoke } from "@tauri-apps/api/core";
import { copyQueryResultAll, countQueryResultRows, streamQueryResultCsv } from "../../../services/query/queryResultExport";
import type { StreamExport } from "../../../services/query/queryResultGridService";
import { translateFilterModel, translateSortModel } from "../../../services/query/filterModelTranslator";
import { QueryResultDirtyService } from "../../../services/query/queryResultDirtyService";
import { formatErrorMessage } from "../../../services/formatErrorMessage";
import { ConfirmDialogService } from "../../../services/ui/confirmDialogService";
import {
  buildUpdatePreview,
  executeConfirmedUpdates,
  getSaveBlockedReason,
  resolveUpdateEligibility,
  type QueryRelationKind,
  type UpdatePreview,
} from "../../../services/query/queryResultUpdateService";
import QueryResultUpdateDialog from "./QueryResultUpdateDialog";
import QueryResultImportDialog from "./QueryResultImportDialog";
import QueryResultValueEditorDialog from "./QueryResultValueEditorDialog";
import MaskedTemporalCellEditor from "./MaskedTemporalCellEditor";
import {
  CURRENT_TIMESTAMP_VALUE,
  isCurrentTimestampValue,
} from "../../../services/query/queryResultTemporalValue";
import { parseDelimitedFile, type ParsedImportSource } from "../../../services/query/queryResultImport";
import { parseImportFile, type ImportTarget } from "../../../services/query/fileImportService";
import { bridgeListColumns } from "../../../services/connection/connectionBridge";
import { ConnectionService } from "../../../services/connection/connectionService";
import { QueryExecutionService } from "../../../services/query/queryExecutionService";
import { syncPinnedMarkerTitle } from "../../../services/query/pinnedMarkerTooltip";
import { applyPinState } from "../../../services/query/gridPinAnimation";
import "./QueryResultGrid.css";
import "./QueryResultUpdateDialog.css";

ModuleRegistry.registerModules([AllCommunityModule]);

import { gridUiStateByTabId, gridViewStateByTabId, serverTotalByTabId, type GridUiState } from "../../../services/query/queryResultViewStateService";

type PendingGridReshuffle = {
  next: GridUiState;
  previous: GridUiState;
  firstVisibleRow: number;
  lastVisibleRow: number;
};

type GridContextMenuState =
  | { kind: "data"; x: number; y: number }
  | { kind: "header"; x: number; y: number; columnId: string }
  | { kind: "filter"; x: number; y: number; columnId: string };

type FilterInput = HTMLInputElement | HTMLTextAreaElement;

type GridCellSelection = {
  anchorRowIndex: number;
  focusRowIndex: number;
  anchorColumnIndex: number;
  focusColumnIndex: number;
};

type ValueEditorTarget = {
  rowIndex: number;
  column: string;
  columnIndex: number;
  value: string | null;
  valueIsTruncated: boolean;
  editorKind: "text" | "date" | "time" | "datetime";
};

const LARGE_TEXT_JDBC_TYPES = new Set([-1, -16, 2005, 2011]);
const DATE_JDBC_TYPE = 91;
const TIME_JDBC_TYPE = 92;
const TIMESTAMP_JDBC_TYPES = new Set([93, 2013, 2014]);

/**
 * Filter/sort survive a remount of the *same* result tab (e.g. the Object
 * Editor's Data tab unmounting when the user switches to another editor tab
 * and back) — ag-grid itself only keeps this in the DOM-mounted instance.
 */

function readGridUiState(api: GridApi<QueryResultRow>): GridUiState {
  return {
    filterModel: api.getFilterModel() as Record<string, unknown>,
    sortState: (api.getColumnState() ?? []).filter((column) => column.sort != null),
  };
}

function applyGridUiState(api: GridApi<QueryResultRow>, state: GridUiState): void {
  api.setFilterModel(state.filterModel);
  api.applyColumnState({
    state: state.sortState,
    defaultState: { sort: null },
  });
}

/**
 * Next-page size for a result that was initially truncated. We deliberately retain AG Grid's
 * Client-Side Row Model and append server pages ourselves: local added/duplicated rows can then
 * coexist with the loaded rows and keep a stable identity while more data arrives.
 */
const INCREMENTAL_SCROLL_PAGE_SIZE = RESULT_PAGE_SIZE;

/**
 * Caps for copying a whole server result to the clipboard (Ctrl+A → Ctrl+C). Past these the
 * clipboard payload gets too large for the WebView and paste targets — use CSV/Excel export.
 */
const COPY_ALL_MAX_ROWS = 100_000;

/** Result-wide index of the shown page's first row (0 for unpaged results). */
function pageOffset(view: { pageIndex?: number; pageSize?: number } | undefined): number {
  return (view?.pageIndex ?? 0) * (view?.pageSize ?? 0);
}
const COPY_ALL_MAX_CHARS = 30_000_000;

const GRID_THEME_PALETTES: Record<
  EffectiveColorThemeId,
  {
    backgroundColor: string;
    headerBackgroundColor: string;
    oddRowBackgroundColor: string;
    rowHoverColor: string;
    borderColor: string;
    inputBackgroundColor: string;
    foregroundColor: string;
    inputBorderColor: string;
    selectedRowBackgroundColor: string;
  }
> = {
  dark: {
    backgroundColor: "#191a1b",
    headerBackgroundColor: "#202122",
    oddRowBackgroundColor: "#1e1f20",
    rowHoverColor: "#242526",
    borderColor: "#2a2b2c",
    inputBackgroundColor: "#121314",
    foregroundColor: "#bfbfbf",
    inputBorderColor: "#333536",
    selectedRowBackgroundColor: "rgba(57, 148, 188, 0.22)",
  },
  // VS Code 2026-light.json — list/editor colors.
  light: {
    backgroundColor: "#fafafd",
    // Same as the column-title row (--color-menu-background) so the filter row does not read as a darker band.
    headerBackgroundColor: "#fafafd",
    oddRowBackgroundColor: "#f5f5f7",
    rowHoverColor: "rgba(0, 0, 0, 0.06)",
    borderColor: "#f0f1f2",
    inputBackgroundColor: "#ffffff",
    foregroundColor: "#202020",
    inputBorderColor: "#e8e8ec",
    selectedRowBackgroundColor: "rgba(0, 105, 204, 0.15)",
  },
};

type QueryResultGridProps = {
  tabId: string;
  groupId: EditorGroupId;
  ownerId: string;
  commandEligible?: boolean;
  sql: string;
  /** Exact statement text actually executed (bind placeholders already resolved to `?`), when it
   *  differs from `sql` — see `QueryResultTab.executedSql`. Falls back to `sql` when absent. */
  executedSql?: string;
  binds?: Array<string | null>;
  result: QueryResultPayload;
  relationKind?: QueryRelationKind;
  connectionId?: string;
  importFile?: File | null;
  onImportFileConsumed?: (file: File) => void;
};

function QueryResultGrid({
  tabId,
  groupId,
  ownerId,
  commandEligible = true,
  sql,
  executedSql,
  binds,
  result,
  relationKind,
  connectionId,
  importFile,
  onImportFileConsumed,
}: QueryResultGridProps) {
  const { t } = useI18n();
  const gridController = useMemo(() => new QueryResultGridController(), [tabId]);
  useLayoutEffect(() => QueryResultGridService.register(gridController, {
    groupId, ownerId, eligible: commandEligible,
  }), [gridController, groupId, ownerId, commandEligible]);
  const configuration = useConfiguration();
  const nullDisplay = configuration["queryResult.nullDisplay"];
  const filterEnabled = configuration["queryResult.filterEnabled"];
  const rowHeight = configuration["queryResult.rowHeight"];
  const fontSize = configuration["queryResult.fontSize"];
  const pinAnimation = configuration["queryResult.pinAnimation"];
  const applyPin = (api: GridApi, params: ApplyColumnStateParams) => applyPinState(api, params, pinAnimation);
  const colorTheme = resolveEffectiveColorTheme(configuration["workbench.colorTheme"]);
  const maxRows = configuration["queryResult.maxRows"];
  const truncated = isResultTruncated(result, maxRows);
  // A truncated result keeps its initial batch and appends subsequent pages on demand. Unlike AG
  // Grid's Infinite Row Model, this lets Client-Side transactions add/duplicate rows safely.
  const useIncrementalScroll = QueryResultQueryService.isPaged(tabId) && !!connectionId?.trim();
  /** Paged result browsed by appending on scroll (vs. one page at a time with the navigator). */
  const scrollPaging = useIncrementalScroll && QueryResultQueryService.pagingMode(tabId) === "scroll";
  const apiRef = useRef<GridApi<QueryResultRow> | null>(null);
  const gridRootRef = useRef<HTMLDivElement | null>(null);
  const autoSizePendingRef = useRef(true);
  const viewportRestorePendingRef = useRef(false);
  const applyingGridQueryStateRef = useRef(false);
  const appliedGridUiStateRef = useRef<GridUiState>({ filterModel: {}, sortState: [] });
  const pendingGridReshuffleRef = useRef<PendingGridReshuffle | null>(null);
  const lastViewportRangeRef = useRef({ first: 0, last: 0 });
  // Display-row index at which the current multi-row selection began. This deliberately tracks
  // the displayed position (rather than the database row id), so Shift selection follows the
  // user's current sort/filter order.
  const rowSelectionAnchorRef = useRef<number | null>(null);
  const cellSelectionRef = useRef<GridCellSelection | null>(null);
  /** Row the drag last reached, and the rows a Ctrl/Cmd drag adds to. */
  const dragRowRef = useRef<number | null>(null);
  const dragKeptRowsRef = useRef<IRowNode<QueryResultRow>[]>([]);
  const draggingCellSelectionRef = useRef(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [exportProgressRows, setExportProgressRows] = useState<number | null>(null);
  const [exportInProgress, setExportInProgress] = useState(false);
  const [exportMenu, setExportMenu] = useState<{ top: number; left: number } | null>(null);
  /** The progress dialog is shared by file export and the full-result clipboard copy. */
  const [progressKind, setProgressKind] = useState<"export" | "copy">("export");
  /** Ctrl+A → Ctrl+C while more rows remain on the server: ask how much to copy. */
  const [copyAllPrompt, setCopyAllPrompt] = useState<{ loadedRows: number } | null>(null);
  /**
   * Total rows of a paged result, from a background `COUNT(*)` run after the first page.
   * "stopped" = cancelled (to free the connection for scroll paging) or failed; click to retry.
   */
  const totalFilterKey = () => JSON.stringify(gridUiStateByTabId.get(tabId)?.filterModel ?? {});
  const refreshGeneration = useSyncExternalStore(
    (listener) => QueryResultQueryService.onDidChange(listener),
    () => QueryResultQueryService.getRefreshGeneration(tabId),
    () => 0,
  );
  // A remount (switching editor tabs) reuses the last count for the same filter and data.
  const [serverTotal, setServerTotal] = useState<
    { status: "counting" } | { status: "done"; count: number } | { status: "stopped" } | null
  >(() => {
    const cached = serverTotalByTabId.get(tabId);
    return cached && cached.filterKey === totalFilterKey() &&
      cached.refreshGeneration === QueryResultQueryService.getRefreshGeneration(tabId)
      ? cached.total
      : null;
  });
  useEffect(() => {
    if (serverTotal?.status === "done" || serverTotal?.status === "stopped") {
      serverTotalByTabId.set(tabId, { filterKey: totalFilterKey(), refreshGeneration, total: serverTotal });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverTotal, tabId]);
  const countAbortRef = useRef<AbortController | null>(null);
  /** Bumped after a server-side filter reload so the total is counted again. */
  const [countGeneration, setCountGeneration] = useState(0);
  const exportingRef = useRef(false);
  const exportAbortRef = useRef<AbortController | null>(null);
  const exportStartedAtRef = useRef<number | null>(null);
  const [exportNow, setExportNow] = useState(() => Date.now());
  useEffect(() => {
    if (exportProgressRows === null) return;
    const timer = window.setInterval(() => setExportNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [exportProgressRows === null]);
  const actionTimerRef = useRef<number | null>(null);
  const [saveBlockedReason, setSaveBlockedReason] = useState<string | null>(null);
  const [preview, setPreview] = useState<UpdatePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [executingUpdates, setExecutingUpdates] = useState(false);
  const [executionProgress, setExecutionProgress] = useState<{ completed: number; total: number } | null>(null);
  const [openingPreview, setOpeningPreview] = useState(false);
  const [contextMenu, setContextMenu] = useState<GridContextMenuState | null>(null);
  const [valueEditorTarget, setValueEditorTarget] = useState<ValueEditorTarget | null>(null);
  const [pendingGridReshuffle, setPendingGridReshuffle] = useState<PendingGridReshuffle | null>(null);
  const [importPreview, setImportPreview] = useState<{ filename: string; source: ParsedImportSource; target: ImportTarget; columns: string[] } | null>(null);
  const [readingImport, setReadingImport] = useState(false);
  const readingImportRef = useRef(false);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const filterContextInputRef = useRef<FilterInput | null>(null);

  useEffect(() => {
    const stopCellSelectionDrag = () => {
      draggingCellSelectionRef.current = false;
    };
    window.addEventListener("mouseup", stopCellSelectionDrag);
    return () => window.removeEventListener("mouseup", stopCellSelectionDrag);
  }, []);

  const dirtyCount = useSyncExternalStore(
    (onStoreChange) => QueryResultDirtyService.onDidChange(onStoreChange),
    () => QueryResultDirtyService.getDirtyCount(tabId),
    () => QueryResultDirtyService.getDirtyCount(tabId),
  );

  const deletedRowCount = useSyncExternalStore(
    (onStoreChange) => QueryResultDirtyService.onDidChange(onStoreChange),
    () => QueryResultDirtyService.getDeletedRowCount(tabId),
    () => QueryResultDirtyService.getDeletedRowCount(tabId),
  );

  const newRowCount = useSyncExternalStore(
    (onStoreChange) => QueryResultDirtyService.onDidChange(onStoreChange),
    () => QueryResultDirtyService.getNewRowCount(tabId),
    () => QueryResultDirtyService.getNewRowCount(tabId),
  );

  const truncateBeforeImport = useSyncExternalStore(
    (onStoreChange) => QueryResultDirtyService.onDidChange(onStoreChange),
    () => QueryResultDirtyService.getTruncateBeforeImport(tabId),
    () => QueryResultDirtyService.getTruncateBeforeImport(tabId),
  );

  const snapshot = useSyncExternalStore(
    (onStoreChange) => gridController.onDidChangeSnapshot(onStoreChange),
    () => gridController.getSnapshot(),
    () => gridController.getSnapshot(),
  );

  const queryBusy = useSyncExternalStore(
    (listener) => QueryResultQueryService.onDidChange(listener),
    () => QueryResultQueryService.isBusy(tabId),
    () => false,
  );
  const appendingRows = useSyncExternalStore(
    (listener) => QueryResultQueryService.onDidChange(listener),
    () => QueryResultQueryService.isAppending(tabId),
    () => false,
  );
  const restoreGridViewport = useCallback(() => {
    const api = apiRef.current;
    const root = gridRootRef.current;
    const view = gridViewStateByTabId.get(tabId);
    if (!viewportRestorePendingRef.current || QueryResultQueryService.isBusy(tabId) ||
      !api || api.isDestroyed() || !root?.clientWidth || !root.clientHeight || !view) return;
    if (api.getDisplayedRowCount() > 0) api.ensureIndexVisible(view.firstVisibleRow, "top");
    lastViewportRangeRef.current = { first: view.firstVisibleRow, last: view.lastVisibleRow };
    viewportRestorePendingRef.current = false;
  }, [tabId]);
  useEffect(() => {
    if (queryBusy) {
      viewportRestorePendingRef.current = true;
      setValueEditorTarget(null);
      if (!executingUpdates) setPreview(null);
    }
    const frame = window.requestAnimationFrame(restoreGridViewport);
    return () => window.cancelAnimationFrame(frame);
  }, [queryBusy, executingUpdates, restoreGridViewport]);

  const normalizeEditedValue = useCallback(
    (value: unknown, columnIndex?: number): string | null => {
      if (value === null || value === undefined) {
        return null;
      }
      const text = String(value);
      if (text === nullDisplay) {
        return null;
      }
      return columnIndex == null
        ? text
        : normalizeTemporalValue(text, result.columnTypes?.[columnIndex]);
    },
    [nullDisplay, result.columnTypes],
  );

  const isLargeTextColumn = useCallback((columnIndex: number) => {
    const columnType = result.columnTypes?.[columnIndex];
    if (!columnType) return false;
    return LARGE_TEXT_JDBC_TYPES.has(columnType.jdbcType) || /^(?:CLOB|NCLOB|TEXT|LONG(?:\s+)?VARCHAR|LONG(?:\s+)?NVARCHAR)/i.test(columnType.typeName);
  }, [result.columnTypes]);

  const supportsValueEditor = useCallback((columnIndex: number, value: string | null) => {
    return isLargeTextColumn(columnIndex) || temporalEditorKind(result.columnTypes?.[columnIndex], value) != null || Boolean(value?.includes("\n") || value?.includes("\r"));
  }, [isLargeTextColumn, result.columnTypes]);

  const getValueEditorKind = useCallback((columnIndex: number, value: string | null) => {
    return temporalEditorKind(result.columnTypes?.[columnIndex], value) ?? "text";
  }, [result.columnTypes]);

  const shouldOpenTextValueEditorOnEnter = useCallback(() => {
    const api = apiRef.current;
    const focused = api?.getFocusedCell();
    const field = focused?.column.getColDef().field;
    if (!api || !focused || typeof field !== "string") return false;
    const columnIndex = result.columns.indexOf(field);
    const row = api.getDisplayedRowAtIndex(focused.rowIndex)?.data;
    if (!row || columnIndex < 0) return false;
    const value = row[field] ?? null;
    return isLargeTextColumn(columnIndex) || Boolean(value?.includes("\n") || value?.includes("\r"));
  }, [isLargeTextColumn, result.columns]);

  const openValueEditor = useCallback(() => {
    const api = apiRef.current;
    const focused = api?.getFocusedCell();
    if (!api || !focused || focused.rowIndex == null) return;
    const field = focused.column.getColDef().field;
    if (typeof field !== "string") return;
    const columnIndex = result.columns.indexOf(field);
    const row = api.getDisplayedRowAtIndex(focused.rowIndex)?.data;
    if (!row || columnIndex < 0 || !supportsValueEditor(columnIndex, row[field] ?? null)) return;
    const sourceRowIndex = getQueryResultRowIndex(row);
    setValueEditorTarget({
      rowIndex: sourceRowIndex,
      column: field,
      columnIndex,
      value: row[field] ?? null,
      valueIsTruncated: result.lobTruncated?.[sourceRowIndex]?.[columnIndex] === true,
      editorKind: getValueEditorKind(columnIndex, row[field] ?? null),
    });
  }, [getValueEditorKind, result.columns, result.lobTruncated, supportsValueEditor]);

  useEffect(() => {
    // No cleanup here: tab lifecycle (removeTab/removeTabs) is owned by
    // queryExecutionService, which clears a result tab's dirty store when it's actually
    // closed or replaced by a new query run — not by this component's mount/unmount, since
    // switching to another editor tab and back remounts the *same* result tab and must not
    // lose pending edits. See QueryResultDirtyService.initTab's own no-op-if-exists guard.
    QueryResultDirtyService.initTab(tabId, result.columns, result.rows);
  }, [tabId, result.columns, result.rows]);

  useEffect(() => {
    let cancelled = false;
    void resolveUpdateEligibility(sql, result.columns, {
      relationKind,
      connectionId,
      allowNoPrimaryKey: truncateBeforeImport,
    }).then(
      (eligibility) => {
      if (cancelled) return;
      if (eligibility.eligible) {
        setSaveBlockedReason(null);
        return;
      }
      setSaveBlockedReason(eligibility.reason);
    },
    );
    return () => {
      cancelled = true;
    };
  }, [sql, result.columns, relationKind, connectionId, truncateBeforeImport]);

  const gridTheme = useMemo(() => {
    const palette = GRID_THEME_PALETTES[colorTheme];
    return themeQuartz.withParams({
      backgroundColor: palette.backgroundColor,
      dataBackgroundColor: palette.backgroundColor,
      foregroundColor: palette.foregroundColor,
      borderColor: palette.borderColor,
      headerBackgroundColor: palette.headerBackgroundColor,
      headerTextColor: palette.foregroundColor,
      headerFontWeight: 600,
      headerRowBorder: false,
      headerColumnBorder: false,
      oddRowBackgroundColor: palette.oddRowBackgroundColor,
      rowBorder: false,
      rowHoverColor: palette.rowHoverColor,
      selectedRowBackgroundColor: palette.selectedRowBackgroundColor,
      inputBackgroundColor: palette.inputBackgroundColor,
      inputTextColor: palette.foregroundColor,
      inputBorder: { color: palette.inputBorderColor },
      fontFamily: "inherit",
      fontSize,
      headerFontSize: fontSize,
      cellHorizontalPadding: 8,
      rowHeight,
      headerHeight: rowHeight + 2,
    });
  }, [colorTheme, fontSize, rowHeight]);

  const formatCellValue = useMemo(
    () =>
      (
        params: ValueFormatterParams<QueryResultRow>,
        columnType?: NonNullable<QueryResultPayload["columnTypes"]>[number],
      ): string => {
        if (params.value === null || params.value === undefined) {
          return nullDisplay;
        }
        if (isCurrentTimestampValue(String(params.value))) {
          return t("app.query.currentTimeValue");
        }
        return normalizeTemporalValue(String(params.value), columnType).replace(/\r?\n/g, " ↵ ");
    },
    [nullDisplay, t],
  );

  const columnDefs = useMemo<ColDef<QueryResultRow>[]>(
    () => [
      {
        colId: QUERY_RESULT_ROW_NUMBER_COL_ID,
        headerName: "#",
        // Paged results number rows across the whole result (page 2 starts at pageSize + 1).
        valueGetter: (params) =>
          (params.node?.rowIndex ?? 0) + 1 + pageOffset(gridViewStateByTabId.get(tabId)),
        width: 56,
        minWidth: 40,
        pinned: "left",
        lockPosition: "left",
        suppressMovable: true,
        editable: false,
        sortable: false,
        filter: false,
        floatingFilter: false,
        resizable: true,
        suppressHeaderMenuButton: true,
        // Keeps this column out of the auto-fit-to-content pass (see
        // gridController.autoSizeToContent's "keep the row-number gutter fixed width"
        // comment) — doesn't affect manual drag-resize, which `resizable: true` above enables.
        suppressAutoSize: true,
      },
      ...result.columns.map((column) => ({
        colId: column,
        field: column,
        headerName: column,
        filter: filterEnabled ? "agTextColumnFilter" : false,
        floatingFilter: filterEnabled,
        // Require an explicit Apply (click or Enter) rather than filtering per keystroke. The
        // same client-side behaviour applies before and after incremental pages are appended.
        filterParams: { buttons: ["apply", "reset"], closeOnApply: true, caseSensitive: false },
        // Existing PK values are editable just like DBeaver. Saving remains safe because
        // `safeUpdateSql` uses the value from the original loaded row in its WHERE clause and
        // the edited PK value only in SET. Deleted rows are not editable because they won't
        // exist after Save. `QueryResultDirtyService.appendOriginalRows` keeps each incrementally
        // loaded page's original values available for the safe-UPDATE WHERE clause, not just the
        // tab's first batch.
        editable: (params: { data?: QueryResultRow }) => {
          const rowIndex = params.data ? getQueryResultRowIndex(params.data) : null;
          return rowIndex == null || !QueryResultDirtyService.isRowDeleted(tabId, rowIndex);
        },
        sortable: true,
        resizable: true,
        unSortIcon: true,
        minWidth: 80,
        maxWidth: 480,
        cellEditorSelector: ((params) => {
          const editorKind = temporalEditorKind(
            result.columnTypes?.[result.columns.indexOf(column)],
            params.value ?? null,
          );
          return editorKind
            ? {
                component: MaskedTemporalCellEditor,
                params: { editorKind },
              }
            : undefined;
        }) as CellEditorSelectorFunc<QueryResultRow>,
        valueFormatter: (params: ValueFormatterParams<QueryResultRow>) =>
          formatCellValue(params, result.columnTypes?.[result.columns.indexOf(column)]),
        valueParser: (params: ValueParserParams<QueryResultRow>) =>
          normalizeEditedValue(
            params.newValue,
            result.columns.indexOf(column),
          ),
        cellClassRules: {
          "query-result-grid__cell--range-selected": (
            params: CellClassParams<QueryResultRow>,
          ) => {
            const selection = cellSelectionRef.current;
            const rowIndex = params.node.rowIndex;
            const columnIndex = result.columns.indexOf(column);
            if (!selection || rowIndex == null || columnIndex < 0) return false;
            const firstRow = Math.min(
              selection.anchorRowIndex,
              selection.focusRowIndex,
            );
            const lastRow = Math.max(
              selection.anchorRowIndex,
              selection.focusRowIndex,
            );
            const firstColumn = Math.min(
              selection.anchorColumnIndex,
              selection.focusColumnIndex,
            );
            const lastColumn = Math.max(
              selection.anchorColumnIndex,
              selection.focusColumnIndex,
            );
            return (
              rowIndex >= firstRow &&
              rowIndex <= lastRow &&
              columnIndex >= firstColumn &&
              columnIndex <= lastColumn
            );
          },
        },
      })),
    ],
    [
      filterEnabled,
      formatCellValue,
      normalizeEditedValue,
      result.columns,
      result.columnTypes,
      tabId,
    ],
  );

  // The grid is a projection of one server baseline plus pending changes.
  // Neither transport payloads nor imperative grid transactions own row data.
  const displayedRowData = useSyncExternalStore(
    (onStoreChange) => QueryResultDirtyService.onDidChange(onStoreChange),
    () => QueryResultDirtyService.getDisplayRows(tabId),
    () => QueryResultDirtyService.getDisplayRows(tabId),
  );

  const defaultColDef = useMemo<ColDef>(
    () => ({
      filter: filterEnabled ? "agTextColumnFilter" : false,
      floatingFilter: filterEnabled,
      filterParams: { buttons: ["apply", "reset"], closeOnApply: true, caseSensitive: false },
      editable: true,
      sortable: true,
      resizable: true,
      unSortIcon: true,
      sortingOrder: ["asc", "desc", null],
    }),
    [filterEnabled],
  );

  useEffect(() => {
    return () => {
      if (apiRef.current) {
        gridController.detach(apiRef.current);
      }
      if (actionTimerRef.current != null) {
        window.clearTimeout(actionTimerRef.current);
      }
    };
  }, []);

  const flashMessage = (message: string) => {
    setActionMessage(message);
    if (actionTimerRef.current != null) {
      window.clearTimeout(actionTimerRef.current);
    }
    actionTimerRef.current = window.setTimeout(() => {
      setActionMessage(null);
      actionTimerRef.current = null;
    }, 2800);
  };

  /** The agent runs one statement per connection: a running COUNT would hold up page loads. */
  const stopServerCount = useCallback(() => {
    const running = countAbortRef.current;
    if (!running) return;
    countAbortRef.current = null;
    running.abort();
    setServerTotal({ status: "stopped" });
  }, []);

  /** Rows exist beyond the shown page (before or after it). */
  const hasOtherPages = () => {
    const view = gridViewStateByTabId.get(tabId);
    return view?.hasMore === true || (view?.pageIndex ?? 0) > 0;
  };

  /** Counts all rows (current filter); resolves the total, or null when cancelled/failed. */
  const startServerCount = useCallback((): Promise<number | null> => {
    countAbortRef.current?.abort();
    countAbortRef.current = null;
    const view = gridViewStateByTabId.get(tabId);
    if (!useIncrementalScroll || !connectionId || (view?.hasMore !== true && (view?.pageIndex ?? 0) === 0)) {
      setServerTotal(null);
      return Promise.resolve(null);
    }
    const abort = new AbortController();
    countAbortRef.current = abort;
    setServerTotal({ status: "counting" });
    const filterModel = (gridUiStateByTabId.get(tabId)?.filterModel ??
      apiRef.current?.getFilterModel() ??
      {}) as Record<string, unknown>;
    return countQueryResultRows({
      connectionId,
      sql: executedSql ?? sql,
      knownColumns: result.columns,
      binds,
      filters: translateFilterModel(filterModel, result.columns),
      signal: abort.signal,
    })
      .then((outcome) => {
        if (countAbortRef.current !== abort) return null;
        if (outcome.cancelled || typeof outcome.rowCount !== "number") {
          setServerTotal({ status: "stopped" });
          return null;
        }
        setServerTotal({ status: "done", count: outcome.rowCount });
        return outcome.rowCount;
      })
      .catch((error) => {
        if (countAbortRef.current !== abort) return null;
        console.warn("[query-result] row count failed", error);
        setServerTotal({ status: "stopped" });
        return null;
      })
      .finally(() => {
        if (countAbortRef.current === abort) countAbortRef.current = null;
      });
  }, [binds, connectionId, executedSql, result.columns, sql, tabId, useIncrementalScroll]);

  /** Shows page `pageIndex` (zero-based) of a paged result. */
  const goToPage = async (pageIndex: number) => {
    if (!useIncrementalScroll || QueryResultQueryService.isBusy(tabId)) return;
    const view = gridViewStateByTabId.get(tabId);
    if (!view || pageIndex < 0 || pageIndex === (view.pageIndex ?? 0)) return;
    if (QueryResultDirtyService.hasPendingChanges(tabId)) {
      // Edits are tracked per loaded page; leaving it would silently drop them.
      flashMessage(t("app.query.pageNeedsSave"));
      return;
    }
    stopServerCount();
    try {
      await QueryResultQueryService.goToPage(tabId, pageIndex);
      apiRef.current?.deselectAll();
      cellSelectionRef.current = null;
      gridController.clearCellSelection();
      rowSelectionAnchorRef.current = null;
    } catch (error) {
      if (!apiRef.current || apiRef.current.isDestroyed()) return;
      flashMessage(t("app.query.pagedFetchFailed").replace("{message}", formatErrorMessage(error, "")));
    }
  };

  /** Last page needs the total row count; count first when it isn't known yet. */
  const goToLastPage = async () => {
    const pageSize = gridViewStateByTabId.get(tabId)?.pageSize ?? INCREMENTAL_SCROLL_PAGE_SIZE;
    const total = serverTotal?.status === "done" ? serverTotal.count : await startServerCount();
    if (total == null || total <= 0) return;
    await goToPage(Math.ceil(total / pageSize) - 1);
  };

  // Count once the first page is on screen (and again after a server-side filter reload), but
  // not on every remount: switching editor tabs reuses the cached count for the same filter.
  // A refresh (after save, rollback…) can change the row count, so it also invalidates the cache.
  useEffect(() => {
    const cached = serverTotalByTabId.get(tabId);
    if (countGeneration === 0 && cached && cached.filterKey === totalFilterKey() &&
      cached.refreshGeneration === refreshGeneration) {
      setServerTotal(cached.total);
    } else {
      void startServerCount();
    }
    return () => {
      countAbortRef.current?.abort();
      countAbortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, useIncrementalScroll, connectionId, countGeneration, refreshGeneration]);

  /** Scroll mode: loads the next block into the Client-Side Row Model (rows keep their index). */
  const loadNextPage = useCallback(async () => {
    if (!scrollPaging || truncateBeforeImport) return;
    // One statement per connection: a running COUNT would hold up the append.
    stopServerCount();
    try { await QueryResultQueryService.append(tabId); }
    catch (error) {
      if (!apiRef.current || apiRef.current.isDestroyed()) return;
      flashMessage(t("app.query.pagedFetchFailed").replace("{message}", formatErrorMessage(error, "")));
    }
  }, [tabId, scrollPaging, truncateBeforeImport, t, stopServerCount]);

  /** Stops a slow scroll append: drop its rows and cancel the statement in the agent. */
  const handleCancelAppend = () => {
    const cancelConnectionId = QueryResultQueryService.cancelAppend(tabId);
    if (!cancelConnectionId) return;
    void invoke("query_cancel", { connectionId: cancelConnectionId }).catch((error) => {
      console.warn("[query-result] cancel append failed", error);
    });
    flashMessage(t("app.query.loadingMoreRowsCancelled"));
  };

  const handleBodyScrollEnd = useCallback(() => {
    const api = apiRef.current;
    const root = gridRootRef.current;
    if (!api || !root?.clientWidth || !root.clientHeight || viewportRestorePendingRef.current ||
      QueryResultQueryService.isBusy(tabId)) return;
    const first = Math.max(0, api.getFirstDisplayedRowIndex());
    const last = Math.max(0, api.getLastDisplayedRowIndex());
    lastViewportRangeRef.current = { first, last };
    const view = gridViewStateByTabId.get(tabId);
    if (view) gridViewStateByTabId.set(tabId, { ...view, firstVisibleRow: first, lastVisibleRow: last });
    if (scrollPaging && view?.hasMore && api.getDisplayedRowCount() > 0 &&
      last >= api.getDisplayedRowCount() - 3) void loadNextPage();
  }, [loadNextPage, scrollPaging, tabId]);

  /** Scroll mode: load the next block when the last rows are already on screen. */
  const loadMoreIfAtBottom = () => {
    const api = apiRef.current;
    if (!scrollPaging || !api || api.isDestroyed() || QueryResultQueryService.isBusy(tabId) ||
      QueryResultQueryService.isAppending(tabId)) return;
    if (gridViewStateByTabId.get(tabId)?.hasMore !== true) return;
    const count = api.getDisplayedRowCount();
    if (count > 0 && api.getLastDisplayedRowIndex() >= count - 3) void loadNextPage();
  };

  const performServerReshuffle = async (request: PendingGridReshuffle) => {
    const api = apiRef.current;
    if (!api || !useIncrementalScroll) return;
    applyingGridQueryStateRef.current = true;
    applyGridUiState(api, request.next);
    applyingGridQueryStateRef.current = false;
    stopServerCount();
    try {
      const payload = await QueryResultQueryService.reload(tabId, request.next);
      if (!payload || api.isDestroyed()) return;
      appliedGridUiStateRef.current = gridUiStateByTabId.get(tabId) ?? request.next;
      setCountGeneration((value) => value + 1);
      window.requestAnimationFrame(() => {
        if (api.isDestroyed()) return;
        gridController.refreshSnapshot();
        restoreGridViewport();
      });
    } catch (error) {
      if (api.isDestroyed()) return;
      applyingGridQueryStateRef.current = true;
      const previous = gridUiStateByTabId.get(tabId) ?? request.previous;
      applyGridUiState(api, previous);
      appliedGridUiStateRef.current = previous;
      applyingGridQueryStateRef.current = false;
      flashMessage(t("app.query.pagedFetchFailed").replace("{message}", formatErrorMessage(error, "")));
    }
  };

  const requestServerReshuffle = (next: GridUiState) => {
    const api = apiRef.current;
    if (!api || !useIncrementalScroll || applyingGridQueryStateRef.current) return;
    const previous = appliedGridUiStateRef.current;
    const requested = gridUiStateByTabId.get(tabId) ?? previous;
    if (
      JSON.stringify(previous.filterModel) === JSON.stringify(next.filterModel) &&
      JSON.stringify(previous.sortState) === JSON.stringify(next.sortState) &&
      JSON.stringify(requested) === JSON.stringify(next)
    ) return;

    const request: PendingGridReshuffle = {
      next,
      previous,
      firstVisibleRow: lastViewportRangeRef.current.first,
      lastVisibleRow: lastViewportRangeRef.current.last,
    };
    if (QueryResultDirtyService.hasPendingChanges(tabId)) {
      // Keep the current result visible until the user chooses what to do with local edits.
      applyingGridQueryStateRef.current = true;
      applyGridUiState(api, previous);
      applyingGridQueryStateRef.current = false;
      pendingGridReshuffleRef.current = request;
      setPendingGridReshuffle(request);
      return;
    }
    void performServerReshuffle(request);
  };

  const streamExport = useMemo<StreamExport | undefined>(() => {
    if (!connectionId) return undefined;
    return {
      // Exports read the database, which does not have unsaved edits yet: refuse until saved.
      hasPendingChanges: () => QueryResultDirtyService.hasPendingChanges(tabId),
      // Excel always streams from the server; CSV streams for paged results (otherwise the
      // whole result is already in the grid and is written as shown).
      canRun: (format) => format === "xlsx" || useIncrementalScroll,
      run: ({ format, path, columns, signal, onProgress }) => {
        const api = apiRef.current;
        const filterModel = (api?.getFilterModel() ?? {}) as Record<string, unknown>;
        const sort = translateSortModel(
          (api?.getColumnState() ?? [])
            .filter((column) => column.sort === "asc" || column.sort === "desc")
            .sort((left, right) => (left.sortIndex ?? 0) - (right.sortIndex ?? 0))
            .map((column) => ({ colId: column.colId, sort: column.sort! })),
          result.columns,
        );
        return streamQueryResultCsv({
          connectionId,
          sql: executedSql ?? sql,
          knownColumns: result.columns,
          columns,
          path,
          format,
          binds,
          filters: translateFilterModel(filterModel, result.columns),
          sort,
          signal,
          onProgress,
        });
      },
    };
  }, [binds, connectionId, executedSql, result.columns, sql, tabId, useIncrementalScroll]);

  const sizeVisibleGrid = useCallback(() => {
    const api = apiRef.current;
    const root = gridRootRef.current;
    if (!api || !root || root.clientWidth === 0 || root.clientHeight === 0) return;
    gridController.attach(
      api,
      result.columns,
      nullDisplay,
      openValueEditor,
      connectionId ?? null,
      streamExport,
    );
    gridController.autoSizeToContent(root);
    autoSizePendingRef.current = false;
    restoreGridViewport();
  }, [connectionId, gridController, streamExport, nullDisplay, openValueEditor, result.columns, restoreGridViewport]);

  useEffect(() => {
    autoSizePendingRef.current = true;
    viewportRestorePendingRef.current = true;
    const frame = window.requestAnimationFrame(sizeVisibleGrid);
    return () => window.cancelAnimationFrame(frame);
  }, [sizeVisibleGrid, result.rows]);

  useEffect(() => {
    const root = gridRootRef.current;
    if (!root) return;
    // Hidden editor pages remain mounted. Defer measurement until they have geometry.
    const observer = new ResizeObserver(() => {
      if (autoSizePendingRef.current) sizeVisibleGrid();
      else restoreGridViewport();
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [sizeVisibleGrid, restoreGridViewport]);

  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const state = gridUiStateByTabId.get(tabId);
    if (state) {
      applyingGridQueryStateRef.current = true;
      applyGridUiState(api, state);
      appliedGridUiStateRef.current = state;
      applyingGridQueryStateRef.current = false;
    }
    api.deselectAll();
    rowSelectionAnchorRef.current = null;
    cellSelectionRef.current = null;
    gridController.clearCellSelection();
  }, [result.rows, tabId, gridController]);

  const handleGridReady = (event: GridReadyEvent<QueryResultRow>) => {
    apiRef.current = event.api;
    sizeVisibleGrid();

    const savedUiState = gridUiStateByTabId.get(tabId);
    applyingGridQueryStateRef.current = true;
    if (savedUiState) {
      applyGridUiState(event.api, savedUiState);
    }
    appliedGridUiStateRef.current = readGridUiState(event.api);
    applyingGridQueryStateRef.current = false;
  };

  // Captured live (rather than on unmount) — by the time this component's
  // own unmount cleanup runs, AG Grid has already torn down the underlying
  // grid (child effects clean up before the parent's), so reading the api
  // there returns nothing useful.
  const captureGridUiState = () => {
    const api = apiRef.current;
    if (!api || api.isDestroyed() || !QueryResultDirtyService.hasTab(tabId)) return;
    const state = readGridUiState(api);
    gridUiStateByTabId.set(tabId, state);
  };

  const handleFirstDataRendered = (
    _event: FirstDataRenderedEvent<QueryResultRow>,
  ) => {
    autoSizePendingRef.current = true;
    viewportRestorePendingRef.current = true;
    sizeVisibleGrid();
    // A small configured initial-result limit can leave the viewport already at the end, with no
    // physical scroll event to trigger the first append.
    window.requestAnimationFrame(handleBodyScrollEnd);
  };

  const handleCellEditRequest = (event: CellEditRequestEvent<QueryResultRow>) => {
    if (QueryResultQueryService.isBusy(tabId)) return;
    const rowIndex = event.data ? getQueryResultRowIndex(event.data) : null;
    const field = event.colDef.field;
    if (rowIndex == null || !field || field === "__rowIndex") {
      return;
    }
    QueryResultDirtyService.setCell(
      tabId,
      rowIndex,
      field,
      normalizeEditedValue(event.newValue, result.columns.indexOf(field)),
    );
  };

  /** Ctrl+A: select every loaded row across the visible columns, like a spreadsheet. */
  const handleSelectAllCells = () => {
    const api = apiRef.current;
    if (!api || !gridController.selectAllCells()) return;
    cellSelectionRef.current = {
      anchorRowIndex: 0,
      anchorColumnIndex: 0,
      // Open-ended so rows loaded later by scrolling are painted as selected too.
      focusRowIndex: Number.MAX_SAFE_INTEGER,
      focusColumnIndex: result.columns.length - 1,
    };
    api.refreshCells({ force: true });
  };

  /** Rows of a paged result that are still on the server (not yet loaded into the grid). */
  const hasUnloadedRows = () => useIncrementalScroll && !!connectionId && hasOtherPages();

  const handleCopySelection = async () => {
    if (gridController.allCellsSelectionColumns() && hasUnloadedRows()) {
      const loadedRows = gridController.displayedRowCount();
      // Full copy reads the database, so local unsaved edits would be dropped: copy only the
      // loaded rows (which include the edits) and say why the rest was left out.
      if (QueryResultDirtyService.hasPendingChanges(tabId)) {
        await copyLoadedSelection(
          t("app.query.copyAllPendingChanges").replace("{n}", loadedRows.toLocaleString()),
        );
        return;
      }
      setCopyAllPrompt({ loadedRows });
      return;
    }
    await copyLoadedSelection();
  };

  const copyLoadedSelection = async (successMessage?: string) => {
    try {
      const ok = await gridController.copy("selection");
      flashMessage(ok ? successMessage ?? t("app.query.copiedSelection") : t("app.query.nothingToCopy"));
    } catch (error) {
      console.warn("[query-result] copy selection failed", error);
      flashMessage(t("app.query.copyFailed"));
    }
  };

  const handleCopyRows = async () => {
    try {
      const ok = await gridController.copy("rows");
      flashMessage(ok ? t("app.query.copiedRows") : t("app.query.selectRowFirst"));
    } catch (error) {
      console.warn("[query-result] copy rows failed", error);
      flashMessage(t("app.query.copyFailed"));
    }
  };

  /**
   * Toggles the pending-delete mark on every selected row (mixed selections un-mark already-
   * marked rows and mark the rest — matches how most grids treat a repeat action on a mixed
   * selection). Only flips the row's own `dirty`/style state; the actual DELETE only runs after
   * Save is confirmed.
   *
   * A selected row added via "Add row"/"Duplicate row" (not yet saved) is handled differently:
   * there's nothing in the database to target with a DELETE, so it's discarded outright and
   * removed from the grid instead of being marked.
   */
  const handleToggleDeleteRows = () => {
    if (QueryResultQueryService.isBusy(tabId)) return;
    const api = apiRef.current;
    const selectedRows = api?.getSelectedRows() ?? [];
    if (selectedRows.length === 0) {
      flashMessage(t("app.query.selectRowFirst"));
      return;
    }
    const existingRows: QueryResultRow[] = [];
    for (const row of selectedRows) {
      const rowIndex = getQueryResultRowIndex(row);
      if (QueryResultDirtyService.isNewRow(tabId, rowIndex)) {
        QueryResultDirtyService.discardNewRow(tabId, rowIndex);
      } else {
        QueryResultDirtyService.toggleRowDeleted(tabId, rowIndex);
        existingRows.push(row);
      }
    }
    // rowClassRules is a fresh object identity every render, but AG Grid doesn't re-evaluate it
    // just because a prop changed reference — force it explicitly so the strikethrough/background
    // shows immediately instead of waiting for some unrelated redraw (sort, filter, resize...).
    if (api && existingRows.length > 0) {
      const rowNodes = existingRows
        .map((row) => api.getRowNode(String(getQueryResultRowIndex(row))))
        .filter((node) => node != null);
      api.redrawRows({ rowNodes });
    }
  };

  /**
   * Adds a blank row right after the (single) selected row — matching where "Duplicate row"
   * inserts — or at the top when nothing is selected, and starts editing its first cell
   * immediately.
   */
  const handleAddRow = () => {
    if (QueryResultQueryService.isBusy(tabId)) return;
    const api = apiRef.current;
    if (!api) return;
    const selectedRows = api.getSelectedRows();
    const selectedNode =
      selectedRows.length === 1
        ? api.getRowNode(String(getQueryResultRowIndex(selectedRows[0])))
        : undefined;
    const insertAfter = selectedNode?.data ? getQueryResultRowIndex(selectedNode.data) : null;

    const rowIndex = QueryResultDirtyService.addNewRow(tabId, result.columns, insertAfter);
    if (rowIndex == null) return;
    // Clicking a cell to focus it also selects that row (rowSelection.enableClickSelection) —
    // do the same here so the *new* row reads as selected instead of leaving the row it was
    // inserted after (still selected from before Add was clicked) looking selected alongside it.
    window.requestAnimationFrame(() => {
      if (api.isDestroyed()) return;
      const node = api.getRowNode(String(rowIndex));
      if (node?.rowIndex == null) return;
      const addIndex = node.rowIndex;
      api.getRowNode(String(rowIndex))?.setSelected(true, true);
      const firstColumn = result.columns[0];
      if (firstColumn) {
        api.ensureIndexVisible(addIndex);
        api.setFocusedCell(addIndex, firstColumn);
        applyCellSelection(addIndex, 0, addIndex, 0);
        api.startEditingCell({ rowIndex: addIndex, colKey: firstColumn });
      }
    });
  };

  const openImportFile = async (file: File) => {
    if (readingImportRef.current) return;
    if (QueryResultDirtyService.hasPendingChanges(tabId)) {
      flashMessage(t("app.query.importResolveEdits"));
      return;
    }
    readingImportRef.current = true;
    setReadingImport(true);
    try {
      const id = connectionId || ConnectionService.getState().connectedProfileId;
      if (!id) throw new Error(t("app.query.saveNeedConnect"));
      const eligibility = await resolveUpdateEligibility(sql, result.columns, { relationKind, connectionId: id, allowNoPrimaryKey: true });
      if (!eligibility.eligible) throw new Error(eligibility.reason);
      const metadata = await bridgeListColumns(id, eligibility.schema ?? "", eligibility.table, eligibility.catalog ?? undefined);
      if (!metadata.columns.length) throw new Error(t("app.query.importNoColumns"));
      const source = await parseImportFile(file);
      const hasRows = source.kind === "workbook"
        ? source.sheets.some((sheet) => sheet.rows.length > 0)
        : source.parsed.rows.length > 0;
      if (!hasRows) {
        flashMessage(t("app.query.importEmptyFile"));
        return;
      }
      setImportPreview({ filename: file.name, source, target: { ...eligibility, connectionId: id, columns: metadata.columns }, columns: metadata.columns.map((column) => column.name) });
    } catch (error) {
      console.warn("[query-result] file import preview failed", error);
      flashMessage(formatErrorMessage(error, t("app.query.importFailed")));
    } finally {
      readingImportRef.current = false;
      setReadingImport(false);
    }
  };

  const handleImportFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) await openImportFile(file);
  };

  const lastRequestedImportFile = useRef<File | null>(null);
  useEffect(() => {
    if (!importFile || lastRequestedImportFile.current === importFile) return;
    lastRequestedImportFile.current = importFile;
    onImportFileConsumed?.(importFile);
    void openImportFile(importFile);
  }, [importFile, onImportFileConsumed]);

  const handleFileImported = () => {
    apiRef.current?.deselectAll();
    rowSelectionAnchorRef.current = null;
    cellSelectionRef.current = null;
    gridController.clearCellSelection();
    void QueryExecutionService.refreshTabResult(tabId).catch((error) => {
      flashMessage(formatErrorMessage(error, t("app.query.importRefreshFailed")));
    });
  };

  const handlePasteGridData = (event: ClipboardEvent<HTMLDivElement>) => {
    if (QueryResultQueryService.isBusy(tabId)) return;
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)) return;
    if (!event.clipboardData) return;
    const parsed = parseDelimitedFile(event.clipboardData.getData("text/plain"));
    const matrix = parsed.rows;
    if (matrix.length === 0) return;
    if (useIncrementalScroll || saveBlockedReason) {
      event.preventDefault();
      flashMessage(t("app.query.importGridUnavailable"));
      return;
    }
    const api = apiRef.current;
    const focused = api?.getFocusedCell();
    if (!api || !focused) return;
    const firstColumn = result.columns.indexOf(focused.column.getColId());
    if (firstColumn < 0) return;
    event.preventDefault();

    let insertAnchor: number | null = null;
    for (let rowOffset = 0; rowOffset < matrix.length; rowOffset += 1) {
      const displayIndex = focused.rowIndex + rowOffset;
      const node = api.getDisplayedRowAtIndex(displayIndex);
      const values = matrix[rowOffset];
      if (node?.data) {
        const rowIndex = getQueryResultRowIndex(node.data);
        if (QueryResultDirtyService.isRowDeleted(tabId, rowIndex)) continue;
        values.forEach((value, columnOffset) => {
          const column = result.columns[firstColumn + columnOffset];
          if (!column) return;
          const nextValue = value === "" ? null : value;
          QueryResultDirtyService.setCell(tabId, rowIndex, column, nextValue);
        });
        insertAnchor = rowIndex;
      } else if (!useIncrementalScroll) {
        const rowValues: Record<string, string | null> = {};
        values.forEach((value, columnOffset) => {
          const column = result.columns[firstColumn + columnOffset];
          if (column) rowValues[column] = value === "" ? null : value;
        });
        const indexes = QueryResultDirtyService.addImportedRows(tabId, result.columns, [rowValues], insertAnchor);
        if (indexes.length) {
          insertAnchor = indexes[0];
        }
      }
    }
    flashMessage(t("app.query.importStaged").replace("{n}", String(matrix.length)));
  };

  /** Duplicates exactly one selected row, preserving its values — see `duplicateRow`'s doc. */
  const handleDuplicateRow = () => {
    if (QueryResultQueryService.isBusy(tabId)) return;
    const api = apiRef.current;
    const selectedRows = api?.getSelectedRows() ?? [];
    if (selectedRows.length !== 1) {
      flashMessage(t("app.query.duplicateRowSelectOne"));
      return;
    }
    if (!api) return;
    const sourceRow = selectedRows[0];
    const sourceRowIndex = getQueryResultRowIndex(sourceRow);
    const rowIndex = QueryResultDirtyService.duplicateRow(tabId, sourceRowIndex);
    if (rowIndex == null) return;
    // See handleAddRow's comment — moves the selection highlight to the new row instead of
    // leaving it on the source row it was duplicated from.
    window.requestAnimationFrame(() => {
      if (api.isDestroyed()) return;
      const node = api.getRowNode(String(rowIndex));
      if (node?.rowIndex == null) return;
      const addIndex = node.rowIndex;
      api.getRowNode(String(rowIndex))?.setSelected(true, true);
      const firstColumn = result.columns[0];
      if (firstColumn) {
        api.ensureIndexVisible(addIndex);
        api.setFocusedCell(addIndex, firstColumn);
        // The custom cell-range paint is independent of AG Grid's row selection. Move it as
        // well, otherwise the source cell remains painted after its duplicate is inserted.
        applyCellSelection(addIndex, 0, addIndex, 0);
      }
    });
  };

  const applyCellSelection = (
    anchorRowIndex: number,
    anchorColumnIndex: number,
    focusRowIndex: number,
    focusColumnIndex: number,
  ) => {
    const selection = {
      anchorRowIndex,
      anchorColumnIndex,
      focusRowIndex,
      focusColumnIndex,
    };
    cellSelectionRef.current = selection;

    const firstColumn = Math.min(anchorColumnIndex, focusColumnIndex);
    const lastColumn = Math.max(anchorColumnIndex, focusColumnIndex);
    gridController.setCellSelection(
      result.columns.slice(firstColumn, lastColumn + 1),
      anchorRowIndex,
      focusRowIndex,
    );
    apiRef.current?.refreshCells({ force: true });
  };

  const handleCellMouseDown = (event: CellMouseDownEvent<QueryResultRow>) => {
    const mouseEvent = event.event;
    if (
      !(mouseEvent instanceof MouseEvent) ||
      mouseEvent.button !== 0 ||
      event.rowIndex == null
    ) {
      return;
    }

    // Row selection is intentionally driven only by real cells. Keeping AG Grid's
    // row-wide click selection disabled prevents the empty space after the last
    // column from selecting a row.
    event.api.setFocusedCell(event.rowIndex, event.column);
    if (mouseEvent.shiftKey && rowSelectionAnchorRef.current != null) {
      const anchor = rowSelectionAnchorRef.current;
      const start = Math.min(anchor, event.rowIndex);
      const end = Math.max(anchor, event.rowIndex);
      // Shift replaces the prior row selection; Ctrl/Cmd+Shift extends it instead.
      if (!mouseEvent.ctrlKey && !mouseEvent.metaKey) {
        event.api.deselectAll();
      }
      for (let rowIndex = start; rowIndex <= end; rowIndex += 1) {
        event.api.getDisplayedRowAtIndex(rowIndex)?.setSelected(true, false);
      }
    } else if (mouseEvent.ctrlKey || mouseEvent.metaKey) {
      event.node.setSelected(!event.node.isSelected(), false);
      if (event.node.isSelected()) {
        rowSelectionAnchorRef.current = event.rowIndex;
      }
    } else {
      event.node.setSelected(true, true);
      rowSelectionAnchorRef.current = event.rowIndex;
    }

    const field = event.column.getColDef().field;
    if (typeof field !== "string") {
      // The row-number gutter is not a result cell. It selects the row but must not leave the
      // previously selected data-cell range painted behind it.
      cellSelectionRef.current = null;
      gridController.clearCellSelection();
      event.api.refreshCells({ force: true });
      return;
    }
    const columnIndex = result.columns.indexOf(field);
    if (columnIndex < 0) return;

    draggingCellSelectionRef.current = true;
    dragRowRef.current = event.rowIndex;
    dragKeptRowsRef.current = mouseEvent.ctrlKey || mouseEvent.metaKey ? event.api.getSelectedNodes() : [];
    if (mouseEvent.shiftKey && rowSelectionAnchorRef.current != null) {
      // Keep the copied cell range in sync with the row range selected above.
      // The range's column anchor comes from the prior cell selection, while its row
      // anchor follows the same anchor used by Shift row selection.
      const previousSelection = cellSelectionRef.current;
      applyCellSelection(
        rowSelectionAnchorRef.current,
        previousSelection?.anchorColumnIndex ?? columnIndex,
        event.rowIndex,
        columnIndex,
      );
    } else {
      applyCellSelection(
        event.rowIndex,
        columnIndex,
        event.rowIndex,
        columnIndex,
      );
    }
  };

  const handleCellMouseOver = (event: CellMouseOverEvent<QueryResultRow>) => {
    const selection = cellSelectionRef.current;
    const field = event.column.getColDef().field;
    if (
      !draggingCellSelectionRef.current ||
      !selection ||
      event.rowIndex == null ||
      typeof field !== "string"
    ) {
      return;
    }
    const columnIndex = result.columns.indexOf(field);
    if (columnIndex < 0) return;

    if (event.rowIndex !== dragRowRef.current) {
      dragRowRef.current = event.rowIndex;
      selectDraggedRows(event.api, selection.anchorRowIndex, event.rowIndex, dragKeptRowsRef.current);
    }
    applyCellSelection(
      selection.anchorRowIndex,
      selection.anchorColumnIndex,
      event.rowIndex,
      columnIndex,
    );
  };

  const handleCellContextMenu = (
    event: CellContextMenuEvent<QueryResultRow>,
  ) => {
    if (event.rowIndex == null) return;

    event.api.setFocusedCell(event.rowIndex, event.column);
    event.node.setSelected(true, true);
    rowSelectionAnchorRef.current = event.rowIndex;

    const field = event.column.getColDef().field;
    if (typeof field !== "string") return;
    const columnIndex = result.columns.indexOf(field);
    if (columnIndex < 0) return;

    const selection = cellSelectionRef.current;
    const isInsideSelection = selection
      ? event.rowIndex >=
          Math.min(selection.anchorRowIndex, selection.focusRowIndex) &&
        event.rowIndex <=
          Math.max(selection.anchorRowIndex, selection.focusRowIndex) &&
        columnIndex >=
          Math.min(selection.anchorColumnIndex, selection.focusColumnIndex) &&
        columnIndex <=
          Math.max(selection.anchorColumnIndex, selection.focusColumnIndex)
      : false;
    if (!isInsideSelection) {
      applyCellSelection(
        event.rowIndex,
        columnIndex,
        event.rowIndex,
        columnIndex,
      );
    }
  };

  const handleCellDoubleClicked = (event: CellDoubleClickedEvent<QueryResultRow>) => {
    const field = event.column.getColDef().field;
    if (event.rowIndex == null || typeof field !== "string") return;
    const columnIndex = result.columns.indexOf(field);
    if (columnIndex < 0 || !event.data || !supportsValueEditor(columnIndex, event.data[field] ?? null)) return;
    event.api.stopEditing();
    const rowIndex = getQueryResultRowIndex(event.data);
    setValueEditorTarget({
      rowIndex,
      column: field,
      columnIndex,
      value: event.data[field] ?? null,
      valueIsTruncated: result.lobTruncated?.[rowIndex]?.[columnIndex] === true,
      editorKind: getValueEditorKind(columnIndex, event.data[field] ?? null),
    });
  };

  /** Keep the row highlight and cell selection in sync with keyboard navigation. */
  const navigateToNextCell = (
    params: NavigateToNextCellParams<QueryResultRow>,
  ) => {
    const next = params.nextCellPosition;
    if (next && next.rowPinned == null) {
      const field = next.column.getColDef().field;
      const columnIndex =
        typeof field === "string" ? result.columns.indexOf(field) : -1;
      if (columnIndex >= 0) {
        applyCellSelection(
          next.rowIndex,
          columnIndex,
          next.rowIndex,
          columnIndex,
        );
      }
      if (params.key === "ArrowUp" || params.key === "ArrowDown") {
        params.api.getDisplayedRowAtIndex(next.rowIndex)?.setSelected(true, true);
      }
    }
    return next;
  };

  /** Discards every pending change for this tab without saving — irreversible, so confirm first. */
  const handleCancelChanges = () => {
    if (!QueryResultDirtyService.hasPendingChanges(tabId)) return;
    void ConfirmDialogService.confirm({
      title: t("app.query.cancelChanges"),
      message: t("app.query.cancelChangesConfirm"),
      confirmLabel: t("app.query.cancelChanges"),
      danger: true,
    }).then((confirmed) => {
      if (confirmed) applyCancelChanges();
    });
  };

  /** Discard the diff; the grid receives the authoritative baseline again. */
  const applyCancelChanges = () => {
    QueryResultDirtyService.clearTab(tabId);
    apiRef.current?.redrawRows();
    flashMessage(t("app.query.changesCancelled"));
  };

  const handleCopyAll = async () => {
    try {
      const ok = await gridController.copy("all");
      flashMessage(ok ? t("app.query.copiedFiltered") : t("app.query.nothingToCopy"));
    } catch (error) {
      console.warn("[query-result] copy all failed", error);
      flashMessage(t("app.query.copyFailed"));
    }
  };

  /** Copies the whole result (all server rows, current filter/sort) to the clipboard. */
  const runCopyAll = async () => {
    const columns = gridController.allCellsSelectionColumns();
    const api = apiRef.current;
    if (!columns || !api || !connectionId || exportingRef.current) return;
    exportingRef.current = true;
    setExportInProgress(true);
    setProgressKind("copy");
    setExportProgressRows(0);
    const abort = new AbortController();
    exportAbortRef.current = abort;
    try {
      const filterModel = api.getFilterModel() as Record<string, unknown>;
      const sort = translateSortModel(
        api.getColumnState()
          .filter((column) => column.sort === "asc" || column.sort === "desc")
          .sort((left, right) => (left.sortIndex ?? 0) - (right.sortIndex ?? 0))
          .map((column) => ({ colId: column.colId, sort: column.sort! })),
        result.columns,
      );
      const outcome = await copyQueryResultAll({
        connectionId,
        sql: executedSql ?? sql,
        knownColumns: result.columns,
        columns,
        binds,
        filters: translateFilterModel(filterModel, result.columns),
        sort,
        nullDisplay,
        maxRows: COPY_ALL_MAX_ROWS,
        maxChars: COPY_ALL_MAX_CHARS,
        signal: abort.signal,
        onProgress: (rowCount) => {
          if (exportStartedAtRef.current === null) {
            exportStartedAtRef.current = Date.now();
            setExportNow(Date.now());
          }
          setExportProgressRows(rowCount);
        },
      });
      if (outcome.cancelled) {
        flashMessage(t("app.query.copyAllCancelled"));
      } else if (outcome.limitExceeded) {
        flashMessage(t("app.query.copyAllTooLarge").replace("{n}", COPY_ALL_MAX_ROWS.toLocaleString()));
      } else {
        await navigator.clipboard.writeText(outcome.text);
        flashMessage(t("app.query.copyAllDone").replace("{n}", outcome.rowCount.toLocaleString()));
      }
    } catch (error) {
      console.warn("[query-result] copy all rows failed", error);
      flashMessage(t("app.query.copyFailed"));
    } finally {
      exportAbortRef.current = null;
      exportStartedAtRef.current = null;
      exportingRef.current = false;
      setExportInProgress(false);
      setExportProgressRows(null);
    }
  };

  const handleExportCsv = () => runExport("csv");
  const handleExportXlsx = () => runExport("xlsx");

  const runExport = async (format: "csv" | "xlsx") => {
    if (exportingRef.current) return;
    if (QueryResultDirtyService.hasPendingChanges(tabId)) {
      flashMessage(t("app.query.exportNeedsSave"));
      return;
    }
    exportingRef.current = true;
    setExportInProgress(true);
    setProgressKind("export");
    const abort = new AbortController();
    exportAbortRef.current = abort;
    try {
      const onProgress = (rowCount: number | null) => {
        if (rowCount !== null && exportStartedAtRef.current === null) {
          exportStartedAtRef.current = Date.now();
          setExportNow(Date.now());
        }
        setExportProgressRows(rowCount);
      };
      const ok = format === "xlsx"
        ? await gridController.exportXlsx(onProgress, abort.signal)
        : await gridController.exportCsv(onProgress, abort.signal);
      flashMessage(ok
        ? t(format === "xlsx" ? "app.query.xlsxExported" : "app.query.csvExported")
        : t("app.query.exportCancelled"));
    } catch (error) {
      console.warn("[query-result] csv export failed", error);
      flashMessage(t("app.query.exportFailed"));
    } finally {
      exportAbortRef.current = null;
      exportStartedAtRef.current = null;
      exportingRef.current = false;
      setExportInProgress(false);
      setExportProgressRows(null);
    }
  };

  const handleClearFilters = () => {
    if (useIncrementalScroll && apiRef.current) {
      requestServerReshuffle({ filterModel: {}, sortState: [] });
      return;
    }
    gridController.clearFiltersAndSort();
    flashMessage(t("app.query.filtersCleared"));
  };

  const focusedCellForMenu = apiRef.current?.getFocusedCell();
  const focusedFieldForMenu = focusedCellForMenu?.column.getColDef().field;
  const focusedColumnIndexForMenu = typeof focusedFieldForMenu === "string"
    ? result.columns.indexOf(focusedFieldForMenu)
    : -1;
  const focusedRowForMenu = focusedCellForMenu
    ? apiRef.current?.getDisplayedRowAtIndex(focusedCellForMenu.rowIndex)?.data
    : undefined;
  const hasFocusedDataCell = focusedRowForMenu != null && focusedColumnIndexForMenu >= 0;

  const gridContextMenuItems: ContextMenuItem[] = [
    {
      id: "editValue",
      label: t("app.query.editValue"),
      enabled: (() => {
        const focused = apiRef.current?.getFocusedCell();
        const field = focused?.column.getColDef().field;
        if (typeof field !== "string" || !focused) return false;
        const columnIndex = result.columns.indexOf(field);
        const row = apiRef.current?.getDisplayedRowAtIndex(focused.rowIndex)?.data;
        return columnIndex >= 0 && row != null && supportsValueEditor(columnIndex, row[field] ?? null);
      })(),
    },
    { id: "setEmptyValue", label: t("app.query.setEmptyValue"), enabled: hasFocusedDataCell },
    { id: "setNullValue", label: t("app.query.setNullValue"), enabled: hasFocusedDataCell },
    ...(() => {
      const focused = apiRef.current?.getFocusedCell();
      const field = focused?.column.getColDef().field;
      if (typeof field !== "string" || !focused) return [];
      const columnIndex = result.columns.indexOf(field);
      const row = apiRef.current?.getDisplayedRowAtIndex(focused.rowIndex)?.data;
      if (!row || temporalEditorKind(result.columnTypes?.[columnIndex], row[field] ?? null) == null) return [];
      return [{ id: "setCurrentTime", label: t("app.query.setCurrentTime"), enabled: true }];
    })(),
    { id: "copySelection", label: t("app.query.copySelection"), enabled: true, separator: hasFocusedDataCell },
    { id: "copyRows", label: t("app.query.copySelectedRows"), enabled: true },
    { id: "copyAll", label: t("app.query.copyAllFiltered"), enabled: true },
    {
      id: "exportCsv",
      label: t("app.query.exportCsv"),
      enabled: true,
      separator: true,
    },
    {
      id: "exportXlsx",
      label: t("app.query.exportXlsx"),
      enabled: !!connectionId,
    },
    {
      id: "clearFilters",
      label: t("app.query.clearFilters"),
      enabled: snapshot.filterActive || snapshot.sortActive,
      separator: true,
    },
  ];

  const headerContextMenuItems: ContextMenuItem[] = useMemo(() => {
    if (!contextMenu || contextMenu.kind !== "header") return [];
    const state = apiRef.current
      ?.getColumnState()
      .find((column) => column.colId === contextMenu.columnId);
    const isPinned = state?.pinned === "left";
    const anyPinned = apiRef.current?.getColumnState().some(
      (column) => column.colId !== QUERY_RESULT_ROW_NUMBER_COL_ID && column.pinned === "left",
    ) ?? false;
    return [
      { id: "sortAsc", label: t("app.query.sortAscending"), enabled: true },
      { id: "sortDesc", label: t("app.query.sortDescending"), enabled: true },
      {
        id: "clearSort",
        label: t("app.query.clearSort"),
        enabled: state?.sort != null,
      },
      {
        id: "autoSizeColumn",
        label: t("app.query.autoSizeColumn"),
        enabled: true,
        separator: true,
      },
      {
        id: "autoSizeAllColumns",
        label: t("app.query.autoSizeAllColumns"),
        enabled: true,
      },
      {
        id: isPinned ? "unpinColumn" : "pinColumnLeft",
        label: t(
          isPinned ? "app.query.unpinColumn" : "app.query.pinColumnLeft",
        ),
        enabled: true,
      },
      { id: "pinColumnsUpTo", label: t("app.query.pinColumnsUpTo"), enabled: true },
      { id: "unpinAllColumns", label: t("app.query.unpinAllColumns"), enabled: anyPinned },
      {
        id: "hideColumn",
        label: t("app.query.hideColumn"),
        enabled: true,
      },
      {
        id: "resetColumnLayout",
        label: t("app.query.resetLayout"),
        enabled: true,
        separator: true,
      },
    ];
  }, [contextMenu, t]);

  const filterContextMenuItems: ContextMenuItem[] = useMemo(() => {
    if (!contextMenu || contextMenu.kind !== "filter") return [];
    const input = filterContextInputRef.current;
    const selectionStart = input?.selectionStart ?? 0;
    const selectionEnd = input?.selectionEnd ?? 0;
    const hasSelection = selectionEnd > selectionStart;
    const hasText = Boolean(input?.value.length);
    const hasFilter = Boolean(apiRef.current?.getFilterModel()[contextMenu.columnId]);
    return [
      {
        id: "cutFilterText",
        label: t("workbench.commands.cut"),
        enabled: hasSelection && !input?.readOnly,
      },
      {
        id: "copyFilterText",
        label: t("workbench.commands.copy"),
        enabled: hasSelection,
      },
      {
        id: "pasteFilterText",
        label: t("workbench.commands.paste"),
        enabled: Boolean(input) && !input?.readOnly,
      },
      {
        id: "selectAllFilterText",
        label: t("workbench.commands.selectAll"),
        enabled: hasText,
      },
      {
        id: "clearColumnFilter",
        label: t("app.query.clearColumnFilter"),
        enabled: hasFilter || hasText,
        separator: true,
      },
      {
        id: "clearFilters",
        label: t("app.query.clearFilters"),
        enabled: snapshot.filterActive || snapshot.sortActive,
      },
    ];
  }, [contextMenu, snapshot.filterActive, snapshot.sortActive, t]);

  function handleGridContextMenuSelect(item: ContextMenuItem) {
    switch (item.id) {
      case "editValue":
        openValueEditor();
        return;
      case "setCurrentTime": {
        setFocusedGridCellValue(CURRENT_TIMESTAMP_VALUE);
        return;
      }
      case "setEmptyValue":
        setFocusedGridCellValue("");
        return;
      case "setNullValue":
        setFocusedGridCellValue(null);
        return;
      case "copySelection":
        void handleCopySelection();
        return;
      case "copyRows":
        void handleCopyRows();
        return;
      case "copyAll":
        void handleCopyAll();
        return;
      case "exportXlsx":
        void handleExportXlsx();
        break;
      case "exportCsv":
        void handleExportCsv();
        return;
      case "clearFilters":
        handleClearFilters();
        return;
      default:
        return;
    }
  }

  function setFocusedGridCellValue(value: string | null) {
    if (QueryResultQueryService.isBusy(tabId)) return;
    const api = apiRef.current;
    const focused = api?.getFocusedCell();
    const field = focused?.column.getColDef().field;
    if (!api || !focused || typeof field !== "string") return;
    const row = api.getDisplayedRowAtIndex(focused.rowIndex)?.data;
    if (row) QueryResultDirtyService.setCell(tabId, getQueryResultRowIndex(row), field, value);
  }

  function handleHeaderContextMenuSelect(item: ContextMenuItem) {
    if (!contextMenu || contextMenu.kind !== "header") return;
    const api = apiRef.current;
    if (!api) return;
    const { columnId } = contextMenu;

    switch (item.id) {
      case "sortAsc":
      case "sortDesc":
        api.applyColumnState({
          state: [{ colId: columnId, sort: item.id === "sortAsc" ? "asc" : "desc" }],
          defaultState: { sort: null },
        });
        captureGridUiState();
        return;
      case "clearSort":
        api.applyColumnState({ state: [{ colId: columnId, sort: null }] });
        captureGridUiState();
        return;
      case "autoSizeColumn":
        api.autoSizeColumns([columnId], false);
        return;
      case "autoSizeAllColumns":
        gridController.autoSizeAllColumns(gridRootRef.current);
        return;
      case "pinColumnLeft":
        applyPin(api, { state: [{ colId: columnId, pinned: "left" }] });
        return;
      case "unpinColumn":
        applyPin(api, { state: [{ colId: columnId, pinned: null }] });
        return;
      case "pinColumnsUpTo": {
        // Pins this column and everything left of it; their order on screen does not change.
        const ids = api.getAllDisplayedColumns().map((column) => column.getColId())
          .filter((id) => id !== QUERY_RESULT_ROW_NUMBER_COL_ID);
        const upTo = ids.slice(0, ids.indexOf(columnId) + 1);
        applyPin(api, { state: upTo.map((colId) => ({ colId, pinned: "left" as const })) });
        return;
      }
      case "unpinAllColumns":
        applyPin(api, {
          state: api.getColumnState()
            .filter((column) => column.colId !== QUERY_RESULT_ROW_NUMBER_COL_ID && column.pinned === "left")
            .map((column) => ({ colId: column.colId, pinned: null })),
        });
        return;
      case "hideColumn":
        api.setColumnsVisible([columnId], false);
        return;
      case "resetColumnLayout":
        handleResetColumnLayout();
        return;
      default:
        return;
    }
  }

  function replaceFilterSelection(input: FilterInput, text: string) {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    input.focus();
    input.setRangeText(text, start, end, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function handleFilterContextMenuSelect(item: ContextMenuItem) {
    if (!contextMenu || contextMenu.kind !== "filter") return;
    const input = filterContextInputRef.current;

    switch (item.id) {
      case "cutFilterText": {
        if (!input) return;
        const start = input.selectionStart ?? 0;
        const end = input.selectionEnd ?? start;
        if (end <= start) return;
        await navigator.clipboard.writeText(input.value.slice(start, end));
        replaceFilterSelection(input, "");
        return;
      }
      case "copyFilterText": {
        if (!input) return;
        const start = input.selectionStart ?? 0;
        const end = input.selectionEnd ?? start;
        if (end > start) {
          await navigator.clipboard.writeText(input.value.slice(start, end));
        }
        return;
      }
      case "pasteFilterText":
        if (!input) return;
        try {
          replaceFilterSelection(input, await navigator.clipboard.readText());
        } catch {
          flashMessage(t("app.query.pasteFailed"));
        }
        return;
      case "selectAllFilterText":
        input?.focus();
        input?.select();
        return;
      case "clearColumnFilter":
        if (apiRef.current) {
          await apiRef.current.setColumnFilterModel(contextMenu.columnId, null);
          apiRef.current.onFilterChanged();
        }
        return;
      case "clearFilters":
        handleClearFilters();
        return;
      default:
        return;
    }
  }

  const handleResetColumnLayout = () => {
    const ok = gridController.resetColumnLayout();
    flashMessage(ok ? t("app.query.layoutReset") : t("app.query.nothingToReset"));
  };

  const handleSaveColumnLayout = () => {
    const ok = gridController.saveColumnLayoutNow();
    flashMessage(ok ? t("app.query.layoutSaved") : t("app.query.nothingToSaveLayout"));
  };

  const markLayoutDirty = () => {
    gridController.markColumnLayoutDirty();
  };

  const pendingChangeCount = dirtyCount + deletedRowCount + newRowCount + (truncateBeforeImport ? 1 : 0);

  const saveHint =
    saveBlockedReason ??
    getSaveBlockedReason(sql, pendingChangeCount, { relationKind });

  const canAttemptSave = pendingChangeCount > 0 && !saveBlockedReason;

  const handleOpenSavePreview = async (): Promise<boolean> => {
    if (QueryResultQueryService.isBusy(tabId)) return false;
    if (!canAttemptSave) {
      if (saveHint) {
        flashMessage(saveHint);
      }
      return false;
    }

    setOpeningPreview(true);
    setPreviewError(null);
    try {
      const nextPreview = await buildUpdatePreview(tabId, sql, result.columns, result.columnTypes, {
        relationKind,
        connectionId,
      });
      if ("blocked" in nextPreview) {
        flashMessage(nextPreview.reason);
        return false;
      }
      setPreview(nextPreview);
      return true;
    } catch (error) {
      console.warn("[query-result] update preview failed", error);
      flashMessage(t("app.query.updatePreviewFailed"));
      return false;
    } finally {
      setOpeningPreview(false);
    }
  };

  const handleClosePreview = () => {
    if (executingUpdates) return;
    setPreview(null);
    setPreviewError(null);
    pendingGridReshuffleRef.current = null;
  };

  const handleConfirmUpdates = async () => {
    if (!preview) return;
    setExecutingUpdates(true);
    setExecutionProgress({ completed: 0, total: preview.totalWork });
    setPreviewError(null);
    const outcome = await executeConfirmedUpdates(tabId, preview, {
      connectionId,
      onProgress: (completed, total) => setExecutionProgress({ completed, total }),
    });
    setExecutingUpdates(false);
    setExecutionProgress(null);
    if (!outcome.ok) {
      setPreviewError(outcome.message);
      return;
    }
    // `refreshTabResult` replaces row data in the existing grid. Clear both selection models
    // before those row positions can be reused by the refreshed result (for example, after two
    // deleted rows make different rows occupy the same indexes).
    apiRef.current?.deselectAll();
    rowSelectionAnchorRef.current = null;
    cellSelectionRef.current = null;
    gridController.clearCellSelection();
    apiRef.current?.refreshCells({ force: true });
    setPreview(null);
    flashMessage(outcome.message);
    const pendingReshuffle = pendingGridReshuffleRef.current;
    pendingGridReshuffleRef.current = null;
    if (pendingReshuffle) await performServerReshuffle(pendingReshuffle);
  };

  const resolvePendingGridReshuffle = async (choice: "save" | "discard" | "cancel") => {
    const request = pendingGridReshuffleRef.current;
    setPendingGridReshuffle(null);
    if (!request) return;
    if (choice === "cancel") {
      pendingGridReshuffleRef.current = null;
      return;
    }
    if (choice === "discard") {
      pendingGridReshuffleRef.current = null;
      QueryResultDirtyService.clearTab(tabId);
      void performServerReshuffle(request);
      return;
    }
    const opened = await handleOpenSavePreview();
    if (!opened) pendingGridReshuffleRef.current = null;
  };

  const tableLabel = preview
    ? preview.eligibility.schema
      ? `${preview.eligibility.schema}.${preview.eligibility.table}`
      : preview.eligibility.table
    : "";

  /** Page navigator state for a paged (server-side) result; null for results held entirely. */
  const pager = (() => {
    if (!useIncrementalScroll || scrollPaging) return null;
    const view = gridViewStateByTabId.get(tabId);
    if (!view) return null;
    const pageIndex = view.pageIndex ?? 0;
    const pageSize = view.pageSize ?? INCREMENTAL_SCROLL_PAGE_SIZE;
    const offset = pageIndex * pageSize;
    const loaded = Math.max(0, view.nextOffset - offset);
    const pageCount = serverTotal?.status === "done" ? Math.max(1, Math.ceil(serverTotal.count / pageSize)) : null;
    return {
      pageIndex,
      hasMore: view.hasMore,
      rangeLabel: loaded > 0
        ? `${(offset + 1).toLocaleString()}–${(offset + loaded).toLocaleString()}`
        : t("app.query.pageEmpty"),
      pageTitle: (pageCount == null ? t("app.query.pageNumber") : t("app.query.pageNumberOf"))
        .replace("{page}", (pageIndex + 1).toLocaleString())
        .replace("{pages}", (pageCount ?? 0).toLocaleString())
        .replace("{size}", pageSize.toLocaleString()),
    };
  })();

  /** Known total already exceeds the clipboard cap: offer only the loaded rows. */
  const copyAllTooLarge = serverTotal?.status === "done" && serverTotal.count > COPY_ALL_MAX_ROWS;

  return (
    <div className="query-result-grid" ref={gridRootRef}>
      <div className="query-result-grid__toolbar">
        <div
          className="query-result-grid__status"
          title={statusTitle(
            snapshot,
            truncated,
            maxRows,
            saveBlockedReason,
            t,
          )}
        >
          {pager ? (
            <span className="query-result-grid__pager" role="group" aria-label={t("app.query.pagerLabel")}>
              <button
                type="button"
                className="query-result-grid__pager-button"
                title={t("app.query.pageFirst")}
                aria-label={t("app.query.pageFirst")}
                disabled={queryBusy || pager.pageIndex === 0}
                onClick={() => void goToPage(0)}
              >
                <Codicon name="arrow-left" />
              </button>
              <button
                type="button"
                className="query-result-grid__pager-button"
                title={t("app.query.pagePrevious")}
                aria-label={t("app.query.pagePrevious")}
                disabled={queryBusy || pager.pageIndex === 0}
                onClick={() => void goToPage(pager.pageIndex - 1)}
              >
                <Codicon name="chevron-left" />
              </button>
              <span className="query-result-grid__pager-range" title={pager.pageTitle}>
                {pager.rangeLabel}
              </span>
              <button
                type="button"
                className="query-result-grid__pager-button"
                title={t("app.query.pageNext")}
                aria-label={t("app.query.pageNext")}
                disabled={queryBusy || !pager.hasMore}
                onClick={() => void goToPage(pager.pageIndex + 1)}
              >
                <Codicon name="chevron-right" />
              </button>
              <button
                type="button"
                className="query-result-grid__pager-button"
                title={t("app.query.pageLast")}
                aria-label={t("app.query.pageLast")}
                disabled={queryBusy || !pager.hasMore || serverTotal?.status === "counting"}
                onClick={() => void goToLastPage()}
              >
                <Codicon name="arrow-right" />
              </button>
            </span>
          ) : (
            <span>{formatRowStatus(snapshot, t)}</span>
          )}
          {serverTotal?.status === "counting" ? (
            <span className="query-result-grid__total" title={t("app.query.totalCountingTitle")}>
              {t("app.query.totalCounting")}
            </span>
          ) : serverTotal?.status === "done" ? (
            <span className="query-result-grid__total">
              {t("app.query.totalRows").replace("{n}", serverTotal.count.toLocaleString())}
            </span>
          ) : serverTotal?.status === "stopped" ? (
            <button
              type="button"
              className="query-result-grid__total query-result-grid__total--action"
              title={t("app.query.totalCountTitle")}
              onClick={startServerCount}
            >
              {t("app.query.totalCount")}
            </button>
          ) : null}
          {dirtyCount > 0 ? (
            <span
              className="query-result-grid__badge query-result-grid__badge--dirty"
              title={t("app.query.dirtyCellsTitle").replace(
                "{n}",
                String(dirtyCount),
              )}
            >
              {t("app.query.badgeUnsaved").replace("{n}", String(dirtyCount))}
            </span>
          ) : null}
          {deletedRowCount > 0 ? (
            <span
              className="query-result-grid__badge query-result-grid__badge--deleted"
              title={t("app.query.deletedRowsTitle").replace(
                "{n}",
                String(deletedRowCount),
              )}
            >
              {t("app.query.badgeDeleted").replace("{n}", String(deletedRowCount))}
            </span>
          ) : null}
          {newRowCount > 0 ? (
            <span
              className="query-result-grid__badge query-result-grid__badge--new"
              title={t("app.query.newRowsTitle").replace("{n}", String(newRowCount))}
            >
              {t("app.query.badgeNew").replace("{n}", String(newRowCount))}
            </span>
          ) : null}
          {truncated && !pager ? (
            <span
              className="query-result-grid__badge query-result-grid__badge--warn"
              title={
                useIncrementalScroll
                  ? t("app.query.scrollableTitle")
                  : t("app.query.truncatedTitle").replace(
                      "{n}",
                      maxRows.toLocaleString(),
                    )
              }
            >
              {useIncrementalScroll
                ? t("app.query.badgeScrollable")
                : t("app.query.badgeTruncated").replace(
                    "{n}",
                    maxRows.toLocaleString(),
                  )}
            </span>
          ) : null}
          {snapshot.filterActive ? (
            <span className="query-result-grid__badge">
              {t("app.query.badgeFiltered")}
            </span>
          ) : null}
          {snapshot.sortActive ? (
            <span className="query-result-grid__badge">
              {t("app.query.badgeSorted")}
            </span>
          ) : null}
          {snapshot.layoutDirty ? (
            <span className="query-result-grid__badge">
              {t("app.query.badgeLayoutDirty")}
            </span>
          ) : snapshot.hasCustomLayout ? (
            <span className="query-result-grid__badge">
              {t("app.query.badgeLayout")}
            </span>
          ) : null}
          {saveBlockedReason ? (
            <span
              className="query-result-grid__badge query-result-grid__badge--blocked"
              title={saveBlockedReason}
            >
              {t("app.query.badgeSaveBlocked")}
            </span>
          ) : null}
          {actionMessage ? (
            <span className="query-result-grid__action-msg">{actionMessage}</span>
          ) : null}
        </div>
        <div className="query-result-grid__actions">
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.importFileTitle")}
            aria-label={t("app.query.importFileTitle")}
            disabled={readingImport || importPreview !== null}
            onClick={() => importFileInputRef.current?.click()}
          >
            <Codicon name="file-add" />
          </button>
          <input
            ref={importFileInputRef}
            type="file"
            accept=".xls,.xlsx,.csv,.tsv,.txt,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/tab-separated-values,text/plain"
            hidden
            onChange={(event) => void handleImportFileChange(event)}
          />
          <button
            type="button"
            className="query-result-grid__action query-result-grid__action--save"
            title={
              saveHint ??
              t("app.query.saveChangesTitle")
            }
            aria-label={t("app.query.saveChanges")}
            disabled={!canAttemptSave || openingPreview}
            onClick={() => void handleOpenSavePreview()}
          >
            <Codicon name="save" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.cancelChangesTitle")}
            aria-label={t("app.query.cancelChanges")}
            disabled={pendingChangeCount === 0}
            onClick={handleCancelChanges}
          >
            <Codicon name="discard" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={
              t("app.query.addRowTitle")
            }
            aria-label={t("app.query.addRow")}
            onClick={handleAddRow}
          >
            <Codicon name="add" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={
              t("app.query.duplicateRowTitle")
            }
            aria-label={t("app.query.duplicateRow")}
            onClick={handleDuplicateRow}
          >
            <Codicon name="files" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.deleteRowTitle")}
            aria-label={t("app.query.deleteRow")}
            onClick={handleToggleDeleteRows}
          >
            <Codicon name="trash" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.copySelectionTitle")}
            aria-label={t("app.query.copySelection")}
            onClick={() => void handleCopySelection()}
          >
            <Codicon name="copy" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.copyRowsTitle")}
            aria-label={t("app.query.copySelectedRows")}
            onClick={() => void handleCopyRows()}
          >
            <Codicon name="list-selection" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.copyFilteredTitle")}
            aria-label={t("app.query.copyAllFiltered")}
            onClick={() => void handleCopyAll()}
          >
            <Codicon name="clippy" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.exportMenuTitle")}
            aria-label={t("app.query.exportMenuTitle")}
            aria-haspopup="menu"
            disabled={exportInProgress}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setExportMenu({ top: rect.bottom + 2, left: rect.left });
            }}
          >
            <Codicon name="export" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.clearFiltersTitle")}
            aria-label={t("app.query.clearFiltersTitle")}
            disabled={!snapshot.filterActive && !snapshot.sortActive}
            onClick={handleClearFilters}
          >
            <Codicon name="clear-all" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.saveLayoutTitle")}
            aria-label={t("app.query.saveLayout")}
            disabled={!snapshot.layoutDirty}
            onClick={handleSaveColumnLayout}
          >
            <Codicon name="bookmark" />
          </button>
          <button
            type="button"
            className="query-result-grid__action"
            title={t("app.query.resetLayoutTitle")}
            aria-label={t("app.query.resetLayout")}
            disabled={!snapshot.hasCustomLayout && !snapshot.layoutDirty}
            onClick={handleResetColumnLayout}
          >
            <Codicon name="layout" />
          </button>
        </div>
      </div>
      <div
        className="query-result-grid__body"
        onPasteCapture={handlePasteGridData}
        onMouseOver={(event) => syncPinnedMarkerTitle(event, t("app.query.pinnedColumnsTooltip"))}
        // Already at the bottom, a wheel-down scrolls nothing, so no scroll event fires (e.g.
        // right after cancelling a load). Treat the wheel itself as "load more".
        onWheel={(event) => {
          if (event.deltaY > 0) loadMoreIfAtBottom();
        }}
        onKeyDownCapture={(event) => {
          const target = event.target;
          const isEditableTarget =
            target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            (target instanceof HTMLElement && target.isContentEditable);
          if (
            !isEditableTarget &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            event.key === "Enter" &&
            shouldOpenTextValueEditorOnEnter()
          ) {
            event.preventDefault();
            event.stopPropagation();
            openValueEditor();
            return;
          }
          if (
            !isEditableTarget &&
            event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            event.key === "Enter"
          ) {
            event.preventDefault();
            event.stopPropagation();
            openValueEditor();
            return;
          }
          if (
            !isEditableTarget &&
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "c"
          ) {
            event.preventDefault();
            event.stopPropagation();
            void handleCopySelection();
            return;
          }
          if (
            !isEditableTarget &&
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "a"
          ) {
            event.preventDefault();
            event.stopPropagation();
            handleSelectAllCells();
            return;
          }
          // Keyboard on the last row: like the wheel, moving down scrolls nothing to trigger a load.
          if (!isEditableTarget && (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End")) {
            window.requestAnimationFrame(loadMoreIfAtBottom);
          }
        }}
        onContextMenu={(event) => {
          const target = event.target instanceof Element ? event.target : null;
          const filter = target?.closest(".ag-floating-filter");
          if (filter) {
            const columnId = filter.closest(".ag-header-cell")?.getAttribute("col-id");
            if (columnId && result.columns.includes(columnId)) {
              event.preventDefault();
              const input = target?.closest("input, textarea");
              filterContextInputRef.current =
                input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
                  ? input
                  : null;
              setContextMenu({
                kind: "filter",
                x: event.clientX,
                y: event.clientY,
                columnId,
              });
            }
            return;
          }

          const header = target?.closest(".ag-header-cell");
          const columnId = header?.getAttribute("col-id");
          event.preventDefault();
          if (columnId && result.columns.includes(columnId)) {
            setContextMenu({
              kind: "header",
              x: event.clientX,
              y: event.clientY,
              columnId,
            });
            return;
          }
          setContextMenu({ kind: "data", x: event.clientX, y: event.clientY });
        }}
      >
        <AgGridReact<QueryResultRow>
          key="client"
          theme={gridTheme}
          columnDefs={columnDefs}
          rowData={displayedRowData}
          defaultColDef={defaultColDef}
          // SQL result column labels are always literal strings (e.g. an unaliased
          // `PKG.FUNC('a')` call), never a dotted nested-object path — without this,
          // AG Grid treats any "." in a field name as a nested-path accessor and
          // silently renders such columns as blank/NULL.
          suppressFieldDotNotation
          rowHeight={rowHeight}
          animateRows={false}
          rowBuffer={8}
          // Auto-size only measures rendered columns, so off-screen columns would keep their
          // default width. Render every column so autoSizeColumns can fit all of them.
          suppressColumnVirtualisation
          stopEditingWhenCellsLoseFocus
          getRowId={(params) =>
            params.data ? String(getQueryResultRowIndex(params.data)) : "0"
          }
          rowClassRules={{
            "query-result-grid__row--deleted": (params) => {
              if (!params.data) return false;
              return QueryResultDirtyService.isRowDeleted(
                tabId,
                getQueryResultRowIndex(params.data),
              );
            },
            "query-result-grid__row--new": (params) => {
              if (!params.data) return false;
              return QueryResultDirtyService.isNewRow(
                tabId,
                getQueryResultRowIndex(params.data),
              );
            },
            "query-result-grid__row--dirty": (params) => {
              if (!params.data) return false;
              return QueryResultDirtyService.isRowDirty(
                tabId,
                getQueryResultRowIndex(params.data),
              );
            },
          }}
          rowSelection={{
            mode: "multiRow",
            checkboxes: false,
            headerCheckbox: false,
            enableClickSelection: false,
          }}
          navigateToNextCell={navigateToNextCell}
          onGridReady={handleGridReady}
          onFirstDataRendered={handleFirstDataRendered}
          onBodyScrollEnd={handleBodyScrollEnd}
          onCellContextMenu={handleCellContextMenu}
          onCellDoubleClicked={handleCellDoubleClicked}
          onCellMouseDown={handleCellMouseDown}
          onCellMouseOver={handleCellMouseOver}
          loading={queryBusy}
          readOnlyEdit
          onCellEditRequest={handleCellEditRequest}
          onFilterChanged={() => {
            gridController.refreshSnapshot();
            if (applyingGridQueryStateRef.current) return;
            const api = apiRef.current;
            if (useIncrementalScroll && api) {
              requestServerReshuffle(readGridUiState(api));
              return;
            }
            captureGridUiState();
          }}
          onSortChanged={() => {
            gridController.refreshSnapshot();
            if (applyingGridQueryStateRef.current) return;
            const api = apiRef.current;
            if (useIncrementalScroll && api) {
              requestServerReshuffle(readGridUiState(api));
              return;
            }
            captureGridUiState();
          }}
          onModelUpdated={() => gridController.refreshSnapshot()}
          onSelectionChanged={() => gridController.refreshSnapshot()}
          onColumnResized={(event) => {
            if (event.finished) markLayoutDirty();
          }}
          onColumnMoved={(event) => {
            if (event.finished) markLayoutDirty();
          }}
          onColumnVisible={markLayoutDirty}
          onColumnPinned={markLayoutDirty}
        />
        {appendingRows ? (
          <div className="query-result-grid__loading-more" role="status" aria-live="polite">
            <span className="query-result-grid__loading-spinner" aria-hidden="true" />
            {t("app.query.loadingMoreRows")}
            <button
              type="button"
              className="query-result-grid__loading-cancel"
              onClick={handleCancelAppend}
            >
              {t("app.query.loadingMoreRowsCancel")}
            </button>
          </div>
        ) : null}
      </div>

      {exportMenu ? (
        <ContextMenu
          anchor={exportMenu}
          items={exportMenuItems(t, !!connectionId)}
          onClose={() => setExportMenu(null)}
          onSelect={(item) => {
            setExportMenu(null);
            void (item.id === "exportXlsx" ? handleExportXlsx() : handleExportCsv());
          }}
        />
      ) : null}
      {contextMenu ? (
        <ContextMenu
          anchor={{ top: contextMenu.y, left: contextMenu.x }}
          items={
            contextMenu.kind === "header"
              ? headerContextMenuItems
              : contextMenu.kind === "filter"
                ? filterContextMenuItems
              : gridContextMenuItems
          }
          onClose={() => setContextMenu(null)}
          onSelect={
            contextMenu.kind === "header"
              ? handleHeaderContextMenuSelect
              : contextMenu.kind === "filter"
                ? handleFilterContextMenuSelect
              : handleGridContextMenuSelect
          }
        />
      ) : null}

      {pendingGridReshuffle ? (
        <div className="explorer-mutation-dialog__backdrop" role="presentation">
          <section
            className="explorer-mutation-dialog confirm-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="query-result-reshuffle-title"
          >
            <header className="explorer-mutation-dialog__header">
              <h2 id="query-result-reshuffle-title">{t("app.query.reshuffleUnsavedTitle")}</h2>
            </header>
            <div className="explorer-mutation-dialog__body">
              <p className="explorer-mutation-dialog__summary">{t("app.query.reshuffleUnsavedMessage")}</p>
            </div>
            <footer className="explorer-mutation-dialog__footer">
              <button
                type="button"
                className="explorer-mutation-dialog__button"
                onClick={() => void resolvePendingGridReshuffle("cancel")}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="explorer-mutation-dialog__button explorer-mutation-dialog__button--danger"
                onClick={() => void resolvePendingGridReshuffle("discard")}
              >
                {t("app.query.reshuffleDiscard")}
              </button>
              <button
                type="button"
                className="explorer-mutation-dialog__button explorer-mutation-dialog__button--primary"
                autoFocus
                onClick={() => void resolvePendingGridReshuffle("save")}
              >
                {t("app.query.reshuffleSave")}
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {preview ? (
        <QueryResultUpdateDialog
          tableLabel={tableLabel}
          dirtyRowCount={preview.dirtyRowCount}
          dirtyCellCount={preview.dirtyCellCount}
          deletedRowCount={preview.deletedRowCount}
          insertedRowCount={preview.insertedRowCount}
          truncateRequested={preview.truncateRequested}
          showSqlPreview={preview.showSqlPreview}
          statements={preview.statements}
          hasExecutableChanges={preview.totalWork > 0}
          errorMessage={previewError}
          executing={executingUpdates}
          progress={executionProgress}
          onCancel={handleClosePreview}
          onConfirm={() => void handleConfirmUpdates()}
        />
      ) : null}
      {exportProgressRows !== null ? (
        <div className="query-result-update-dialog__backdrop" role="presentation">
          <section className="query-result-update-dialog query-result-export-progress" role="dialog" aria-modal="true" aria-labelledby="query-result-export-progress-title">
            <header className="query-result-update-dialog__header">
              <h2 id="query-result-export-progress-title">
                {t(progressKind === "copy" ? "app.query.copyAllProgressTitle" : "app.query.csvExportProgressTitle")}
              </h2>
            </header>
            <div className="query-result-update-dialog__body">
              <p className="query-result-update-dialog__hint">
                {t(progressKind === "copy" ? "app.query.copyAllProgressHint" : "app.query.csvExportProgressHint")}
              </p>
              <div className="query-result-update-dialog__progress-status">
                <div className="query-result-update-dialog__progress-track" role="progressbar" aria-label={t("app.query.csvExportProgressRows").replace("{n}", String(exportProgressRows))} aria-busy="true">
                  <div className="query-result-update-dialog__progress-value query-result-export-progress__bar" />
                </div>
                <span>{t("app.query.csvExportProgressRows").replace("{n}", exportProgressRows.toLocaleString())}</span>
              </div>
              {exportStartedAtRef.current !== null ? (() => {
                const seconds = Math.max(0, Math.floor((exportNow - exportStartedAtRef.current) / 1000));
                const elapsed = seconds >= 60
                  ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
                  : `${seconds}s`;
                const rate = seconds > 0 ? Math.round(exportProgressRows / seconds) : 0;
                return (
                  <p className="query-result-update-dialog__hint">
                    {t("app.query.csvExportProgressStats")
                      .replace("{elapsed}", elapsed)
                      .replace("{rate}", rate.toLocaleString())}
                  </p>
                );
              })() : null}
            </div>
            <footer className="query-result-update-dialog__footer">
              <button type="button" onClick={() => exportAbortRef.current?.abort()}>
                {t("app.query.csvExportCancel")}
              </button>
            </footer>
          </section>
        </div>
      ) : null}
      {copyAllPrompt ? (
        <div className="query-result-update-dialog__backdrop" role="presentation">
          <section
            className="query-result-update-dialog query-result-copy-all"
            role="dialog"
            aria-modal="true"
            aria-labelledby="query-result-copy-all-title"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setCopyAllPrompt(null);
              }
            }}
          >
            <header className="query-result-update-dialog__header">
              <h2 id="query-result-copy-all-title">{t("app.query.copyAllPromptTitle")}</h2>
            </header>
            <div className="query-result-update-dialog__body">
              <p className="query-result-update-dialog__hint">
                {serverTotal?.status === "done"
                  ? t("app.query.copyAllPromptMessageTotal")
                      .replace("{total}", serverTotal.count.toLocaleString())
                      .replace("{n}", copyAllPrompt.loadedRows.toLocaleString())
                  : t("app.query.copyAllPromptMessage").replace("{n}", copyAllPrompt.loadedRows.toLocaleString())}
              </p>
              <p className="query-result-update-dialog__hint">
                {t(copyAllTooLarge ? "app.query.copyAllPromptOverLimit" : "app.query.copyAllPromptLimit")
                  .replace("{max}", COPY_ALL_MAX_ROWS.toLocaleString())}
              </p>
            </div>
            <footer className="query-result-update-dialog__footer">
              <button type="button" className="query-result-update-dialog__button" onClick={() => setCopyAllPrompt(null)}>
                {t("app.query.copyAllPromptCancel")}
              </button>
              <button
                type="button"
                className="query-result-update-dialog__button"
                onClick={() => {
                  setCopyAllPrompt(null);
                  void copyLoadedSelection();
                }}
              >
                {t("app.query.copyAllPromptLoaded").replace("{n}", copyAllPrompt.loadedRows.toLocaleString())}
              </button>
              <button
                type="button"
                className="query-result-update-dialog__button query-result-update-dialog__button--primary"
                autoFocus={!copyAllTooLarge}
                disabled={copyAllTooLarge}
                onClick={() => {
                  setCopyAllPrompt(null);
                  void runCopyAll();
                }}
              >
                {t("app.query.copyAllPromptAll")}
              </button>
            </footer>
          </section>
        </div>
      ) : null}
      {importPreview ? (
        <QueryResultImportDialog
          filename={importPreview.filename}
          targetColumns={importPreview.columns}
          target={importPreview.target}
          source={importPreview.source}
          initialTruncate={truncateBeforeImport}
          onCancel={() => setImportPreview(null)}
          onImported={handleFileImported}
        />
      ) : null}
      {readingImport ? <div className="query-result-update-dialog__backdrop"><section className="query-result-update-dialog" role="status" aria-busy="true"><div className="query-result-update-dialog__body">{t("app.query.importReading")}</div></section></div> : null}
      {valueEditorTarget ? (
        <QueryResultValueEditorDialog
          column={valueEditorTarget.column}
          columnIndex={valueEditorTarget.columnIndex}
          rowIndex={valueEditorTarget.rowIndex}
          value={valueEditorTarget.value}
          valueIsTruncated={valueEditorTarget.valueIsTruncated}
          editorKind={valueEditorTarget.editorKind}
          result={result}
          sql={executedSql ?? sql}
          binds={binds}
          connectionId={connectionId}
          onCancel={() => setValueEditorTarget(null)}
          onSave={(value) => {
            if (QueryResultQueryService.isBusy(tabId)) return;
            QueryResultDirtyService.setCell(tabId, valueEditorTarget.rowIndex,
              valueEditorTarget.column, normalizeEditedValue(value, valueEditorTarget.columnIndex));
            setValueEditorTarget(null);
          }}
        />
      ) : null}
    </div>
  );
}

function temporalEditorKind(
  columnType: NonNullable<QueryResultPayload["columnTypes"]>[number] | undefined,
  value: string | null,
): "date" | "time" | "datetime" | null {
  if (!columnType) return null;
  const typeName = columnType.typeName.toUpperCase();
  // Native date/time inputs have no lossless representation for an offset/zone. Keep those as
  // ordinary text until a dedicated time-zone editor is added rather than silently dropping it.
  if (columnType.jdbcType === 2013 || columnType.jdbcType === 2014 || /WITH\s+TIME\s+ZONE/.test(typeName)) {
    return null;
  }
  const hasDate = /DATE|DATETIME|TIMESTAMP/.test(typeName) || columnType.jdbcType === DATE_JDBC_TYPE || TIMESTAMP_JDBC_TYPES.has(columnType.jdbcType);
  const hasTime = /TIME|DATETIME|TIMESTAMP/.test(typeName) || columnType.jdbcType === TIME_JDBC_TYPE || TIMESTAMP_JDBC_TYPES.has(columnType.jdbcType);
  if (hasDate && hasTime) return "datetime";
  if (hasDate) return value && /\d{2}:\d{2}/.test(value) ? "datetime" : "date";
  if (hasTime) return "time";
  return null;
}

/** Converts native-input and ordinary Enter edits to the exact representation shown in the grid. */
function normalizeTemporalValue(
  value: string,
  columnType: NonNullable<QueryResultPayload["columnTypes"]>[number] | undefined,
): string {
  // This is a semantic grid value, not ISO text. In particular, do not turn the `T` in the
  // sentinel into a space before `safeUpdateSql` can translate it to the database's NOW syntax.
  if (isCurrentTimestampValue(value)) return value;
  const kind = temporalEditorKind(columnType, value);
  if (!kind) return value;
  const normalized = value.trim().replace("T", " ");
  if (kind === "date") {
    return normalized.match(/^\d{4}-\d{2}-\d{2}$/) ? normalized : value;
  }
  if (kind === "time") {
    return normalized.match(/^\d{2}:\d{2}$/) ? `${normalized}:00` : normalized;
  }
  if (normalized.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)) {
    return `${normalized}:00`;
  }
  return normalized;
}

function formatRowStatus(
  snapshot: {
    totalRows: number;
    displayedRows: number;
    filterActive: boolean;
  },
  t: (key:
    | "app.query.rowsOf"
    | "app.query.rowsCount"
    | "app.query.rowCountOne") => string,
): string {
  if (snapshot.filterActive && snapshot.displayedRows !== snapshot.totalRows) {
    return t("app.query.rowsOf")
      .replace("{shown}", snapshot.displayedRows.toLocaleString())
      .replace("{total}", snapshot.totalRows.toLocaleString());
  }
  if (snapshot.displayedRows === 1) {
    return t("app.query.rowCountOne");
  }
  return t("app.query.rowsCount").replace(
    "{n}",
    snapshot.displayedRows.toLocaleString(),
  );
}

function statusTitle(
  snapshot: {
    totalRows: number;
    displayedRows: number;
    filterActive: boolean;
    sortActive: boolean;
    hasCustomLayout: boolean;
    layoutDirty: boolean;
  },
  truncated: boolean,
  maxRows: number,
  saveBlockedReason: string | null,
  t: (key:
    | "app.query.statusDisplayed"
    | "app.query.statusTotal"
    | "app.query.statusTruncated"
    | "app.query.statusFilterActive"
    | "app.query.statusSortActive"
    | "app.query.statusLayoutSaved"
    | "app.query.statusLayoutDirty"
    | "app.query.statusHintFilter"
    | "app.query.statusHintEdit") => string,
): string {
  const parts = [
    t("app.query.statusDisplayed").replace("{n}", String(snapshot.displayedRows)),
    t("app.query.statusTotal").replace("{n}", String(snapshot.totalRows)),
  ];
  if (truncated) {
    parts.push(
      t("app.query.statusTruncated").replace("{n}", String(maxRows)),
    );
  }
  if (saveBlockedReason) {
    parts.push(saveBlockedReason);
  }
  if (snapshot.filterActive) parts.push(t("app.query.statusFilterActive"));
  if (snapshot.sortActive) parts.push(t("app.query.statusSortActive"));
  if (snapshot.layoutDirty) {
    parts.push(t("app.query.statusLayoutDirty"));
  } else if (snapshot.hasCustomLayout) {
    parts.push(t("app.query.statusLayoutSaved"));
  }
  parts.push(t("app.query.statusHintFilter"));
  parts.push(t("app.query.statusHintEdit"));
  return parts.join(" · ");
}

export default QueryResultGrid;
