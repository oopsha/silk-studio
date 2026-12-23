import { expect, it, vi } from "vitest";

vi.mock("@silk-studio/editor/services/editor/editorServiceFacade.ts", () => ({
  EditorService: { getActiveTab: () => null, getActiveEditorSnapshot: () => null },
}));

import { configureAiContextHost, type AiConnectionContext } from "./aiContextHost";
import { buildAiSystemPrompt } from "./aiContextService";

function setContext(context: AiConnectionContext): void {
  configureAiContextHost({
    getConnectionContext: () => context,
    getSchemaSummaryText: () => null,
    getRecentQueryHistoryText: () => null,
  });
}

it("gives the assistant the connection error without secrets", async () => {
  setContext({
    connected: false,
    connectError: {
      profileName: "Study",
      dialectLabel: "Oracle",
      message: "ORA-12514: service not registered password=hunter2",
    },
  });
  const prompt = await buildAiSystemPrompt();
  expect(prompt).toContain('Connecting to "Study" (Oracle) failed');
  expect(prompt).toContain("ORA-12514");
  expect(prompt).not.toContain("hunter2");
});

it("tells the assistant when there is no connection error", async () => {
  setContext({ connected: false });
  const prompt = await buildAiSystemPrompt();
  expect(prompt).toContain("no failed connection attempt on record");
  expect(prompt).not.toContain("explain this specific error");
});
