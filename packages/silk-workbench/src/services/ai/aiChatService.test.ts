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

import { AiChatService } from "./aiChatService";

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
