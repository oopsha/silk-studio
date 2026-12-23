import { beforeEach, expect, it, vi } from "vitest";

const { answers } = vi.hoisted(() => ({ answers: [] as string[] }));
vi.mock("./aiContextService", () => ({ buildAiSystemPrompt: async () => "system" }));
vi.mock("./aiProviderService", () => ({
  getAiReadyState: () => ({ ready: true }),
  completeConfiguredTurn: vi.fn(),
  streamConfiguredChat: async function* () {
    yield { text: answers.shift() ?? "" };
  },
}));

import { AiChatService, toHistoryContent } from "./aiChatService";

const contents = () => AiChatService.getState().messages.map((message) => message.content);

beforeEach(async () => {
  AiChatService.clearSession();
  answers.splice(0, answers.length, "a1", "a2", "a3");
  await AiChatService.sendMessage("q1");
  await AiChatService.sendMessage("q2");
});

it("records the time of both and the model of the answer", () => {
  const [question, answer] = AiChatService.getState().messages;
  expect(question.at).toBeTypeOf("number");
  expect(question.model).toBeUndefined();
  expect(answer).toMatchObject({ provider: "gemini", model: "gemini-helium" });
  expect(answer.at).toBeTypeOf("number");
});

it("replaces an edited question and everything after it", async () => {
  await AiChatService.sendMessage("q1 edited", {
    replaceFromId: AiChatService.getState().messages[0].id,
  });
  expect(contents()).toEqual(["q1 edited", "a3"]);
});

it("regenerates only the last answer", async () => {
  await AiChatService.regenerateLastAnswer();
  expect(contents()).toEqual(["q1", "a1", "q2", "a3"]);
});

it("does not regenerate a local note that has no question", async () => {
  AiChatService.appendLocalAssistantMessage("note");
  await AiChatService.regenerateLastAnswer();
  expect(contents()).toEqual(["q1", "a1", "q2", "a2", "note"]);
});

it("leaves bare SELECT suggestions out of what the model sees again", () => {
  const history = (content: string) => toHistoryContent({ role: "assistant", content });
  expect(
    history("Found **T1**.\n\nTo see its rows, run this:\n\n```sql\nSELECT * FROM S.T1;\n```"),
  ).toBe("Found **T1**.");
  const filtered = "Try:\n\n```sql\nSELECT * FROM S.T1 WHERE ID = 1;\n```";
  expect(history(filtered)).toBe(filtered);
  const bare = "```sql\nSELECT * FROM S.T1\n```";
  expect(history(`* **T1** (orders)\n${bare}`)).toBe("* **T1** (orders)");
  expect(history(`${filtered}\n${bare}`)).toBe(filtered);
  const onlySelect = "```sql\nSELECT * FROM S.T1\n```";
  expect(history(onlySelect)).toBe(onlySelect);
  expect(toHistoryContent({ role: "user", content: onlySelect })).toBe(onlySelect);
});
