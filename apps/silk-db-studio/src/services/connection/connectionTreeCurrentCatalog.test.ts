import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ listMetadata: vi.fn() }));

vi.mock("./connectionBridge", () => ({ bridgeListMetadata: bridge.listMetadata }));

import { ConnectionTreeService } from "./connectionTreeService";

const group = (name: string) => ({ id: "tables", label: "Tables", objects: [{ name, kind: "table" }] });

describe("refreshing a schema without a database name", () => {
  beforeEach(async () => {
    bridge.listMetadata.mockReset();
    // Databases level first, then one database's schemas and one schema's objects.
    bridge.listMetadata.mockImplementation(async (_profile: string, schema?: string, catalog?: string) => {
      if (!catalog) return { catalogs: [{ name: "SW_MST" }, { name: "OTHER" }], schemas: [], currentCatalog: "SW_MST" };
      if (!schema) return { catalogs: [], schemas: [{ name: "dbo" }], currentCatalog: "SW_MST" };
      return { catalogs: [], schemas: [{ name: "dbo", groups: [group("T1")] }], currentCatalog: "SW_MST" };
    });
    ConnectionTreeService.addConnectedProfile("db");
    await ConnectionTreeService.loadSchemas("db", true);
  });

  it("uses the session's current database instead of failing", async () => {
    await ConnectionTreeService.loadCatalogSchemas("db", "SW_MST");
    await expect(ConnectionTreeService.invalidateAndRefreshSchema("db", "dbo")).resolves.toBeUndefined();
    expect(bridge.listMetadata).toHaveBeenCalledWith("db", "dbo", "SW_MST", expect.anything());
  });

  it("skips a schema the tree has not loaded instead of failing", async () => {
    await expect(ConnectionTreeService.invalidateAndRefreshSchema("db", "dbo")).resolves.toBeUndefined();
  });

  it("still reports a missing database when there is no current one to fall back to", async () => {
    bridge.listMetadata.mockImplementationOnce(async () => ({
      catalogs: [{ name: "SW_MST" }], schemas: [], currentCatalog: null,
    }));
    await ConnectionTreeService.loadSchemas("db", true);
    await expect(ConnectionTreeService.loadSchemaObjects("db", "dbo", true)).rejects.toThrow("Database name is required");
  });
});
