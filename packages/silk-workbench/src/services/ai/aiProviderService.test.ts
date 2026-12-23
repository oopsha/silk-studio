import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { completeTurn, chat } = vi.hoisted(() => ({ completeTurn: vi.fn(), chat: vi.fn() }));
vi.mock("./providers/geminiClient", () => ({ geminiClient: { completeTurn, chat } }));
vi.mock("./aiSecretService", () => ({
  AiSecretService: { hasApiKey: () => true, getApiKey: async () => "test-key" },
}));

import { ConfigurationService } from "../../platform/configuration/configurationService";
import { completeConfiguredTurn, streamConfiguredChat } from "./aiProviderService";
import { AiProviderError } from "./aiProviderTypes";

const failure = (code: "unavailable" | "quota") =>
  new AiProviderError(code, { code, provider: "gemini" });
const messages = [{ role: "user" as const, content: "q" }];

beforeEach(() => {
  vi.useFakeTimers();
  completeTurn.mockReset();
  chat.mockReset();
  const read = ConfigurationService.getValue.bind(ConfigurationService);
  vi.spyOn(ConfigurationService, "getValue").mockImplementation(((key: "ai.enabled") =>
    key === "ai.enabled" ? true : read(key)) as typeof ConfigurationService.getValue);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("asks an overloaded provider again", async () => {
  completeTurn.mockRejectedValueOnce(failure("unavailable")).mockResolvedValueOnce({ text: "a" });
  const turn = completeConfiguredTurn(messages);
  await vi.runAllTimersAsync();
  expect(await turn).toEqual({ text: "a" });
});

it("gives up after two retries, and at once on a limit", async () => {
  completeTurn.mockRejectedValue(failure("unavailable"));
  const turn = expect(completeConfiguredTurn(messages)).rejects.toMatchObject({ code: "unavailable" });
  await vi.runAllTimersAsync();
  await turn;
  expect(completeTurn).toHaveBeenCalledTimes(3);

  completeTurn.mockReset().mockRejectedValue(failure("quota"));
  await expect(completeConfiguredTurn(messages)).rejects.toMatchObject({ code: "quota" });
  expect(completeTurn).toHaveBeenCalledTimes(1);
});

it("stops waiting when cancelled", async () => {
  completeTurn.mockRejectedValue(failure("unavailable"));
  const controller = new AbortController();
  const turn = expect(
    completeConfiguredTurn(messages, { signal: controller.signal }),
  ).rejects.toMatchObject({ code: "cancelled" });
  await vi.advanceTimersByTimeAsync(500);
  controller.abort();
  await turn;
  expect(completeTurn).toHaveBeenCalledTimes(1);
});

it("repeats a stream only while nothing has arrived", async () => {
  const read = async () => {
    let text = "";
    for await (const chunk of streamConfiguredChat(messages)) text += chunk.text ?? "";
    return text;
  };
  chat
    .mockImplementationOnce(async function* () {
      throw failure("unavailable");
    })
    .mockImplementationOnce(async function* () {
      yield { text: "ok" };
    });
  const first = read();
  await vi.runAllTimersAsync();
  expect(await first).toBe("ok");

  chat.mockReset().mockImplementation(async function* () {
    yield { text: "half" };
    throw failure("unavailable");
  });
  await expect(read()).rejects.toMatchObject({ code: "unavailable" });
  expect(chat).toHaveBeenCalledTimes(1);
});
