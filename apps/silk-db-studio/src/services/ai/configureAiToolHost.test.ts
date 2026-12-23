import { beforeEach, expect, it, vi } from "vitest";

const { bridge, profiles, host } = vi.hoisted(() => ({
  bridge: {
    bridgeFindObjectsByName: vi.fn(),
    bridgeGetTableComment: vi.fn(),
    bridgeListColumns: vi.fn(),
    bridgeListConstraints: vi.fn(),
    bridgeListForeignKeys: vi.fn(),
    bridgeListIndexes: vi.fn(),
    bridgeListReferences: vi.fn(),
    bridgeListTriggers: vi.fn(),
  },
  profiles: [
    { id: "p1", name: "Sales" },
    { id: "p2", name: "HR" },
  ],
  host: {} as { executeTool: (name: string, args: string) => Promise<string> },
}));
vi.mock("@silk-studio/workbench/services/ai/aiToolHost.ts", () => ({
  configureAiToolHost: (value: typeof host) => Object.assign(host, value),
}));
vi.mock("../connection/connectionBridge", () => bridge);
vi.mock("../connection/connectionDependenciesBridge", () => ({}));
vi.mock("../connection/connectionDdlBridge", () => ({}));
vi.mock("../connection/objectEditorService", () => ({}));
vi.mock("../connection/editorConnectionBindingService", () => ({
  EditorConnectionBindingService: { getActiveBinding: () => ({ profileId: "p1" }) },
}));
vi.mock("../connection/connectionService", () => ({
  ConnectionService: {
    isConnected: () => true,
    getConnectedProfile: () => profiles[0],
    getConnectedProfiles: () => profiles,
  },
}));

import { configureDbStudioAiToolHost } from "./configureAiToolHost";

configureDbStudioAiToolHost();
const run = async (name: string, args: unknown) =>
  JSON.parse(await host.executeTool(name, JSON.stringify(args)));

beforeEach(() => {
  vi.resetAllMocks();
  bridge.bridgeGetTableComment.mockResolvedValue({});
  bridge.bridgeListConstraints.mockResolvedValue({ constraints: [] });
  bridge.bridgeListForeignKeys.mockResolvedValue({ foreignKeys: [] });
  bridge.bridgeListIndexes.mockResolvedValue({ indexes: [] });
  bridge.bridgeListReferences.mockResolvedValue({ references: [] });
  bridge.bridgeListTriggers.mockResolvedValue({ triggers: [] });
});

it("returns the table structure and marks the parts it could not read", async () => {
  bridge.bridgeListIndexes.mockResolvedValue({
    indexes: [{ name: "IX", unique: false, columns: ["A"] }],
  });
  bridge.bridgeListTriggers.mockRejectedValue(new Error("no privilege"));
  const result = await run("get_table_structure", {
    connectionName: "HR",
    schema: "S",
    table: "T",
    catalogName: "db1",
  });
  expect(bridge.bridgeListIndexes).toHaveBeenCalledWith("p2", "S", "T", "db1");
  expect(result.indexes[0].name).toBe("IX");
  expect(result.foreignKeys).toEqual([]);
  expect(result.triggers).toBeUndefined();
  expect(result.unavailable).toEqual({ triggers: "no privilege" });
  expect(result.note).toBeUndefined();
});

it("warns that the name may be wrong when the structure is empty", async () => {
  const result = await run("get_table_structure", { schema: "S", table: "NOPE" });
  expect(result.note).toContain("may be wrong");
});

it("searches every connection by partial name, closest names first", async () => {
  bridge.bridgeFindObjectsByName.mockImplementation(async (id: string) => {
    if (id === "p2") throw new Error("timeout");
    return {
      objects: [
        { schemaName: "S", name: "CUST", kind: "table", commentSnippet: "order owner" },
        { schemaName: "S", name: "ORDER_ITEMS", kind: "table" },
        { schemaName: "S", name: "ORDERS", kind: "table" },
      ],
    };
  });
  const result = await run("search_objects", { text: "order", kinds: ["table"] });
  expect(bridge.bridgeFindObjectsByName).toHaveBeenCalledWith(
    "p1",
    "order",
    expect.objectContaining({ contains: true, kinds: ["table"] }),
  );
  expect(result.matches.map((match: { name: string }) => match.name)).toEqual([
    "ORDERS",
    "ORDER_ITEMS",
    "CUST",
  ]);
  expect(result.incompleteConnections).toEqual(["HR"]);
});

it("limits the search to one connection and rejects bad input", async () => {
  bridge.bridgeFindObjectsByName.mockResolvedValue({ objects: [] });
  await run("search_objects", { text: "order", connectionName: "HR" });
  expect(bridge.bridgeFindObjectsByName.mock.calls.map((call) => call[0])).toEqual(["p2"]);
  expect((await run("search_objects", { text: "o" })).error).toContain("2 characters");
  expect((await run("search_objects", { text: "order", kinds: ["tabel"] })).error).toContain(
    "kinds must be",
  );
});
