import { beforeEach, expect, it, vi } from "vitest";

const { completeConfiguredTurn } = vi.hoisted(() => ({ completeConfiguredTurn: vi.fn() }));
vi.mock("./aiContextService", () => ({ buildAiSystemPrompt: async () => "system" }));
vi.mock("./aiProviderService", () => ({
  getAiReadyState: () => ({ ready: true }),
  completeConfiguredTurn,
  streamConfiguredChat: vi.fn(),
}));

import { AiAuditLogService } from "./aiAuditLogService";
import { normalizeTrace } from "./aiAuditLogStorage";
import { AiChatService } from "./aiChatService";
import { selectUsageGuide } from "./aiGuideSelection";
import { configureAiToolHost } from "./aiToolHost";
import { SILK_USAGE_GUIDE_TOOL, matchTopicIds } from "./silkUsageGuide";

const user = (content: string) => ({ role: "user" as const, content });
const systemOf = (call: number): string => completeConfiguredTurn.mock.calls[call][0][0].content;

beforeEach(() => {
  AiChatService.clearSession();
  completeConfiguredTurn.mockReset();
  configureAiToolHost({ getTools: () => [SILK_USAGE_GUIDE_TOOL], executeTool: async () => "" });
});

it("reads known topic ids out of a reply", () => {
  expect(matchTopicIds("sql-parameters, settings")).toEqual(["sql-parameters", "settings"]);
  expect(matchTopicIds("`data-import`.\nmade-up")).toEqual(["data-import"]);
  expect(matchTopicIds("sql-run, sql-run, settings, overview, explorer")).toHaveLength(3);
  expect(matchTopicIds("none")).toEqual([]);
});

it("answers an app question with the chosen pages and counts both requests", async () => {
  completeConfiguredTurn
    .mockResolvedValueOnce({ text: "sql-parameters", usage: { inputTokens: 700, outputTokens: 3 } })
    .mockResolvedValueOnce({ text: "answer" });
  await AiChatService.sendMessage("why are parameters not recognized?");
  expect(completeConfiguredTurn.mock.calls[0][1].tools).toBeUndefined();
  expect(systemOf(1)).toContain("system\n\n### App manual for this question");
  expect(systemOf(1)).toContain("MyBatis");
  const [tool] = completeConfiguredTurn.mock.calls[1][1].tools;
  expect(tool.name).toBe("get_silk_usage_guide");
  expect(tool.parameters.properties.topics.items.enum).not.toContain("sql-parameters");
  expect(tool.parameters.properties.topics.items.enum).toContain("settings");
  expect(AiChatService.getState().messages[1].content).toBe("answer");
});

it("sends no pages for a question about data, or when choosing fails", async () => {
  completeConfiguredTurn.mockResolvedValueOnce({ text: "none" }).mockResolvedValueOnce({ text: "a" });
  await AiChatService.sendMessage("find the customer table");
  expect(systemOf(1)).toBe("system");
  expect(completeConfiguredTurn.mock.calls[1][1].tools).toEqual([SILK_USAGE_GUIDE_TOOL]);
  completeConfiguredTurn.mockRejectedValueOnce(new Error("503")).mockResolvedValueOnce({ text: "b" });
  await AiChatService.sendMessage("how do I export?");
  expect(systemOf(3)).toBe("system");
  expect(AiChatService.getState().messages[3].content).toBe("b");
});

it("logs what an answer needed, without tool arguments", async () => {
  const call = (name: string, args: object) => ({ id: name, name, arguments: JSON.stringify(args) });
  completeConfiguredTurn
    .mockResolvedValueOnce({ text: "settings" })
    .mockImplementationOnce(async (_messages, { onRetry }: { onRetry: () => void }) => {
      onRetry();
      return {
        text: "",
        toolCalls: [
          call("get_silk_usage_guide", { topics: ["sql-run"] }),
          call("get_table_columns", { table: "SECRET_TABLE" }),
        ],
      };
    })
    .mockResolvedValueOnce({ text: "a" });
  await AiChatService.sendMessage("q");
  const [entry] = AiAuditLogService.getEntries();
  expect(entry).toMatchObject({
    requests: 3,
    retries: 1,
    guideTopics: ["settings"],
    tools: ["get_silk_usage_guide(sql-run)", "get_table_columns"],
  });
  // Survives being saved and read again.
  expect(entry).toMatchObject(normalizeTrace(JSON.parse(JSON.stringify(entry))));
  expect(normalizeTrace(entry).tools).toHaveLength(2);
  expect(AiAuditLogService.exportJson()).not.toContain("SECRET_TABLE");
});

it("skips the choice for execution reports and apps without the guide", async () => {
  completeConfiguredTurn.mockResolvedValue({ text: "a" });
  await AiChatService.interpretExecutionOutcome("3 rows");
  expect(completeConfiguredTurn).toHaveBeenCalledTimes(1);
  configureAiToolHost({
    getTools: () => [{ ...SILK_USAGE_GUIDE_TOOL, name: "other" }],
    executeTool: async () => "",
  });
  await AiChatService.sendMessage("hello");
  expect(completeConfiguredTurn).toHaveBeenCalledTimes(2);
});

it("does not go on to the answer after a cancel", async () => {
  completeConfiguredTurn.mockImplementationOnce(async () => {
    AiChatService.cancel();
    throw new Error("aborted");
  });
  await AiChatService.sendMessage("how?");
  expect(completeConfiguredTurn).toHaveBeenCalledTimes(1);
  expect(AiChatService.getState().messages[1].status).toBe("error");
});

it("gives up after a while and shows the earlier chat to the chooser", async () => {
  vi.useFakeTimers();
  completeConfiguredTurn.mockImplementationOnce(
    (_messages, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("x")))),
  );
  const result = selectUsageGuide(
    [user("parameters?"), { role: "assistant", content: "See settings." }, user("open it")],
    new AbortController().signal,
  );
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await result).toEqual({ guide: null, topicIds: [], failed: true });
  vi.useRealTimers();
  const question: string = completeConfiguredTurn.mock.calls[0][0][1].content;
  expect(question).toContain("user: parameters?\nassistant: See settings.");
  expect(question).toMatch(/Last message:\nopen it$/);
});
