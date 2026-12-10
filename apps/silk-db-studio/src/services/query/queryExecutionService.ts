import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  isQueryResultPayload,
  type QueryRelationKind,
  type QueryResultPayload,
} from "@silk-studio/db-protocol";
import { EditorService } from "@silk-studio/editor/services/editor/editorServiceFacade.ts";
import { EditorGroupsService } from "@silk-studio/editor/services/editor/editorGroupsService.ts";
import type { EditorGroupId } from "@silk-studio/editor/services/editor/editorGroupTypes.ts";
import { ConfigurationService } from "@silk-studio/workbench/platform/configuration/configurationService.ts";
import { tKey } from "@silk-studio/workbench/platform/i18n/activeLocale.ts";
import { AppLogService } from "@silk-studio/workbench/services/diagnostics/appLogService.ts";
import { formatErrorMessage, reportError } from "../formatErrorMessage";
import { bridgeRollback } from "../connection/connectionBridge";
import { invokeJdbcCommand } from "../connection/jdbcInvoke";
import { ConnectionService } from "../connection/connectionService";
import {
  ConnectionTransactionService,
  handleScriptCommit,
  hasUncommittedChanges,
} from "../connection/connectionTransactionService";
import { EditorConnectionBindingService } from "../connection/editorConnectionBindingService";
import { driverAutoCommitsDdl, resolveActiveDriverId } from "../sql/sqlDialect";
import { QueryHistoryService } from "./queryHistoryService";
import type { QueryHistoryStatus } from "./queryHistoryTypes";
import {
  applySqlErrorMarkers,
  clearSqlErrorMarkers,
  type SqlSourceRange,
} from "./sqlErrorMarkers";
import {
  buildLinkedErrorLog,
  type QueryLogPart,
} from "./queryLogNav";
import { buildExplainPlan } from "./sqlExplain";
import {
  assertReadOnlyQueryAllowed,
  isDdlSql,
  isDoBlockSql,
  isPlsqlBlockSql,
  isWriteSql,
} from "./sqlGuard";
import { isPlsqlBlockRequiringSemicolon, stripTrailingSemicolon } from "./sqlExecutable";
import {
  buildQueryResultTabTitle,
  MAX_QUERY_RESULT_TABS,
  type QueryResultTab,
  type QueryResultTabStatus,
} from "./queryResultTab";
import { QueryResultDirtyService } from "./queryResultDirtyService";
import { QueryResultQueryService } from "./queryResultQueryService";
import { isResultTruncated } from "./queryResult";
import { removeResultViewStates } from "./queryResultViewStateService";
import { isObjectEditorTab } from "../connection/objectEditorConstants";
import { pruneObjectEditorSections } from "../connection/objectEditorSectionService";
import { TableDataImportService } from "./tableDataImportService";
import { SqlParameterDialogService } from "./sqlParameterDialogService";
import { collectMybatisFields, isMybatisScript, mergeMybatisParameters } from "./mybatisScript";
import {
  bindSqlParameters,
  collectSqlParameterFields,
  detectSqlParameterOccurrences,
  type BoundSql,
} from "./sqlParameters";
import {
  ensureExecutionConnection,
  resolveExecutionConnectionId,
} from "./resolveExecutionConnection";
import {
  classifyQueryError,
  resolveScriptQueryTimeoutSec,
} from "./queryErrorKind";

export type QueryExecutionStatus =
  | "idle"
  | "running"
  | "success"
  | "error"
  | "cancelled";

export type QueryExecutionState = {
  status: QueryExecutionStatus;
  /** Status-line / message for the current run or active tab. */
  output: string;
  /** Rich log parts for the active output (Ctrl+click error links). */
  logParts: QueryLogPart[] | null;
  /** Active tab result (convenience mirror). */
  result: QueryResultPayload | null;
  lastSql: string;
  tabs: QueryResultTab[];
  activeTabId: string | null;
};

export type QueryExecuteOptions = {
  /** Buffer range of the executed SQL for Monaco error markers. */
  sourceRange?: SqlSourceRange;
  /** Override SQL stored in history (e.g. original statement for Explain). */
  historySql?: string;
  skipHistory?: boolean;
  /** Explorer Open Data — table results may be editable; views/MVs are read-only. */
  relationKind?: QueryRelationKind;
  /** Override the result tab label (e.g. schema.object from the explorer). */
  tabTitle?: string;
  /**
   * JDBC session key (profile id). When omitted, uses the active editor tab
   * connection binding (MC-D).
   */
  connectionId?: string;
  /**
   * Result-session owner (usually an editor tab id). Open Data uses a synthetic
   * key. When omitted, uses the active editor tab (MC-E).
   */
  ownerId?: string;
};

type QueryExecutionListener = () => void;

type SessionRuntime = {
  runGeneration: number;
  cancelRequested: boolean;
  runTabOrdinal: number;
  activeRunConnectionId: string | null;
};

const INITIAL_STATE: QueryExecutionState = {
  status: "idle",
  output: "",
  logParts: null,
  result: null,
  lastSql: "",
  tabs: [],
  activeTabId: null,
};

/** Wall-clock time from sending a statement to receiving its first result page. */
function formatQueryElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const ORPHAN_OWNER_ID = "__orphan__";
const OPEN_DATA_OWNER_PREFIX = "open-data:";

/** What the SQL itself printed (DBMS_OUTPUT, PRINT, RAISE NOTICE), under a heading. */
function formatServerOutput(payload: QueryResultPayload): string {
  return payload.serverOutput
    ? `[${tKey("app.query.serverOutput")}]\n${payload.serverOutput}`
    : "";
}

function idleOutput(): string {
  return tKey("app.query.idleOutput");
}

function emptySession(): QueryExecutionState {
  return { ...INITIAL_STATE };
}

function isSyntheticOwnerId(ownerId: string): boolean {
  return (
    ownerId === ORPHAN_OWNER_ID || ownerId.startsWith(OPEN_DATA_OWNER_PREFIX)
  );
}

/** Stable owner key for explorer Open Data result sessions. */
export function buildOpenDataOwnerId(
  profileId: string,
  schemaName: string,
  objectName: string,
  catalogName?: string | null,
): string {
  const catalogPrefix = catalogName?.trim() ? `${catalogName.trim()}:` : "";
  return `${OPEN_DATA_OWNER_PREFIX}${profileId}:${catalogPrefix}${schemaName}.${objectName}`;
}

