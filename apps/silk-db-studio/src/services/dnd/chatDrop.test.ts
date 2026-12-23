import { expect, it, vi } from "vitest";

vi.mock("../connection/connectionService", () => ({
  ConnectionService: {
    getProfile: (id: string) =>
      id === "p1" ? { id, name: "Sales", driverId: "oracle" } : undefined,
  },
}));

vi.mock("@silk-studio/workbench/services/ai/aiChatService.ts", () => ({ AiChatService: {} }));

import { formatChatReference } from "./chatDrop";

it("names the connection, and the path for anything inside it", () => {
  expect(formatChatReference("connection", "p1")).toMatch(/: Sales · Oracle\]$/);
  expect(formatChatReference("table", "p1", "HR.EMP")).toMatch(/^\[.+: Sales \/ HR\.EMP\]$/);
});

it("returns nothing for a deleted connection", () => {
  expect(formatChatReference("connection", "gone")).toBeUndefined();
});
