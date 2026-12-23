import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiChatTurnRequest, AiWireMessage } from "../aiToolTypes";

const { aiHttpFetch } = vi.hoisted(() => ({ aiHttpFetch: vi.fn() }));
vi.mock("../aiHttpBridge", () => ({ aiHttpFetch }));
vi.mock("../aiHttpDebugDump", () => ({ dumpAiHttpExchange: vi.fn() }));

import { anthropicClient } from "./anthropicClient";
import { geminiClient } from "./geminiClient";
import { openaiClient } from "./openaiResponsesClient";

const tools = [
  {
    name: "get_ddl",
    description: "DDL",
    parameters: { type: "object" as const, properties: {} },
  },
];

function reply(body: unknown): void {
  aiHttpFetch.mockResolvedValueOnce({ status: 200, ok: true, body: JSON.stringify(body) });
}

function sentBody(): Record<string, any> {
  return JSON.parse(aiHttpFetch.mock.lastCall![0].body);
}

/** Runs a tool call and its result through a client and returns the second request's body. */
async function runToolLoop(
  client: typeof openaiClient,
  provider: AiChatTurnRequest["provider"],
  first: unknown,
  second: unknown,
) {
  const messages: AiWireMessage[] = [
    { role: "system", content: "rules" },
    { role: "user", content: "show EMP" },
  ];
  const request = { provider, model: "m", apiKey: "k", tools };
  reply(first);
  const turn = await client.completeTurn({ ...request, messages });
  const firstBody = sentBody();
  messages.push({
    role: "assistant",
    content: turn.text,
    toolCalls: turn.toolCalls,
    providerContent: turn.providerContent,
  });
  messages.push({
    role: "tool",
    toolCallId: turn.toolCalls![0].id,
    name: "get_ddl",
    content: '{"ddl":"x"}',
  });
  reply(second);
  const answer = await client.completeTurn({ ...request, messages });
  return { firstBody, turn, secondBody: sentBody(), answer };
}

afterEach(() => aiHttpFetch.mockReset());

describe("tool loops return the provider's reasoning unchanged", () => {
  it("OpenAI Responses", async () => {
    const output = [
      { type: "reasoning", id: "rs_1", encrypted_content: "abc", summary: [] },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_ddl", arguments: "{}" },
    ];
    const { firstBody, secondBody, answer } = await runToolLoop(
      openaiClient,
      "openai",
      { status: "completed", output },
      {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }],
        usage: { input_tokens: 5, output_tokens: 7 },
      },
    );
    expect(firstBody).toMatchObject({ store: false, instructions: "rules" });
    expect(firstBody.tools[0]).toMatchObject({ type: "function", name: "get_ddl", strict: false });
    expect(secondBody.input).toEqual([
      { role: "user", content: "show EMP" },
      ...output,
      { type: "function_call_output", call_id: "call_1", output: '{"ddl":"x"}' },
    ]);
    expect(answer).toMatchObject({ text: "done", usage: { inputTokens: 5, outputTokens: 7 } });
  });

  it("Anthropic", async () => {
    const content = [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "tool_use", id: "toolu_1", name: "get_ddl", input: {} },
    ];
    const { secondBody, answer } = await runToolLoop(
      anthropicClient,
      "anthropic",
      { content },
      { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "done" }] },
    );
    expect(secondBody.messages[1]).toEqual({ role: "assistant", content });
    expect(secondBody.messages[2].content[0].tool_use_id).toBe("toolu_1");
    expect(answer.text).toBe("done");
  });

  it("Gemini", async () => {
    const parts = [
      { functionCall: { id: "g1", name: "get_ddl", args: {} }, thoughtSignature: "sig" },
    ];
    const { secondBody, answer } = await runToolLoop(
      geminiClient,
      "gemini",
      { candidates: [{ content: { parts } }] },
      {
        candidates: [{ content: { parts: [{ text: "done" }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, thoughtsTokenCount: 4 },
      },
    );
    expect(secondBody.contents[1]).toEqual({ role: "model", parts });
    expect(secondBody.contents[2].parts[0].functionResponse.id).toBe("g1");
    expect(answer).toMatchObject({ text: "done", usage: { outputTokens: 7 } });
  });
});

it("reports a failed OpenAI response as an error", async () => {
  reply({ status: "failed", error: { message: "overloaded" } });
  await expect(
    openaiClient.testConnection({ provider: "openai", model: "gpt-6-luna", apiKey: "k" }),
  ).rejects.toThrow("overloaded");
});