class QueryExecutionServiceImpl {
  /** Per editor-tab (or synthetic) result session — MC-E. */
  private readonly sessions = new Map<string, QueryExecutionState>();
  private readonly runtimes = new Map<string, SessionRuntime>();
  /** Which session each editor group's panel currently shows. */
  private readonly viewOwnerIds = new Map<EditorGroupId, string>();
  /** Last active tab per group — used to detect focus/tab changes only. */
  private readonly lastActiveIdsByGroup = new Map<EditorGroupId, string | null>();
  private readonly listeners = new Set<QueryExecutionListener>();
  private tabSequence = 0;
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    EditorGroupsService.onDidChangeAnyGroup(() => {
      this.syncWithEditorTabs();
    });
    EditorGroupsService.onDidRemoveGroup((groupId) => {
      this.viewOwnerIds.delete(groupId);
      this.lastActiveIdsByGroup.delete(groupId);
    });
    this.syncWithEditorTabs();
  }

  getState(groupId: EditorGroupId): QueryExecutionState {
    const ownerId = this.viewOwnerIds.get(groupId) ?? null;
    if (!ownerId) {
      return { ...INITIAL_STATE, output: idleOutput() };
    }
    const session = this.sessions.get(ownerId) ?? emptySession();
    if (session.status === "idle" && session.tabs.length === 0) {
      return { ...session, output: idleOutput() };
    }
    return session;
  }

  /** Read a session directly by its owner id, with no group indirection — for views (e.g. the object editor's Data tab) that own a fixed session independent of any split group. */
  getSessionState(ownerId: string): QueryExecutionState {
    const session = this.sessions.get(ownerId) ?? emptySession();
    if (session.status === "idle" && session.tabs.length === 0) {
      return { ...session, output: idleOutput() };
    }
    return session;
  }

  /** Owner id for the given group's panel session (editor tab or open-data). */
  getViewOwnerId(groupId: EditorGroupId): string | null {
    return this.viewOwnerIds.get(groupId) ?? null;
  }

  isRunning(groupId: EditorGroupId): boolean {
    return this.getState(groupId).status === "running";
  }

  setActiveTab(groupId: EditorGroupId, tabId: string): void {
    const ownerId = this.viewOwnerIds.get(groupId);
    if (!ownerId) return;
    const session = this.sessions.get(ownerId);
    if (!session) return;
    const tab = session.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    this.setSessionState(ownerId, {
      ...session,
      status: tab.status === "success" ? "success" : tab.status,
      output: tab.output,
      logParts: tab.logParts ?? null,
      result: tab.result,
      lastSql: tab.sql,
      activeTabId: tab.id,
    });
  }

  closeTab(groupId: EditorGroupId, tabId: string): void {
    const ownerId = this.findOwnerForResultTab(tabId) ?? this.viewOwnerIds.get(groupId);
    if (!ownerId) return;
    const session = this.sessions.get(ownerId);
    if (!session) return;

    this.disposeResultTabs([tabId]);
    const tabs = session.tabs.filter((item) => item.id !== tabId);
    if (tabs.length === session.tabs.length) return;

    if (tabs.length === 0) {
      this.setSessionState(ownerId, {
        status: session.status === "running" ? "running" : "idle",
        output:
          session.status === "running" ? session.output : idleOutput(),
        logParts: null,
        result: null,
        lastSql: session.lastSql,
        tabs: [],
        activeTabId: null,
      });
      return;
    }

    const closingActive = session.activeTabId === tabId;
    let activeTabId = session.activeTabId;
    if (closingActive) {
      const closedIndex = session.tabs.findIndex((item) => item.id === tabId);
      const next =
        tabs[Math.min(closedIndex, tabs.length - 1)] ?? tabs[tabs.length - 1];
      activeTabId = next.id;
    }

    const active = tabs.find((item) => item.id === activeTabId) ?? tabs[0];
    this.setSessionState(ownerId, {
      status: active.status === "success" ? "success" : active.status,
      output: active.output,
      logParts: active.logParts ?? null,
      result: active.result,
      lastSql: active.sql,
      tabs,
      activeTabId: active.id,
    });
  }

  closeAllTabs(groupId: EditorGroupId): void {
    const ownerId = this.viewOwnerIds.get(groupId);
    if (!ownerId) return;
    const session = this.sessions.get(ownerId) ?? emptySession();
    this.disposeResultTabs(session.tabs.map((tab) => tab.id));
    this.setSessionState(ownerId, {
      status: session.status === "running" ? "running" : "idle",
      output: session.status === "running" ? session.output : idleOutput(),
      logParts: null,
      result: null,
      lastSql: session.lastSql,
      tabs: [],
      activeTabId: null,
    });
  }

  /** Execute a single write statement without opening a new result tab. */
  async executeWriteStatement(
    sql: string,
    options?: Pick<QueryExecuteOptions, "connectionId">,
  ): Promise<void> {
    if (!isTauri()) {
      throw new Error("Database writes are available in the desktop app only.");
    }

    const connectionId = resolveExecutionConnectionId(options);
    const readOnly = ConfigurationService.getValue("database.readOnly");
    assertReadOnlyQueryAllowed(sql, readOnly);
    await ensureExecutionConnection(connectionId);

    const payload = await this.invokeQuery(connectionId, sql, readOnly);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid query result payload from desktop bridge.");
    }

    const record = payload as Record<string, unknown>;
    if (record.kind === "update" || record.kind === "resultSet") {
      return;
    }
    throw new Error("Unexpected response while executing UPDATE.");
  }

  /** Runs after the results are published; the run itself does not wait for the user's answer. */
  private reconcileScriptCommit(connectionId: string, succeededSql: string[], hadError: boolean): void {
    void handleScriptCommit(connectionId, succeededSql, hadError).catch((error) => {
      console.warn("[silk.transaction] commit check failed", connectionId, error);
    });
  }

  /** Connection the owner's current run is using, if one is running. */
  getRunConnectionId(ownerId: string): string | null {
    return this.runtimes.get(ownerId)?.activeRunConnectionId ?? null;
  }

  /** Re-run the tab's SELECT and replace its grid data in place. */
  async refreshTabResult(tabId: string): Promise<void> {
    const ownerId = this.findOwnerForResultTab(tabId);
    if (!ownerId) {
      throw new Error("Result tab not found.");
    }
    const session = this.sessions.get(ownerId);
    const tab = session?.tabs.find((item) => item.id === tabId);
    if (!tab || !session) {
      throw new Error("Result tab not found.");
    }

    if (!isTauri()) {
      throw new Error("Refreshing results is available in the desktop app only.");
    }

    try {
      const payload = await QueryResultQueryService.reload(tabId);
      if (!payload) return;
      const current = this.sessions.get(ownerId);
      if (!current?.tabs.some((item) => item.id === tabId)) return;
      const tabs = current.tabs.map((item) => item.id === tabId ? {
        ...item, result: payload, status: "success" as const, output: payload.message || item.output,
      } : item);
      const active = tabs.find((item) => item.id === current.activeTabId);
      this.setSessionState(ownerId, { ...current, tabs,
        status: active?.status ?? current.status,
        result: active?.result ?? current.result,
        output: active?.output ?? current.output,
      });
    } catch (error) {
      const current = this.sessions.get(ownerId);
      if (!current?.tabs.some((item) => item.id === tabId)) return;
      const output = formatErrorMessage(error, "Failed to refresh result.");
      this.setSessionState(ownerId, { ...current,
        tabs: current.tabs.map((item) => item.id === tabId ? { ...item, status: "error", output } : item),
        status: current.activeTabId === tabId ? "error" : current.status,
        output: current.activeTabId === tabId ? output : current.output,
      });
      throw error;
    }
  }

  /**
   * Best-effort refetch of every open SELECT result tab bound to `connectionId`
   * (e.g. after a manual rollback from the status bar — those tabs are still
   * showing the now-discarded edited values otherwise).
   */
  async refreshResultTabsForConnection(connectionId: string): Promise<void> {
    const id = connectionId.trim();
    if (!id) return;

    const tabIds: string[] = [];
    for (const session of this.sessions.values()) {
      for (const tab of session.tabs) {
        if (tab.connectionId?.trim() === id && tab.result?.kind === "resultSet") {
          tabIds.push(tab.id);
        }
      }
    }

    const failures: unknown[] = [];
    // Start all refreshes before awaiting any one result, invalidating every old page request.
    await Promise.all(tabIds.map(async (tabId) => {
      try { await this.refreshTabResult(tabId); }
      catch (error) { failures.push(error); }
    }));
    if (failures.length) throw new Error(failures.map((error) => formatErrorMessage(error, "Refresh failed")).join("; "));
  }

  /** Prevent a run started before a transaction outcome from publishing a late result. */
  invalidateRunningQueriesForConnection(connectionId: string): void {
    for (const [ownerId, runtime] of this.runtimes) {
      if (runtime.activeRunConnectionId !== connectionId) continue;
      runtime.runGeneration++;
      runtime.cancelRequested = true;
      runtime.activeRunConnectionId = null;
      const session = this.sessions.get(ownerId);
      if (session?.status === "running") this.setSessionState(ownerId, {
        ...session, status: "cancelled", output: tKey("app.query.cancelled"),
      });
    }
  }

  async execute(sql: string, options?: QueryExecuteOptions): Promise<void> {
    const ownerId = this.resolveOwnerId(options);
    const viewGroupId = EditorGroupsService.getFocusedGroupId();
    const statement = stripTrailingSemicolon(sql.trim());
    if (!statement) {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "error",
        output: tKey("app.query.emptyQuery"),
        lastSql: sql,
      });
      return;
    }

    await this.executeStatements(
      [{ sql: statement, range: options?.sourceRange }],
      options,
    );
  }

  /**
   * Run one or more statements sequentially. Each statement becomes its own tab
   * for this run only — a new execute replaces prior result tabs for this owner.
   */
  async executeStatements(
    statements: Array<{ sql: string; range?: SqlSourceRange }>,
    options?: QueryExecuteOptions,
  ): Promise<void> {
    const ownerId = this.resolveOwnerId(options);
    const viewGroupId = EditorGroupsService.getFocusedGroupId();
    const prepared = statements
      .map((item) => ({
        sql: stripTrailingSemicolon(item.sql.trim()),
        range: item.range,
      }))
      .filter((item) => item.sql.length > 0);

    if (prepared.length === 0) {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "error",
        output: tKey("app.query.emptyQuery"),
      });
      return;
    }

    // Fail fast when the tab has no connection target (before parameter prompts).
    let connectionId: string | null =
      options?.connectionId?.trim() ||
      EditorConnectionBindingService.getActiveBinding().profileId?.trim() ||
      null;
    if (isTauri()) {
      connectionId = resolveExecutionConnectionId(options);
    }

    const boundList: Array<{
      sql: string;
      range?: SqlSourceRange;
      bound: BoundSql;
    }> = [];

    for (const item of prepared) {
      const resolved = await this.prepareStatementBinds(item.sql, ownerId, viewGroupId);
      if (resolved === "failed") return;
      if (resolved === "cancelled") {
        this.patchRunStatus(viewGroupId, ownerId, {
          status: "cancelled",
          output: tKey("app.query.parametersCancelled"),
          lastSql: item.sql,
        });
        return;
      }
      boundList.push({ sql: item.sql, range: item.range, bound: resolved });
    }

    if (!isSyntheticOwnerId(ownerId) && !EditorGroupsService.getGroupIds().some((id) =>
      EditorGroupsService.getGroup(id).getTabs().some((tab) => tab.id === ownerId),
    )) return;
    const runtime = this.ensureRuntime(ownerId);
    const generation = ++runtime.runGeneration;
    runtime.cancelRequested = false;
    clearSqlErrorMarkers();

    runtime.activeRunConnectionId = connectionId;
    const runOptions: QueryExecuteOptions = {
      ...options,
      ownerId,
      connectionId: connectionId ?? undefined,
    };

    const total = boundList.length;
    this.beginRun(
      viewGroupId,
      ownerId,
      boundList[0].sql,
      total === 1
        ? tKey("app.query.executing")
        : tKey("app.query.executingProgress")
            .replace("{current}", "1")
            .replace("{total}", String(total)),
    );

    try {
      if (!isTauri()) {
        if (!this.isCurrentRun(ownerId, generation)) return;
        for (let index = 0; index < boundList.length; index += 1) {
          if (
            !this.isCurrentRun(ownerId, generation) ||
            runtime.cancelRequested
          ) {
            this.finishCancelled(
              ownerId,
              boundList[index].sql,
              performance.now(),
              runOptions,
            );
            return;
          }
          const item = boundList[index];
          const output = `Desktop-only JDBC execution.\n\nSQL:\n${item.sql}`;
          this.commitTab(ownerId, {
            sql: item.sql,
            output,
            result: null,
            status: "success",
            connectionId: connectionId ?? undefined,
          });
          this.recordHistory(
            ownerId,
            item.sql,
            "success",
            performance.now(),
            output,
            runOptions,
          );
        }
        return;
      }

      await ensureExecutionConnection(connectionId!);
      const readOnly = ConfigurationService.getValue("database.readOnly");
      const succeededSql: string[] = [];
      let hadError = false;

      for (let index = 0; index < boundList.length; index += 1) {
        if (!this.isCurrentRun(ownerId, generation)) {
          return;
        }
        if (runtime.cancelRequested) {
          this.finishCancelled(
            ownerId,
            boundList[index].sql,
            performance.now(),
            runOptions,
          );
          return;
        }

        const item = boundList[index];
        if (total > 1) {
          this.patchRunStatus(viewGroupId, ownerId, {
            status: "running",
            output: `Executing ${index + 1}/${total}...`,
            lastSql: item.sql,
          });
        }

        const startedAt = performance.now();
        try {
          assertReadOnlyQueryAllowed(item.sql, readOnly);
          const payload = await this.invokeQuery(
            connectionId!,
            item.bound.sql,
            readOnly,
            item.bound.binds,
          );

          if (!this.isCurrentRun(ownerId, generation)) {
            return;
          }
          if (runtime.cancelRequested) {
            this.finishCancelled(ownerId, item.sql, startedAt, runOptions);
            return;
          }
          if (!isQueryResultPayload(payload)) {
            throw new Error("Invalid query result payload from desktop bridge.");
          }

          succeededSql.push(item.sql);
          this.commitTab(ownerId, {
            sql: item.sql,
            executedSql: item.bound.sql,
            binds: item.bound.binds,
            output: [
              `${payload.message} · ${formatQueryElapsed(performance.now() - startedAt)}`,
              formatServerOutput(payload),
            ].filter(Boolean).join("\n\n"),
            result: payload,
            status: "success",
            relationKind: options?.relationKind,
            title: options?.tabTitle,
            connectionId: connectionId!,
          });
          this.recordHistory(
            ownerId,
            options?.historySql && total === 1
              ? options.historySql
              : item.sql,
            "success",
            startedAt,
            payload.message,
            runOptions,
          );
        } catch (error) {
          if (!this.isCurrentRun(ownerId, generation)) {
            return;
          }
          if (
            runtime.cancelRequested ||
            classifyQueryError(error) === "cancel"
          ) {
            this.finishCancelled(ownerId, item.sql, startedAt, runOptions);
            return;
          }

          hadError = true;
          const message = this.formatQueryFailureMessage(error);
          const linked = buildLinkedErrorLog(message, item.range ?? null);
          this.commitTab(ownerId, {
            sql: item.sql,
            output: linked.output,
            logParts: linked.logParts,
            result: null,
            status: "error",
            relationKind: options?.relationKind,
            title: options?.tabTitle,
            connectionId: connectionId!,
          });
          this.recordHistory(
            ownerId,
            item.sql,
            "error",
            startedAt,
            message,
            runOptions,
          );
          applySqlErrorMarkers(message, item.range ?? null);
          // Continue remaining statements so N selections still yield N tabs.
        }
      }
      this.reconcileScriptCommit(connectionId!, succeededSql, hadError);
    } catch (error) {
      // Connection / setup failure before any statement.
      this.handleRunError(
        ownerId,
        error,
        boundList[0]?.sql ?? prepared[0].sql,
        generation,
        performance.now(),
        {
          ...runOptions,
          sourceRange: boundList[0]?.range ?? prepared[0].range,
        },
      );
    } finally {
      if (this.isCurrentRun(ownerId, generation)) {
        runtime.activeRunConnectionId = null;
      }
    }
  }

  /**
   * Execute Script: run batches/statements sequentially. Result-set payloads open
   * result tabs; update-only / message outcomes are aggregated into one Script log
   * tab (avoids thousands of tabs for GO / DDL scripts).
   */
  async executeScript(
    statements: Array<{ sql: string; range?: SqlSourceRange }>,
    options?: QueryExecuteOptions,
  ): Promise<void> {
    const ownerId = this.resolveOwnerId(options);
    const viewGroupId = EditorGroupsService.getFocusedGroupId();
    const prepared = statements
      .map((item) => ({
        sql: stripTrailingSemicolon(item.sql.trim()),
        range: item.range,
      }))
      .filter((item) => item.sql.length > 0);

    if (prepared.length === 0) {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "error",
        output: tKey("app.query.emptyQuery"),
      });
      return;
    }

    let connectionId: string | null =
      options?.connectionId?.trim() ||
      EditorConnectionBindingService.getActiveBinding().profileId?.trim() ||
      null;
    if (isTauri()) {
      connectionId = resolveExecutionConnectionId(options);
    }

    const boundList: Array<{
      sql: string;
      range?: SqlSourceRange;
      bound: BoundSql;
    }> = [];

    for (const item of prepared) {
      const resolved = await this.prepareStatementBinds(item.sql, ownerId, viewGroupId);
      if (resolved === "failed") return;
      if (resolved === "cancelled") {
        this.patchRunStatus(viewGroupId, ownerId, {
          status: "cancelled",
          output: tKey("app.query.parametersCancelled"),
          lastSql: item.sql,
        });
        return;
      }
      boundList.push({ sql: item.sql, range: item.range, bound: resolved });
    }

    const runtime = this.ensureRuntime(ownerId);
    const generation = ++runtime.runGeneration;
    runtime.cancelRequested = false;
    clearSqlErrorMarkers();

    runtime.activeRunConnectionId = connectionId;
    const runOptions: QueryExecuteOptions = {
      ...options,
      ownerId,
      connectionId: connectionId ?? undefined,
    };

    const total = boundList.length;
    const scriptRunId = `script-${Date.now()}`;
    const scriptSql = boundList.map((item) => item.sql).join("\nGO\n");
    const historySql =
      options?.historySql ??
      (scriptSql.length > 2000
        ? `${scriptSql.slice(0, 2000)}\n/* … */`
        : scriptSql);

    this.beginRun(
      viewGroupId,
      ownerId,
      boundList[0].sql,
      total === 1
        ? tKey("app.query.executingScript")
        : tKey("app.query.executingScriptProgress")
            .replace("{current}", "1")
            .replace("{total}", String(total)),
    );
    void AppLogService.info(
      `Script run started. runId=${scriptRunId} ownerId=${ownerId} groupId=${viewGroupId} batches=${total}`,
      "query.executeScript",
    );

    const logLines: string[] = [];
    const metaLines: string[] = [];
    let successCount = 0;
    let errorCount = 0;
    let resultSetCount = 0;
    let lastErrorRange: SqlSourceRange | null = null;
    let lastErrorMessage = "";
    let linkedError: ReturnType<typeof buildLinkedErrorLog> | null = null;
    const startedAt = performance.now();

    const appendLog = (line: string) => {
      logLines.push(line);
    };

    const appendMeta = (line: string) => {
      metaLines.push(line);
    };

    const buildPrefaceLines = (): string[] => {
      const lines: string[] = [];
      if (successCount > 0) {
        lines.push(
          tKey("app.query.scriptSuccessSummary").replace(
            "{count}",
            String(successCount),
          ),
        );
      }
      if (resultSetCount > 0) {
        lines.push(
          tKey("app.query.scriptResultSetSummary").replace(
            "{count}",
            String(resultSetCount),
          ),
        );
      }
      lines.push(...metaLines);
      return lines;
    };

    const buildScriptLogLines = (): string[] => {
      const lines = buildPrefaceLines();
      if (logLines.length > 0) {
        if (lines.length > 0) {
          lines.push("");
        }
        lines.push(...logLines);
      }
      return lines;
    };

    const buildScriptLogParts = (): QueryLogPart[] | null => {
      if (!linkedError) return null;
      const preface = buildPrefaceLines();
      const parts: QueryLogPart[] = [];
      if (preface.length > 0) {
        parts.push({ kind: "text", text: `${preface.join("\n")}\n\n` });
      }
      parts.push(...linkedError.logParts);
      return parts;
    };

    try {
      if (!isTauri()) {
        if (!this.isCurrentRun(ownerId, generation)) return;
        successCount = boundList.length;
        this.commitScriptOutcome(ownerId, {
          scriptSql,
          logLines: buildScriptLogLines(),
          successCount,
          errorCount,
          plannedTotal: total,
          connectionId: connectionId ?? undefined,
        });
        this.recordHistory(
          ownerId,
          historySql,
          "success",
          startedAt,
          buildScriptLogLines().join("\n"),
          runOptions,
        );
        return;
      }

      await ensureExecutionConnection(connectionId!);
      const readOnly = ConfigurationService.getValue("database.readOnly");
      const configuredTimeout = ConfigurationService.getValue(
        "database.queryTimeoutSec",
      );
      const scriptTimeoutSec =
        resolveScriptQueryTimeoutSec(configuredTimeout);

      const succeededScriptSql: string[] = [];

      for (let index = 0; index < boundList.length; index += 1) {
        if (!this.isCurrentRun(ownerId, generation)) {
          void AppLogService.warn(
            `Script run superseded before batch. runId=${scriptRunId} ownerId=${ownerId} batch=${index + 1}/${total}`,
            "query.executeScript",
          );
          return;
        }
        if (runtime.cancelRequested) {
          this.finishCancelled(ownerId, boundList[index].sql, startedAt, {
            ...runOptions,
            historySql,
          });
          return;
        }

        const item = boundList[index];
        if (total > 1) {
          this.patchRunStatus(viewGroupId, ownerId, {
            status: "running",
            output: tKey("app.query.executingScriptProgress")
              .replace("{current}", String(index + 1))
              .replace("{total}", String(total)),
            lastSql: item.sql,
          });
        }

        const batchStartedAt = performance.now();
        try {
          assertReadOnlyQueryAllowed(item.sql, readOnly);
          const payload = await this.invokeQuery(
            connectionId!,
            item.bound.sql,
            readOnly,
            item.bound.binds,
            scriptTimeoutSec,
          );

          void AppLogService.info(
            `Script batch response received. runId=${scriptRunId} batch=${index + 1}/${total} kind=${isQueryResultPayload(payload) ? payload.kind : typeof payload}`,
            "query.executeScript",
          );

          if (!this.isCurrentRun(ownerId, generation)) {
            void AppLogService.warn(
              `Script run superseded after batch response. runId=${scriptRunId} ownerId=${ownerId} batch=${index + 1}/${total}`,
              "query.executeScript",
            );
            return;
          }
          if (runtime.cancelRequested) {
            this.finishCancelled(ownerId, item.sql, startedAt, {
              ...runOptions,
              historySql,
            });
            return;
          }
          if (!isQueryResultPayload(payload)) {
            throw new Error("Invalid query result payload from desktop bridge.");
          }

          successCount += 1;
          succeededScriptSql.push(item.sql);
          if (payload.kind === "resultSet") {
            resultSetCount += 1;
            this.commitTab(ownerId, {
              sql: item.sql,
              executedSql: item.bound.sql,
              binds: item.bound.binds,
              output: `${payload.message} · ${formatQueryElapsed(performance.now() - batchStartedAt)}`,
              result: payload,
              status: "success",
              connectionId: connectionId!,
            });
          }
          // Update-only successes are summarized at the end (no per-batch OK lines).
          const printed = formatServerOutput(payload);
          if (printed) appendLog(printed);
        } catch (error) {
          if (!this.isCurrentRun(ownerId, generation)) {
            return;
          }
          if (
            runtime.cancelRequested ||
            classifyQueryError(error) === "cancel"
          ) {
            this.finishCancelled(ownerId, item.sql, startedAt, {
              ...runOptions,
              historySql,
            });
            return;
          }

          const message = this.formatQueryFailureMessage(
            error,
            scriptTimeoutSec,
          );
          errorCount += 1;
          lastErrorRange = item.range ?? null;
          lastErrorMessage = message;
          linkedError = buildLinkedErrorLog(message, item.range ?? null, {
            batchIndex: index + 1,
            batchTotal: total,
          });
          appendLog(linkedError.output);

          const remaining = total - (index + 1);
          appendMeta(
            remaining > 0
              ? tKey("app.query.scriptStoppedOnError").replace(
                  "{count}",
                  String(remaining),
                )
              : tKey("app.query.scriptStoppedOnErrorLast"),
          );

          // Stop + rollback (DBeaver default): do not continue remaining batches.
          try {
            const rollback = await bridgeRollback(connectionId!);
            if (rollback.rolledBack) {
              ConnectionTransactionService.clear(connectionId!);
              appendMeta(tKey("app.query.scriptRolledBack"));
            } else {
              appendMeta(tKey("app.query.scriptRollbackSkippedAutoCommit"));
            }
          } catch (rollbackError) {
            appendMeta(
              tKey("app.query.scriptRollbackFailed").replace(
                "{message}",
                formatErrorMessage(rollbackError, String(rollbackError)),
              ),
            );
          }
          break;
        }
      }

      if (!this.isCurrentRun(ownerId, generation)) {
        return;
      }

      const status: QueryResultTabStatus =
        errorCount > 0 ? "error" : "success";
      appendMeta(
        tKey("app.query.scriptElapsed").replace(
          "{elapsed}",
          formatQueryElapsed(performance.now() - startedAt),
        ),
      );
      const scriptLog = buildScriptLogLines();

      this.commitScriptOutcome(ownerId, {
        scriptSql,
        logLines: scriptLog,
        logParts: buildScriptLogParts(),
        successCount,
        errorCount,
        plannedTotal: total,
        connectionId: connectionId ?? undefined,
        status,
      });
      void AppLogService.info(
        `Script result tab committed. runId=${scriptRunId} ownerId=${ownerId} groupId=${viewGroupId} successfulBatches=${successCount} failedBatches=${errorCount} resultSets=${resultSetCount}`,
        "query.executeScript",
      );

      this.reconcileScriptCommit(connectionId!, succeededScriptSql, errorCount > 0);

      if (errorCount > 0 && lastErrorMessage) {
        applySqlErrorMarkers(lastErrorMessage, lastErrorRange, {
          reveal: true,
        });
      }

      this.recordHistory(
        ownerId,
        historySql,
        errorCount > 0 ? "error" : "success",
        startedAt,
        scriptLog.join("\n"),
        runOptions,
      );
    } catch (error) {
      this.handleRunError(
        ownerId,
        error,
        boundList[0]?.sql ?? prepared[0].sql,
        generation,
        startedAt,
        {
          ...runOptions,
          historySql,
          sourceRange: boundList[0]?.range ?? prepared[0].range,
        },
      );
    } finally {
      if (this.isCurrentRun(ownerId, generation)) {
        runtime.activeRunConnectionId = null;
      }
    }
  }

  /**
   * Runs a driver-specific Explain / Explain Plan for the given statement and
   * shows the plan result in the panel (same result grid as normal execute).
   */
  async explain(sql: string, options?: QueryExecuteOptions): Promise<void> {
    const ownerId = this.resolveOwnerId(options);
    const viewGroupId = EditorGroupsService.getFocusedGroupId();
    const statement = stripTrailingSemicolon(sql.trim());
    if (!statement) {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "error",
        output: tKey("app.query.emptyExplain"),
        lastSql: sql,
      });
      return;
    }

    const bound = await this.prepareStatementBinds(statement, ownerId, viewGroupId);
    if (bound === "failed") return;
    if (bound === "cancelled") {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "cancelled",
        output: tKey("app.query.parametersCancelled"),
        lastSql: statement,
      });
      return;
    }

    const connectionId = isTauri()
      ? resolveExecutionConnectionId(options)
      : options?.connectionId?.trim() ||
        EditorConnectionBindingService.getActiveBinding().profileId?.trim() ||
        null;
    const runOptions: QueryExecuteOptions = {
      ...options,
      ownerId,
      connectionId: connectionId ?? undefined,
    };

    const driverId = resolveActiveDriverId(connectionId);
    const plan = buildExplainPlan(driverId, bound.sql);
    if (plan.steps.length === 0) {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "error",
        output: tKey("app.query.nothingToExplain"),
        lastSql: statement,
      });
      return;
    }

    const runtime = this.ensureRuntime(ownerId);
    const generation = ++runtime.runGeneration;
    runtime.cancelRequested = false;
    runtime.activeRunConnectionId = connectionId;
    const startedAt = performance.now();
    clearSqlErrorMarkers();

    const historySql = options?.historySql ?? `${plan.label}\n${statement}`;
    const displaySql =
      plan.steps.find((step) => step.captureResult)?.sql ?? statement;

    this.beginRun(viewGroupId, ownerId, displaySql, `Running ${plan.label}...`);

    const teardownSql =
      plan.steps.find((step) => step.kind === "teardown")?.sql ?? null;
    let captured: QueryResultPayload | null = null;
    let capturedMessage = "";
    /** SQL Server SHOWPLAN was turned on — must restore even on failure. */
    let showplanArmed = false;

    try {
      if (!isTauri()) {
        if (!this.isCurrentRun(ownerId, generation)) return;
        const preview = plan.steps
          .filter((step) => step.kind !== "teardown")
          .map((step) => step.sql)
          .join("\n\n");
        const output = `Desktop-only JDBC explain.\n\n${plan.label} steps:\n${preview}`;
        this.commitTab(ownerId, {
          sql: displaySql,
          output,
          result: null,
          status: "success",
          connectionId: connectionId ?? undefined,
        });
        this.recordHistory(
          ownerId,
          historySql,
          "success",
          startedAt,
          output,
          runOptions,
        );
        return;
      }

      await ensureExecutionConnection(connectionId!);

      for (const step of plan.steps) {
        if (step.kind === "teardown") {
          continue;
        }

        if (
          runtime.cancelRequested ||
          !this.isCurrentRun(ownerId, generation)
        ) {
          break;
        }

        // Explain does not execute DML (SHOWPLAN / EXPLAIN PLAN). Always talk to the
        // agent with readOnly=false so Oracle can write PLAN_TABLE and SQL Server can
        // accept subject DML under SHOWPLAN. Frontend still blocks accidental writes
        // for normal execute via assertReadOnlyQueryAllowed.
        const stepBinds =
          bound.binds.length > 0 &&
          (step.sql === bound.sql || step.sql.endsWith(bound.sql))
            ? bound.binds
            : undefined;
        const payload = await this.invokeQuery(
          connectionId!,
          step.sql,
          false,
          stepBinds,
        );

        if (step.kind === "setup" && driverId === "sqlserver") {
          showplanArmed = true;
        }

        if (!this.isCurrentRun(ownerId, generation)) {
          return;
        }

        if (runtime.cancelRequested) {
          this.finishCancelled(ownerId, displaySql, startedAt, {
            ...runOptions,
            historySql,
          });
          return;
        }

        if (!isQueryResultPayload(payload)) {
          throw new Error("Invalid query result payload from desktop bridge.");
        }

        if (step.captureResult) {
          captured = payload;
          capturedMessage = payload.message;
        }
      }

      if (!this.isCurrentRun(ownerId, generation)) {
        return;
      }

      if (runtime.cancelRequested) {
        this.finishCancelled(ownerId, displaySql, startedAt, {
          ...runOptions,
          historySql,
        });
        return;
      }

      if (!captured) {
        throw new Error("Explain completed without a plan result.");
      }

      const output = `${capturedMessage || `${plan.label} completed.`} · ${formatQueryElapsed(performance.now() - startedAt)}`;
      this.commitTab(ownerId, {
        sql: displaySql,
        executedSql: bound.sql,
        binds: bound.binds,
        output,
        result: captured,
        status: "success",
        connectionId: connectionId!,
      });
      this.recordHistory(
        ownerId,
        historySql,
        "success",
        startedAt,
        output,
        runOptions,
      );
    } catch (error) {
      this.handleRunError(ownerId, error, displaySql, generation, startedAt, {
        ...runOptions,
        historySql,
      });
    } finally {
      if (showplanArmed && teardownSql && isTauri() && connectionId) {
        try {
          await this.invokeQuery(connectionId, teardownSql, false);
        } catch (teardownError) {
          console.warn(
            "[silk.query.explain] failed to restore SHOWPLAN session state",
            teardownError,
          );
        }
      }
      if (this.isCurrentRun(ownerId, generation)) {
        runtime.activeRunConnectionId = null;
      }
    }
  }

  async cancel(groupId: EditorGroupId): Promise<void> {
    const ownerId = this.viewOwnerIds.get(groupId);
    if (!ownerId) return;
    const session = this.sessions.get(ownerId);
    if (!session || session.status !== "running") {
      return;
    }

    const runtime = this.ensureRuntime(ownerId);
    runtime.cancelRequested = true;
    this.patchRunStatus(groupId, ownerId, {
      status: "running",
      output: tKey("app.query.cancelling"),
    });

    if (!isTauri()) {
      runtime.runGeneration += 1;
      this.setSessionState(ownerId, {
        ...session,
        status: "cancelled",
        output: tKey("app.query.cancelled"),
        logParts: null,
      });
      return;
    }

    try {
      const connectionId = runtime.activeRunConnectionId;
      if (!connectionId) {
        console.warn("[silk.query.cancel] no active run connection");
        return;
      }
      await invoke("query_cancel", { connectionId });
    } catch (error) {
      // Cancel RPC failed — still mark cancelled when the execute promise settles.
      console.warn("[silk.query.cancel] bridge cancel failed", error);
    }
  }

  onDidChange(listener: QueryExecutionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private resolveOwnerId(options?: QueryExecuteOptions): string {
    const explicit = options?.ownerId?.trim();
    if (explicit) return explicit;
    const active = EditorService.getActiveTabId();
    if (active) return active;
    return ORPHAN_OWNER_ID;
  }

  private ensureRuntime(ownerId: string): SessionRuntime {
    let runtime = this.runtimes.get(ownerId);
    if (!runtime) {
      runtime = {
        runGeneration: 0,
        cancelRequested: false,
        runTabOrdinal: 0,
        activeRunConnectionId: null,
      };
      this.runtimes.set(ownerId, runtime);
    }
    return runtime;
  }

  private findOwnerForResultTab(tabId: string): string | null {
    for (const [ownerId, session] of this.sessions) {
      if (session.tabs.some((tab) => tab.id === tabId)) {
        return ownerId;
      }
    }
    return null;
  }

  private beginRun(
    viewGroupId: EditorGroupId,
    ownerId: string,
    sql: string,
    output: string,
  ): void {
    const prev = this.sessions.get(ownerId);
    if (prev?.tabs.length) {
      this.disposeResultTabs(prev.tabs.map((tab) => tab.id));
    }
    const runtime = this.ensureRuntime(ownerId);
    runtime.runTabOrdinal = 0;
    this.showOwnerInPanel(viewGroupId, ownerId);
    this.setSessionState(ownerId, {
      status: "running",
      output,
      logParts: null,
      lastSql: sql,
      result: null,
      tabs: [],
      activeTabId: null,
    });
  }

  private commitTab(
    ownerId: string,
    input: {
      sql: string;
      executedSql?: string;
      binds?: Array<string | null>;
      output: string;
      logParts?: QueryLogPart[] | null;
      result: QueryResultPayload | null;
      status: QueryResultTabStatus;
      relationKind?: QueryRelationKind;
      title?: string;
      connectionId?: string;
    },
  ): void {
    const runtime = this.ensureRuntime(ownerId);
    const session = this.sessions.get(ownerId) ?? emptySession();
    runtime.runTabOrdinal += 1;
    this.tabSequence += 1;
    const tab: QueryResultTab = {
      id: `result-${this.tabSequence}-${Date.now()}`,
      title:
        input.title ??
        buildQueryResultTabTitle(
          input.sql,
          input.result,
          runtime.runTabOrdinal,
        ),
      sql: input.sql,
      executedSql: input.executedSql,
      binds: input.binds,
      status: input.status,
      output: input.output,
      logParts: input.logParts ?? undefined,
      result: input.result,
      createdAt: Date.now(),
      relationKind: input.relationKind,
      connectionId: input.connectionId,
    };

    if (input.result?.kind === "resultSet") {
      QueryResultDirtyService.initTab(tab.id, input.result.columns, input.result.rows);
      const connectionId = input.connectionId!;
      QueryResultQueryService.register(tab.id, {
        connectionId, sql: input.executedSql ?? input.sql, columns: input.result.columns, binds: input.binds,
        paged: isResultTruncated(input.result, ConfigurationService.getValue("queryResult.maxRows")),
        pagingMode: ConfigurationService.getValue("queryResult.pagingMode"),
        prepare: async () => {
          assertReadOnlyQueryAllowed(input.sql, ConfigurationService.getValue("database.readOnly"));
          await ensureExecutionConnection(connectionId);
        },
        fetchInitial: async () => {
          const payload = await this.invokeQuery(connectionId, input.executedSql ?? input.sql,
            ConfigurationService.getValue("database.readOnly"), input.binds);
          if (!isQueryResultPayload(payload)) throw new Error("Invalid refreshed query result.");
          return payload;
        },
      }, input.result.rows.length);
    }

    let tabs = [...session.tabs, tab];
    if (tabs.length > MAX_QUERY_RESULT_TABS) {
      const dropped = tabs.slice(0, tabs.length - MAX_QUERY_RESULT_TABS);
      this.disposeResultTabs(dropped.map((item) => item.id));
      tabs = tabs.slice(tabs.length - MAX_QUERY_RESULT_TABS);
    }

    this.setSessionState(ownerId, {
      status: input.status === "success" ? "success" : input.status,
      output: input.output,
      logParts: input.logParts ?? null,
      result: input.result,
      lastSql: input.sql,
      tabs,
      activeTabId: tab.id,
    });
  }

  /** Aggregate script messages into one Script tab (plus any prior result-set tabs). */
  private commitScriptOutcome(
    ownerId: string,
    input: {
      scriptSql: string;
      logLines: string[];
      logParts?: QueryLogPart[] | null;
      successCount: number;
      errorCount: number;
      plannedTotal?: number;
      connectionId?: string;
      status?: QueryResultTabStatus;
    },
  ): void {
    const executed = input.successCount + input.errorCount;
    const planned = input.plannedTotal ?? executed;
    const summary = tKey("app.query.scriptSummary")
      .replace("{success}", String(input.successCount))
      .replace("{error}", String(input.errorCount))
      .replace("{executed}", String(executed))
      .replace("{planned}", String(planned));

    const detailParts = input.logParts ?? null;
    const detailText =
      input.logLines.length > 0 ? input.logLines.join("\n") : "";
    const body =
      detailText.length > 0 ? `${summary}\n\n${detailText}` : summary;

    let logParts: QueryLogPart[] | null = null;
    if (detailParts && detailParts.length > 0) {
      logParts = [
        {
          kind: "text",
          text: detailText.length > 0 ? `${summary}\n\n` : summary,
        },
        ...detailParts,
      ];
    }

    const status: QueryResultTabStatus =
      input.status ?? (input.errorCount > 0 ? "error" : "success");

    this.commitTab(ownerId, {
      sql: input.scriptSql,
      output: body,
      logParts,
      result: null,
      status,
      title: tKey("app.query.scriptTabTitle"),
      connectionId: input.connectionId,
    });
  }

  private patchRunStatus(
    viewGroupId: EditorGroupId,
    ownerId: string,
    patch: {
      status: QueryExecutionStatus;
      output: string;
      lastSql?: string;
    },
  ): void {
    this.showOwnerInPanel(viewGroupId, ownerId);
    const session = this.sessions.get(ownerId) ?? emptySession();
    this.setSessionState(ownerId, {
      ...session,
      status: patch.status,
      output: patch.output,
      logParts: patch.status === "running" ? null : session.logParts,
      lastSql: patch.lastSql ?? session.lastSql,
    });
  }

  private async prepareStatementBinds(sql: string, ownerId: string, viewGroupId: EditorGroupId): Promise<BoundSql | "cancelled" | "failed"> {
    this.patchRunStatus(viewGroupId, ownerId, {
      status: "idle", output: tKey("app.query.parametersPreparing"), lastSql: sql,
    });
    try {
      return await this.resolveStatementBinds(sql);
    } catch (error) {
      this.patchRunStatus(viewGroupId, ownerId, {
        status: "error", output: this.formatQueryFailureMessage(error), lastSql: sql,
      });
      return "failed";
    }
  }

  private async resolveStatementBinds(
    sql: string,
  ): Promise<BoundSql | "cancelled"> {
    // Stored PL/SQL source (CREATE [OR REPLACE] TRIGGER/PROCEDURE/FUNCTION/PACKAGE/TYPE, or an
    // anonymous DECLARE/BEGIN block) is opaque text sent to the DB as a single unit, not a query
    // — a trigger's `:new`/`:old` correlation-variable references (or any other `:name` inside
    // the body) are PL/SQL syntax, not client-side bind parameters, and must never be prompted
    // for here (matches DBeaver: Alt+X on a trigger body doesn't ask for `:old`/`:new` either).
    if (isPlsqlBlockRequiringSemicolon(sql)) {
      return { sql, binds: [] };
    }
    const options = {
      anonymousEnabled: ConfigurationService.getValue(
        "sql.parameters.anonymousEnabled",
      ),
      namedEnabled: ConfigurationService.getValue(
        "sql.parameters.namedEnabled",
      ),
      namedPrefix: ConfigurationService.getValue(
        "sql.parameters.namedPrefix",
      ),
      mybatisEnabled: ConfigurationService.getValue(
        "sql.parameters.mybatisEnabled",
      ),
    };
    const occurrences = detectSqlParameterOccurrences(sql, options);
    if (options.mybatisEnabled && isMybatisScript(sql)) {
      const fields = collectMybatisFields(sql);
      for (const field of collectSqlParameterFields(occurrences)) {
        if (!/^[#$]\{/.test(field.label) && !fields.some(f => f.kind === field.kind && f.key === field.key)) fields.push(field);
      }
      const input = await SqlParameterDialogService.open(fields, { sql, mybatis: true });
      if (!input.confirmed) return "cancelled";
      return invoke<BoundSql>("query_prepare_mybatis", mergeMybatisParameters(sql, occurrences, input.values));
    }
    if (occurrences.length === 0) {
      return { sql, binds: [] };
    }

    const fields = collectSqlParameterFields(occurrences);
    const result = await SqlParameterDialogService.open(fields, { sql });

    if (!result.confirmed) {
      return "cancelled";
    }

    return bindSqlParameters(sql, occurrences, result.values);
  }

  private async invokeQuery(
    connectionId: string,
    sql: string,
    readOnly: boolean,
    binds?: Array<string | null>,
    queryTimeoutSecOverride?: number,
  ): Promise<unknown> {
    const maxRows = ConfigurationService.getValue("queryResult.maxRows");
    const queryTimeoutSec =
      queryTimeoutSecOverride !== undefined
        ? queryTimeoutSecOverride
        : ConfigurationService.getValue("database.queryTimeoutSec");
    const autoCommit = ConfigurationService.getValue("database.autoCommit");
    const result = await invokeJdbcCommand<unknown>(
      "query_execute",
      {
        connectionId,
        sql,
        maxRows,
        queryTimeoutSec,
        autoCommit,
        readOnly,
        binds: binds && binds.length > 0 ? binds : null,
      },
      connectionId,
    );
    // "-1 row(s) affected" means nothing for a block or a PRINT.
    if (
      isQueryResultPayload(result) &&
      result.kind === "update" &&
      (isPlsqlBlockSql(sql) || (result.updateCount ?? 0) < 0)
    ) {
      result.message = tKey("app.query.plsqlExecuted");
    }
    if (autoCommit) return result;
    const driverId = ConnectionService.getProfile(connectionId)?.driverId;
    const isBlock =
      (driverId === "oracle" && isPlsqlBlockSql(sql)) ||
      (driverId === "postgresql" && isDoBlockSql(sql));
    if (!isBlock && !isWriteSql(sql)) return result;
    // Oracle/MySQL implicitly commit DDL as it runs — nothing is actually left pending.
    // Postgres/SQL Server run DDL inside the normal transaction.
    if (!isBlock && isDdlSql(sql) && driverId && driverAutoCommitsDdl(driverId)) return result;
    // Ask the database where it can tell: a block may write without any write keyword, and a
    // statement such as `DROP TABLE IF EXISTS` may change nothing.
    if (!driverId || (await hasUncommittedChanges(connectionId, driverId))) {
      ConnectionTransactionService.markDirty(connectionId);
    }
    return result;
  }

  private formatQueryFailureMessage(
    error: unknown,
    timeoutSec?: number,
  ): string {
    const kind = classifyQueryError(error);
    if (kind === "timeout") {
      const configured =
        timeoutSec ??
        ConfigurationService.getValue("database.queryTimeoutSec");
      const detail = formatErrorMessage(error, "");
      const headline =
        configured > 0
          ? tKey("app.query.timedOut")
              .replace("{seconds}", String(configured))
          : tKey("app.query.timedOutUnlimited");
      return detail ? `${headline}\n${detail}` : headline;
    }

    return reportError(
      error,
      "query.execute",
      tKey("app.query.executeFailed"),
    );
  }

  private handleRunError(
    ownerId: string,
    error: unknown,
    statement: string,
    generation: number,
    startedAt: number,
    options?: QueryExecuteOptions,
  ): void {
    if (!this.isCurrentRun(ownerId, generation)) {
      return;
    }

    const runtime = this.ensureRuntime(ownerId);
    if (
      runtime.cancelRequested ||
      classifyQueryError(error) === "cancel"
    ) {
      this.finishCancelled(ownerId, statement, startedAt, options);
      return;
    }

    const message = this.formatQueryFailureMessage(error);
    const linked = buildLinkedErrorLog(
      message,
      options?.sourceRange ?? null,
    );
    const session = this.sessions.get(ownerId) ?? emptySession();
    this.setSessionState(ownerId, {
      ...session,
      status: "error",
      output: linked.output,
      logParts: linked.logParts,
      lastSql: statement,
    });
    this.recordHistory(
      ownerId,
      options?.historySql ?? statement,
      "error",
      startedAt,
      message,
      options,
    );
    applySqlErrorMarkers(message, options?.sourceRange ?? null);
  }

  private finishCancelled(
    ownerId: string,
    statement: string,
    startedAt: number,
    options?: QueryExecuteOptions,
  ): void {
    const session = this.sessions.get(ownerId) ?? emptySession();
    this.setSessionState(ownerId, {
      ...session,
      status: "cancelled",
      output: tKey("app.query.cancelled"),
      logParts: null,
      lastSql: statement,
    });
    this.recordHistory(
      ownerId,
      options?.historySql ?? statement,
      "cancelled",
      startedAt,
      tKey("app.query.cancelled"),
      options,
    );
  }

  private recordHistory(
    ownerId: string,
    sql: string,
    status: QueryHistoryStatus,
    startedAt: number,
    summary: string,
    options?: QueryExecuteOptions,
  ): void {
    if (options?.skipHistory) return;

    const runtime = this.runtimes.get(ownerId);
    const connectionId =
      options?.connectionId?.trim() ||
      runtime?.activeRunConnectionId ||
      EditorConnectionBindingService.getActiveBinding().profileId?.trim() ||
      null;
    const profile = connectionId
      ? ConnectionService.getProfile(connectionId)
      : (ConnectionService.getConnectedProfile() ??
        ConnectionService.getActiveProfile());
    QueryHistoryService.record({
      sql,
      status,
      durationMs: performance.now() - startedAt,
      connectionProfileId: profile?.id ?? connectionId,
      connectionName: profile?.name ?? null,
      driverId: profile?.driverId ?? null,
      summary,
    });
  }

  private isCurrentRun(ownerId: string, generation: number): boolean {
    return this.runtimes.get(ownerId)?.runGeneration === generation;
  }

  private showOwnerInPanel(groupId: EditorGroupId, ownerId: string): void {
    const tab = EditorGroupsService.getGroupIds().flatMap((id) =>
      EditorGroupsService.getGroup(id).getTabs(),
    ).find((item) => item.id === ownerId);
    if (!isObjectEditorTab(tab?.uri)) this.viewOwnerIds.set(groupId, ownerId);
  }

  private disposeResultTabs(tabIds: string[]): void {
    QueryResultQueryService.removeTabs(tabIds);
    QueryResultDirtyService.removeTabs(tabIds);
    removeResultViewStates(tabIds);
  }

  private setSessionState(ownerId: string, next: QueryExecutionState): void {
    if (!isSyntheticOwnerId(ownerId) && !EditorGroupsService.getGroupIds().some((id) =>
      EditorGroupsService.getGroup(id).getTabs().some((tab) => tab.id === ownerId),
    )) return;
    this.sessions.set(ownerId, next);
    this.fireDidChange();
  }

  private discardSession(ownerId: string): void {
    const session = this.sessions.get(ownerId);
    if (session?.tabs.length) {
      this.disposeResultTabs(session.tabs.map((tab) => tab.id));
    }

    const runtime = this.runtimes.get(ownerId);
    if (runtime && session?.status === "running") {
      runtime.cancelRequested = true;
      runtime.runGeneration += 1;
      const connectionId = runtime.activeRunConnectionId;
      if (connectionId && isTauri()) {
        void invoke("query_cancel", { connectionId }).catch((error) => {
          console.warn(
            "[silk.query] cancel on editor close failed",
            error,
          );
        });
      }
    }

    this.sessions.delete(ownerId);
    this.runtimes.delete(ownerId);
  }

  private syncWithEditorTabs(): void {
    const groupIds = EditorGroupsService.getGroupIds();
    const liveIds = new Set<string>();
    for (const groupId of groupIds) {
      for (const tab of EditorGroupsService.getGroup(groupId).getTabs()) {
        liveIds.add(tab.id);
      }
    }
    let changed = false;

    pruneObjectEditorSections(liveIds);
    TableDataImportService.retainOwners(liveIds);

    for (const ownerId of [...this.sessions.keys()]) {
      if (isSyntheticOwnerId(ownerId)) continue;
      if (!liveIds.has(ownerId)) {
        this.discardSession(ownerId);
        changed = true;
      }
    }

    for (const groupId of groupIds) {
      const activeId = EditorGroupsService.getGroup(groupId).getActiveTabId();
      const lastActiveId = this.lastActiveIdsByGroup.get(groupId) ?? null;
      if (activeId === lastActiveId) continue;
      this.lastActiveIdsByGroup.set(groupId, activeId);
      if (activeId) {
        if (this.viewOwnerIds.get(groupId) !== activeId) {
          this.viewOwnerIds.set(groupId, activeId);
          changed = true;
        }
      } else {
        const current = this.viewOwnerIds.get(groupId);
        if (current && !isSyntheticOwnerId(current)) {
          this.viewOwnerIds.delete(groupId);
          changed = true;
        }
      }
    }

    if (changed) {
      this.fireDidChange();
    }
  }

  private fireDidChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const QueryExecutionService = new QueryExecutionServiceImpl();
