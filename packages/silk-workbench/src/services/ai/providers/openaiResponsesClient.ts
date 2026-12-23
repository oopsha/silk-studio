import { aiHttpFetch } from "../aiHttpBridge";
import {
  AiProviderError,
  type AiChatChunk,
  type AiChatRequest,
  type AiProviderClient,
  type AiTestConnectionRequest,
} from "../aiProviderTypes";
import { mapHttpError } from "../aiProviderHttp";
import type {
  AiChatTurnRequest,
  AiChatTurnResult,
  AiToolCall,
  AiToolDefinition,
  AiWireMessage,
} from "../aiToolTypes";

/**
 * OpenAI's current models accept function tools only through the Responses API; Chat Completions
 * rejects them. Custom endpoints keep using Chat Completions (see openaiCompatibleClient).
 */
const OPENAI_URL = "https://api.openai.com/v1/responses";
const provider = "openai";

type ResponseBody = {
  status?: string;
  error?: { message?: string } | null;
  output?: unknown[];
  usage?: { input_tokens?: number; output_tokens?: number };
};

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function toResponsesTools(tools: AiToolDefinition[] | undefined) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function" as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    // The schemas have optional parameters, which strict mode does not allow.
    strict: false,
  }));
}

function toResponsesInput(messages: AiWireMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: message.content,
      });
      continue;
    }
    if (message.role === "assistant" && message.providerContent?.length) {
      input.push(...message.providerContent);
      continue;
    }
    if (message.content.trim()) {
      input.push({ role: message.role, content: message.content });
    }
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
      }
    }
  }
  return input;
}

function parseOutput(output: unknown[]): { text: string; toolCalls?: AiToolCall[] } {
  const text: string[] = [];
  const toolCalls: AiToolCall[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const entry = item as {
      type?: string;
      call_id?: string;
      name?: string;
      arguments?: string;
      content?: Array<{ type?: string; text?: string; refusal?: string }>;
    };
    if (entry.type === "function_call" && entry.call_id && entry.name) {
      toolCalls.push({
        id: entry.call_id,
        name: entry.name,
        arguments: entry.arguments || "{}",
      });
    }
    if (entry.type === "message" && Array.isArray(entry.content)) {
      for (const part of entry.content) {
        if (part.type === "output_text" && part.text) text.push(part.text);
        if (part.type === "refusal" && part.refusal) text.push(part.refusal);
      }
    }
  }
  return {
    text: text.join("").trim(),
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
  };
}

async function postResponse(
  request: { model: string; apiKey: string; signal?: AbortSignal },
  body: Record<string, unknown>,
): Promise<ResponseBody> {
  const model = request.model.trim();
  if (!model) {
    throw new AiProviderError("Model is required.", {
      code: "invalid_request",
      provider,
    });
  }

  let response;
  try {
    response = await aiHttpFetch({
      url: OPENAI_URL,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${request.apiKey}`,
      },
      // store: false keeps prompts and schema context out of OpenAI's stored responses.
      body: JSON.stringify({ model, store: false, ...body }),
      signal: request.signal,
    });
  } catch (error) {
    if (isAbortError(error) || request.signal?.aborted) {
      throw new AiProviderError("Request cancelled.", {
        code: "cancelled",
        provider,
        cause: error,
      });
    }
    throw new AiProviderError(
      error instanceof Error
        ? error.message
        : "Network error while contacting OpenAI.",
      { code: "network", provider, cause: error },
    );
  }

  if (!response.ok) {
    throw mapHttpError(provider, response.status, response.body);
  }

  let parsed: ResponseBody;
  try {
    parsed = JSON.parse(response.body) as ResponseBody;
  } catch (error) {
    throw new AiProviderError("Invalid JSON response from OpenAI.", {
      code: "unknown",
      provider,
      cause: error,
    });
  }
  if (parsed.status === "failed") {
    throw new AiProviderError(
      parsed.error?.message || "OpenAI could not complete the response.",
      { code: "unknown", provider },
    );
  }
  return parsed;
}

async function completeOpenAi(
  request: AiChatTurnRequest,
): Promise<AiChatTurnResult> {
  const input = toResponsesInput(request.messages);
  if (input.length === 0) {
    throw new AiProviderError("At least one message is required.", {
      code: "invalid_request",
      provider,
    });
  }
  const instructions = request.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n\n");

  const parsed = await postResponse(request, {
    input,
    instructions: instructions || undefined,
    tools: toResponsesTools(request.tools),
  });
  const output = parsed.output ?? [];
  return {
    ...parseOutput(output),
    providerContent: output.length > 0 ? output : undefined,
    usage: parsed.usage
      ? {
          inputTokens: parsed.usage.input_tokens,
          outputTokens: parsed.usage.output_tokens,
        }
      : undefined,
  };
}

async function* chatOpenAi(
  request: AiChatRequest,
): AsyncGenerator<AiChatChunk, void, undefined> {
  // aiHttpFetch returns the body in one piece, so streaming events would gain nothing.
  const { text, usage } = await completeOpenAi({ ...request, messages: request.messages });
  if (text) yield { text };
  yield { done: true, usage };
}

async function testOpenAi(request: AiTestConnectionRequest): Promise<void> {
  await postResponse(request, { input: "ping", max_output_tokens: 64 });
}

export const openaiClient: AiProviderClient = {
  chat: chatOpenAi,
  completeTurn: completeOpenAi,
  testConnection: testOpenAi,
};
