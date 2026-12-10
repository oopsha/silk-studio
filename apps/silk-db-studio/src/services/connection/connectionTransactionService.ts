import { ConfigurationService } from "@silk-studio/workbench/platform/configuration/configurationService.ts";
import { tKey } from "@silk-studio/workbench/platform/i18n/activeLocale.ts";
import { AppNotificationService } from "@silk-studio/workbench/services/notifications/appNotificationService.ts";
import { formatErrorMessage } from "../formatErrorMessage";
import { ConfirmDialogService } from "../ui/confirmDialogService";
import { bridgeCommit, bridgeRollback } from "./connectionBridge";
import { ConnectionService } from "./connectionService";
import type { ConnectionDriverId } from "./connectionTypes";
import { invokeJdbcCommand } from "./jdbcInvoke";
import { QueryResultQueryService } from "../query/queryResultQueryService";
import { containsCommit, endsWithCommit } from "../query/sqlGuard";
import {
  discardPendingDdlSaves,
  resolvePendingDdlSaves,
} from "./pendingDdlSaveService";

type TransactionListener = () => void;

/**
 * Tracks, per JDBC session (connectionId), whether a write has run since the
 * last commit/rollback while `database.autoCommit` is off. JDBC has no
 * "has pending changes" query, so this is tracked client-side: marked dirty
 * after a successful write statement (see QueryExecutionService.invokeQuery),
 * cleared on commit/rollback and whenever the connection disconnects.
 */
class ConnectionTransactionServiceImpl {
  private readonly dirty = new Set<string>();
  private readonly listeners = new Set<TransactionListener>();

  constructor() {
    ConnectionService.onDidChange(() => {
      const connected = new Set(ConnectionService.getState().connectedProfileIds);
      let changed = false;
      for (const id of this.dirty) {
        if (!connected.has(id)) {
          this.dirty.delete(id);
          changed = true;
          // No DB session left to have committed/rolled back against — drop silently, no
          // user-visible error (see pendingDdlSaveService.ts).
          discardPendingDdlSaves(id);
        }
      }
      if (changed) {
        this.fire();
      }
    });
  }

  isDirty(connectionId: string | null | undefined): boolean {
    return Boolean(connectionId && this.dirty.has(connectionId));
  }

  /** Every connection with uncommitted changes, in the order they became pending. */
  getPendingIds(): string[] {
    return [...this.dirty];
  }

  markDirty(connectionId: string): void {
    if (this.dirty.has(connectionId)) return;
    this.dirty.add(connectionId);
    this.fire();
  }

  clear(connectionId: string): void {
    if (!this.dirty.has(connectionId)) return;
    this.dirty.delete(connectionId);
    this.fire();
  }

