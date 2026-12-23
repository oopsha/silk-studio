import { beforeEach, expect, it, vi } from "vitest";

const { bridge, profiles, host, tree, openSettings } = vi.hoisted(() => ({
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
  openSettings: vi.fn(),
  tree: {} as Record<string, unknown>,
  host: {} as { executeTool: (name: string, args: string) => Promise<string> },
}));
vi.mock("@silk-studio/workbench/services/ai/aiToolHost.ts", () => ({
  configureAiToolHost: (value: typeof host) => Object.assign(host, value),
}));
vi.mock("@silk-studio/workbench/services/settings/settingsService.ts", () => ({
  SettingsService: { openSettings },
}));
vi.mock("../connection/connectionBridge", () => bridge);
vi.mock("../connection/connectionDependenciesBridge", () => ({}));
vi.mock("../connection/connectionDdlBridge", () => ({}));
vi.mock("../connection/objectEditorService", () => ({}));
vi.mock("../connection/editorConnectionBindingService", () => ({
  EditorConnectionBindingService: { getActiveBinding: () => ({ profileId: "p1" }) },
}));
vi.mock("../connection/connectionTreeService", () => ({
  ConnectionTreeService: {
    getCache: (id: string) => tree[id] ?? { catalogs: [], schemas: [] },
  },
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
  for (const id of Object.keys(tree)) delete tree[id];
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

const table = (name: string, commentSnippet?: string) => ({
  schemaName: "S",
  name,
  kind: "table",
  commentSnippet,
});
const names = (objects: { name: string }[]) => objects.map((object) => object.name);

it("puts name and comment matches before column-comment matches, and limits those", async () => {
  bridge.bridgeFindObjectsByName.mockImplementation(async (id: string) => {
    if (id === "p2") throw new Error("timeout");
    return {
      objects: [
        ...Array.from({ length: 50 }, (_, index) => table(`A${100 + index}`, "other")),
        table("JAA010MS", "store master"),
        table("CIA010MS", "store reservations by date"),
        table("STORE_X"),
      ],
    };
  });
  const result = await run("search_objects", { terms: ["store"], kinds: ["table"] });
  expect(bridge.bridgeFindObjectsByName).toHaveBeenCalledWith(
    "p1",
    "store",
    expect.objectContaining({ contains: true, kinds: ["table"] }),
  );
  expect(names(result.connections.Sales).slice(0, 4)).toEqual([
    "STORE_X",
    "JAA010MS",
    "CIA010MS",
    "A100",
  ]);
  expect(result.connections.Sales).toHaveLength(13);
  expect(result.connections.Sales[3].matchedOn).toBe("columnComment");
  expect(result.omitted).toBe(40);
  expect(result.incompleteConnections).toEqual(["HR"]);
});

it("ranks objects matching more terms first and lists each object once", async () => {
  bridge.bridgeFindObjectsByName.mockResolvedValue({
    objects: [table("A", "store"), table("B", "store master table")],
  });
  const result = await run("search_objects", {
    terms: ["store", "master", "store"],
    connectionName: "HR",
  });
  expect(bridge.bridgeFindObjectsByName.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ["p2", "store"],
    ["p2", "master"],
  ]);
  expect(names(result.connections.HR)).toEqual(["B", "A"]);
});

it("adds objects the Explorer loaded that the capped database search left out", async () => {
  bridge.bridgeFindObjectsByName.mockResolvedValue({ objects: [] });
  tree.p1 = {
    catalogs: [],
    schemas: [
      {
        name: "S",
        groups: [
          {
            id: "tables",
            objects: [
              { name: "JAA010MS", kind: "table", comment: "Store master" },
              { name: "OTHER", kind: "table" },
            ],
          },
          { id: "views", objects: [{ name: "STORE_V", kind: "view" }] },
        ],
      },
    ],
  };
  const result = await run("search_objects", { terms: ["store"], kinds: ["table"] });
  expect(result.connections.Sales).toEqual([
    { schema: "S", name: "JAA010MS", kind: "table", comment: "Store master", matchedOn: "comment" },
  ]);
});

it("rejects bad search input", async () => {
  expect((await run("search_objects", { terms: ["o"] })).error).toContain("2 characters");
  expect((await run("search_objects", {})).error).toContain("2 characters");
  expect((await run("search_objects", { terms: ["order"], kinds: ["tabel"] })).error).toContain(
    "kinds must be",
  );
});

it("opens a settings section, but only one that exists", async () => {
  expect(await run("open_settings", { section: "database" })).toEqual({
    opened: true,
    section: "database",
  });
  expect(openSettings).toHaveBeenCalledWith("database");
  expect((await run("open_settings", { section: "nope" })).error).toContain("section must be");
  expect(openSettings).toHaveBeenCalledTimes(1);
});
