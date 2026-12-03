import { beforeEach, describe, expect, it, vi } from "vitest";
import { containsCommit, endsWithCommit } from "../query/sqlGuard";

const state = vi.hoisted(() => ({
  driverId: "sqlserver",
  tranCounts: [] as number[],
  confirm: vi.fn(),
  commit: vi.fn(),
}));

vi.mock("@silk-studio/workbench/platform/configuration/configurationService.ts", () => ({
  ConfigurationService: { getValue: () => false },
}));
vi.mock("@silk-studio/workbench/platform/i18n/activeLocale.ts", () => ({ tKey: (key: string) => key }));
vi.mock("@silk-studio/workbench/services/notifications/appNotificationService.ts", () => ({
  AppNotificationService: { show: vi.fn() },
}));
vi.mock("../ui/confirmDialogService", () => ({ ConfirmDialogService: { confirm: state.confirm } }));
vi.mock("./connectionBridge", () => ({ bridgeCommit: state.commit, bridgeRollback: vi.fn() }));
vi.mock("./connectionService", () => ({
  ConnectionService: {
    onDidChange: vi.fn(),
    getProfile: () => ({ name: "db", driverId: state.driverId }),
  },
}));
vi.mock("./jdbcInvoke", () => ({
  invokeJdbcCommand: async () => ({ rows: [[String(state.tranCounts.shift() ?? 0)]] }),
}));
vi.mock("../query/queryResultQueryService", () => ({ QueryResultQueryService: {} }));
vi.mock("./pendingDdlSaveService", () => ({
  discardPendingDdlSaves: vi.fn(),
  resolvePendingDdlSaves: vi.fn(),
}));

import { ConnectionTransactionService, handleScriptCommit } from "./connectionTransactionService";

const SCRIPT = "BEGIN TRANSACTION\n;\nINSERT INTO t VALUES (1)\n;\nCOMMIT TRANSACTION\n;";

describe("commit detection", () => {
  it("sees COMMIT statements but not the word in strings, comments or names", () => {
    expect(containsCommit(SCRIPT)).toBe(true);
    expect(endsWithCommit(SCRIPT)).toBe(true);
    expect(endsWithCommit("COMMIT; UPDATE t SET a = 1")).toBe(false);
    expect(containsCommit("SELECT 'commit' -- commit\nFROM commit_log")).toBe(false);
    expect(endsWithCommit("BEGIN UPDATE t SET a = 1; COMMIT; END;")).toBe(false);
  });
});

describe("handleScriptCommit", () => {
  beforeEach(() => {
    state.driverId = "sqlserver";
    state.tranCounts = [];
    state.confirm.mockReset();
    state.commit.mockReset().mockResolvedValue({ committed: true });
    ConnectionTransactionService.markDirty("db");
  });

  it("asks before committing a transaction SQL Server left open", async () => {
    state.tranCounts = [1, 0];
    state.confirm.mockResolvedValue(true);
    await handleScriptCommit("db", [SCRIPT], false);
    expect(state.commit).toHaveBeenCalledTimes(1);
    expect(ConnectionTransactionService.isDirty("db")).toBe(false);
  });

  it("stays pending when the user declines", async () => {
    state.tranCounts = [1];
    state.confirm.mockResolvedValue(false);
    await handleScriptCommit("db", [SCRIPT], false);
    expect(state.commit).not.toHaveBeenCalled();
    expect(ConnectionTransactionService.isDirty("db")).toBe(true);
  });

  it("stays pending when one commit does not close every level", async () => {
    state.tranCounts = [2, 1];
    state.confirm.mockResolvedValue(true);
    await handleScriptCommit("db", [SCRIPT], false);
    expect(ConnectionTransactionService.isDirty("db")).toBe(true);
  });

  it("clears the indicator after a final COMMIT on other databases without asking", async () => {
    state.driverId = "oracle";
    await handleScriptCommit("db", ["UPDATE t SET a = 1", "COMMIT"], false);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(ConnectionTransactionService.isDirty("db")).toBe(false);
  });
});
