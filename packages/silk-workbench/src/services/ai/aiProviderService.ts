import { ConfigurationService } from "../../platform/configuration/configurationService";
import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import { I18nService } from "../../platform/i18n/i18nService";
import { AiAuditLogService } from "./aiAuditLogService";
import { AiSecretService } from "./aiSecretService";
import {
  AiProviderError,
  type AiChatChunk,
  type AiChatMessage,
  type AiChatRequest,
  type AiProviderClient,
  type AiTestConnectionRequest,
} from "./aiProviderTypes";
import type { AiChatTurnRequest, AiChatTurnResult, AiToolDefinition, AiWireMessage } from "./aiToolTypes";
import { anthropicClient } from "./providers/anthropicClient";
import { geminiClient } from "./providers/geminiClient";
import { customOpenAiClient } from "./providers/openaiCompatibleClient";
import { openaiClient } from "./providers/openaiResponsesClient";

const CLIENTS: Record<AiProviderId, AiProviderClient> = {
  gemini: geminiClient,
  openai: openaiClient,
  anthropic: anthropicClient,
  custom: customOpenAiClient,
};

export function getAiProviderClient(provider: AiProviderId): AiProviderClient {
  return CLIENTS[provider];
}

export type AiReadyState =
  | { ready: true }
  | {
      ready: false;
      reason: "disabled" | "missing_key" | "missing_model" | "missing_base_url";
      message: string;
    };

export function getAiReadyState(): AiReadyState {
  const enabled = ConfigurationService.getValue("ai.enabled");
  if (!enabled) {
    return {
      ready: false,
      reason: "disabled",
      message: I18nService.t("app.ai.disabled"),
    };
  }

  const provider = ConfigurationService.getValue("ai.provider");
  const model = ConfigurationService.getValue("ai.model").trim();
  if (!model) {
    return {
      ready: false,
      reason: "missing_model",
      message: I18nService.t("app.ai.chooseModel"),
    };
  }

  if (provider === "custom") {
    const baseUrl = ConfigurationService.getValue("ai.customBaseUrl").trim();
    if (!baseUrl) {
      return {
        ready: false,
        reason: "missing_base_url",
        message: I18nService.t("app.ai.setCustomUrl"),
      };
    }
  }

  if (!AiSecretService.hasApiKey(provider)) {
    return {
      ready: false,
      reason: "missing_key",
      message: I18nService.t("app.ai.configureKey"),
    };
  }

  return { ready: true };
}

export async function createConfiguredChatRequest(
  messages: AiChatMessage[],
  options?: { signal?: AbortSignal },
): Promise<AiChatRequest> {
  const ready = getAiReadyState();
  if (!ready.ready) {
    throw new AiProviderError(ready.message, {
      code: "invalid_request",
      provider: ConfigurationService.getValue("ai.provider"),
    });
  }

  const provider = ConfigurationService.getValue("ai.provider");
  const apiKey = await AiSecretService.getApiKey(provider);
  if (!apiKey) {
    throw new AiProviderError("Configure an API key in Settings to use AI Chat.", {
      code: "unauthorized",
      provider,
    });
  }

  return {
    provider,
    model: ConfigurationService.getValue("ai.model").trim(),
    messages,
    apiKey,
    baseUrl:
      provider === "custom"
        ? ConfigurationService.getValue("ai.customBaseUrl")
        : undefined,
    signal: options?.signal,
  };
}

/** Waits before asking an overloaded provider again; it usually recovers within seconds. */
const RETRY_DELAYS_MS = [1_000, 3_000];

function waitForRetry(ms: number, provider: AiProviderId, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new AiProviderError("Request cancelled.", { code: "cancelled", provider }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
}

/** True after the wait when the request should be sent again; only overload is worth repeating. */
async function shouldRetry(
  error: unknown,
  attempt: number,
  provider: AiProviderId,
  options?: { signal?: AbortSignal; onRetry?: () => void },
): Promise<boolean> {
  const overloaded = error instanceof AiProviderError && error.code === "unavailable";
  if (!overloaded || attempt >= RETRY_DELAYS_MS.length) return false;
  await waitForRetry(RETRY_DELAYS_MS[attempt], provider, options?.signal);
  options?.onRetry?.();
  return true;
}

export async function* streamConfiguredChat(
  messages: AiChatMessage[],
  options?: { signal?: AbortSignal; onRetry?: () => void },
): AsyncGenerator<AiChatChunk, void, undefined> {
  const request = await createConfiguredChatRequest(messages, options);
  const client = getAiProviderClient(request.provider);
  for (let attempt = 0; ; attempt += 1) {
    let started = false;
    try {
      for await (const chunk of client.chat(request)) {
        started = true;
        yield chunk;
      }
      return;
    } catch (error) {
      // Text already shown would appear twice.
      if (started || !(await shouldRetry(error, attempt, request.provider, options))) {
        throw error;
      }
    }
  }
}

export async function completeConfiguredTurn(
  messages: AiWireMessage[],
  options?: {
    signal?: AbortSignal;
    tools?: AiToolDefinition[];
    onRetry?: () => void;
  },
): Promise<AiChatTurnResult> {
  const base = await createConfiguredChatRequest(
    // Placeholder — createConfiguredChatRequest only needs credentials; messages replaced below.
    [{ role: "user", content: "." }],
    options,
  );
  const request: AiChatTurnRequest = {
    provider: base.provider,
    model: base.model,
    apiKey: base.apiKey,
    baseUrl: base.baseUrl,
    signal: options?.signal,
    messages,
    tools: options?.tools,
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await getAiProviderClient(request.provider).completeTurn(request);
    } catch (error) {
      if (!(await shouldRetry(error, attempt, request.provider, options))) throw error;
    }
  }
}

export async function testConfiguredConnection(options?: {
  apiKey?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const provider = ConfigurationService.getValue("ai.provider");
  const model = ConfigurationService.getValue("ai.model").trim();
  if (!model) {
    throw new AiProviderError("Choose a model before testing the connection.", {
      code: "invalid_request",
      provider,
    });
  }

  if (provider === "custom") {
    const baseUrl = ConfigurationService.getValue("ai.customBaseUrl").trim();
    if (!baseUrl) {
      throw new AiProviderError("Set a Custom base URL before testing.", {
        code: "invalid_request",
        provider,
      });
    }
  }

  const apiKey = (options?.apiKey ?? (await AiSecretService.getApiKey(provider))).trim();
  if (!apiKey) {
    throw new AiProviderError("Enter or save an API key before testing.", {
      code: "unauthorized",
      provider,
    });
  }

  const request: AiTestConnectionRequest = {
    provider,
    model,
    apiKey,
    baseUrl:
      provider === "custom"
        ? ConfigurationService.getValue("ai.customBaseUrl")
        : undefined,
    signal: options?.signal,
  };

  const startedAt = performance.now();
  try {
    await getAiProviderClient(provider).testConnection(request);
    AiAuditLogService.record({
      kind: "test_connection",
      provider,
      model,
      status: "success",
      durationMs: Math.round(performance.now() - startedAt),
    });
  } catch (error) {
    const cancelled =
      (error instanceof AiProviderError && error.code === "cancelled") ||
      options?.signal?.aborted;
    AiAuditLogService.record({
      kind: "test_connection",
      provider,
      model,
      status: cancelled ? "cancelled" : "error",
      errorCode:
        error instanceof AiProviderError
          ? error.code
          : cancelled
            ? "cancelled"
            : "unknown",
      durationMs: Math.round(performance.now() - startedAt),
    });
    throw error;
  }
}