  onDidChange(listener: TransactionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private fire(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const ConnectionTransactionService = new ConnectionTransactionServiceImpl();

function connectionDisplayName(connectionId: string): string {
  return ConnectionService.getProfile(connectionId)?.name ?? connectionId;
}

/**
 * SQL Server's open transaction depth, or null when it does not apply or cannot be read. With
 * auto-commit off the driver uses implicit transactions, so a script's own
 * `BEGIN TRAN ... COMMIT` only closes the inner level and nothing is committed yet.
 */
async function openTransactionCount(connectionId: string): Promise<number | null> {
  if (ConnectionService.getProfile(connectionId)?.driverId !== "sqlserver") return null;
  try {
    const payload = await invokeJdbcCommand<{ rows?: unknown[][] }>(
      "query_execute",
      {
        connectionId,
        sql: "SELECT @@TRANCOUNT",
        maxRows: 1,
        queryTimeoutSec: ConfigurationService.getValue("database.queryTimeoutSec"),
        autoCommit: false,
        readOnly: ConfigurationService.getValue("database.readOnly"),
        binds: null,
      },
      connectionId,
    );
    const count = Number(payload?.rows?.[0]?.[0]);
    return Number.isInteger(count) ? count : null;
  } catch (error) {
    console.warn("[silk.transaction] could not read @@TRANCOUNT", connectionId, error);
    return null;
  }
}

/** One row, one value: non-empty and not "0" means the session has uncommitted changes. */
const UNCOMMITTED_CHANGES_SQL: Partial<Record<ConnectionDriverId, string>> = {
  oracle: "SELECT DBMS_TRANSACTION.LOCAL_TRANSACTION_ID FROM DUAL",
  // Null until the transaction writes something (PostgreSQL 10+).
  postgresql: "SELECT txid_current_if_assigned()",
  // @@TRANCOUNT is above 0 even for a transaction that changed nothing, so count log records.
  // Needs VIEW SERVER STATE; without it the changes are assumed pending.
  sqlserver:
    "SELECT COUNT(*) FROM sys.dm_tran_session_transactions s " +
    "JOIN sys.dm_tran_database_transactions d ON d.transaction_id = s.transaction_id " +
    "WHERE s.session_id = @@SPID AND d.database_transaction_log_record_count > 0",
};

/**
 * Whether the session holds changes waiting for a commit. Answers true when the database cannot
 * tell or the check fails, so uncommitted changes are never hidden.
 */
export async function hasUncommittedChanges(
  connectionId: string,
  driverId: ConnectionDriverId,
): Promise<boolean> {
  const sql = UNCOMMITTED_CHANGES_SQL[driverId];
  if (!sql) return true;
  try {
    const payload = await invokeJdbcCommand<{ rows?: unknown[][] }>(
      "query_execute",
      {
        connectionId,
        sql,
        maxRows: 1,
        queryTimeoutSec: ConfigurationService.getValue("database.queryTimeoutSec"),
        autoCommit: false,
        readOnly: ConfigurationService.getValue("database.readOnly"),
        binds: null,
      },
      connectionId,
    );
    const row = payload?.rows?.[0];
    if (!row) return true;
    return Boolean(row[0]) && row[0] !== "0";
  } catch (error) {
    console.warn("[silk.transaction] could not check for uncommitted changes", connectionId, error);
    return true;
  }
}

/** The database holds nothing pending any more: drop the indicator without sending a commit. */
function markCommitted(connectionId: string): void {
  ConnectionTransactionService.clear(connectionId);
  resolvePendingDdlSaves(connectionId, "commit");
}

/**
 * Reconciles the pending indicator after a run whose SQL committed by itself. On SQL Server such
 * a COMMIT may leave the transaction open, so the user is asked whether to commit now; on other
 * databases a final COMMIT really commits.
 */
export async function handleScriptCommit(
  connectionId: string,
  succeededSql: string[],
  hadError: boolean,
): Promise<void> {
  if (ConfigurationService.getValue("database.autoCommit")) return;
  if (!ConnectionTransactionService.isDirty(connectionId) || succeededSql.length === 0) return;

  if (ConnectionService.getProfile(connectionId)?.driverId !== "sqlserver") {
    if (endsWithCommit(succeededSql[succeededSql.length - 1])) markCommitted(connectionId);
    return;
  }

  if (hadError || !succeededSql.some(containsCommit)) return;
  const count = await openTransactionCount(connectionId);
  if (count === null) return;
  if (count === 0) {
    markCommitted(connectionId);
    return;
  }
  const confirmed = await ConfirmDialogService.confirm({
    title: tKey("app.transaction.scriptCommitTitle"),
    message: tKey("app.transaction.scriptCommitMessage").replace("{name}", connectionDisplayName(connectionId)),
    confirmLabel: tKey("app.transaction.commit"),
    cancelLabel: tKey("app.transaction.keepPending"),
  });
  if (confirmed) await commitConnection(connectionId);
}

/**
 * Asks before an action that ends a session (disconnect, reconnect, delete, app close) when it
 * has uncommitted changes. True to go ahead, including when nothing is pending.
 */
export async function confirmDiscardPending(connectionIds: string[]): Promise<boolean> {
  const pending = connectionIds.filter((id) => ConnectionTransactionService.isDirty(id));
  if (pending.length === 0) return true;
  return ConfirmDialogService.confirm({
    title: tKey("app.transaction.discardTitle"),
    message: tKey("app.transaction.discardMessage").replace("{names}", pending.map(connectionDisplayName).join(", ")),
    confirmLabel: tKey("app.transaction.discardProceed"),
    danger: true,
  });
}

/** Commits the pending transaction for `connectionId` (status bar action). */
export async function commitConnection(connectionId: string): Promise<void> {
  try {
    const result = await bridgeCommit(connectionId);
    // One commit closes one level; keep the indicator while SQL Server still has one open.
    const remaining = await openTransactionCount(connectionId);
    if (remaining !== null && remaining > 0) {
      AppNotificationService.show(
        tKey("app.transaction.stillOpen").replace("{n}", String(remaining)),
        "error",
      );
      return;
    }
    ConnectionTransactionService.clear(connectionId);
    // "Nothing to commit" is treated as commit-success for pending saves too: if the driver
    // reports nothing pending, whatever we were tracking here is no longer blocked on anything.
    resolvePendingDdlSaves(connectionId, "commit");
    AppNotificationService.show(
      result.committed ? tKey("app.transaction.committed") : tKey("app.transaction.nothingToCommit"),
      "success",
    );
  } catch (error) {
    AppNotificationService.show(
      tKey("app.transaction.commitFailed").replace(
        "{message}",
        formatErrorMessage(error, String(error)),
      ),
      "error",
    );
  }
}

/** Rolls back the pending transaction for `connectionId`, after user confirmation. */
export async function rollbackConnection(connectionId: string): Promise<void> {
  const name = connectionDisplayName(connectionId);
  const confirmed = await ConfirmDialogService.confirm({
    title: tKey("app.transaction.rollback"),
    message: tKey("app.transaction.rollbackConfirm").replace("{name}", name) +
      (QueryResultQueryService.hasPendingEdits(connectionId) ? "\n" + tKey("app.transaction.rollbackUnsavedEdits") : ""),
    confirmLabel: tKey("app.transaction.rollback"),
    danger: true,
  });
  if (!confirmed) {
    return;
  }
  const { QueryExecutionService } = await import("../query/queryExecutionService");
  const resumeQueries = QueryResultQueryService.pauseConnection(connectionId);
  QueryExecutionService.invalidateRunningQueriesForConnection(connectionId);
  let rolledBack = false;
  try {
    const result = await bridgeRollback(connectionId);
    rolledBack = true;
    ConnectionTransactionService.clear(connectionId);
    resumeQueries();
    // "Nothing to roll back" is treated conservatively as a rollback outcome for pending saves
    // too — we can't prove the save survived, so discard rather than mark it durable.
    resolvePendingDdlSaves(connectionId, "rollback");
    await QueryExecutionService.refreshResultTabsForConnection(connectionId);
    AppNotificationService.show(
      result.rolledBack ? tKey("app.transaction.rolledBack") : tKey("app.transaction.nothingToRollback"),
      "success",
    );
  } catch (error) {
    AppNotificationService.show(
      tKey(rolledBack ? "app.transaction.rollbackRefreshFailed" : "app.transaction.rollbackFailed").replace(
        "{message}",
        formatErrorMessage(error, String(error)),
      ),
      "error",
    );
  } finally {
    resumeQueries();
  }
}
