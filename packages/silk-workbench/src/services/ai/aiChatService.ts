import { readBrowserCopy, syncStored, writeStored } from "../storage/fileStore";
import {
  AiProviderError,
  type AiTokenUsage,
} from "./aiProviderTypes";
import { AiAuditLogService } from "./aiAuditLogService";
import type { AiAuditTrace } from "./aiAuditLogTypes";
import { buildAiSystemPrompt } from "./aiContextService";
import { selectUsageGuide } from "./aiGuideSelection";
import {
  completeConfiguredTurn,
  getAiReadyState,
  streamConfiguredChat,
} from "./aiProviderService";
import { ConfigurationService } from "../../platform/configuration/configurationService";
import { I18nService } from "../../platform/i18n/i18nService";
import type { AiChatSessionState, AiChatUiMessage } from "./aiChatTypes";
import { AiToolHost } from "./aiToolHost";
import type { AiToolCall, AiWireMessage } from "./aiToolTypes";
import { SILK_USAGE_GUIDE_TOOL, guideToolWithout, matchTopicIds } from "./silkUsageGuide";

const STORAGE_KEY = "silk-db-studio.aiChat.session.v1";
const MAX_TOOL_ROUNDS = 6;
const GUIDE_HEADING = `### App manual for this question
These pages are current and take precedence over earlier answers in this chat. Base what you say about the app on them. If they do not answer the question, look up another topic with ${SILK_USAGE_GUIDE_TOOL.name} or say you do not know. Do not mention the manual.`;

type AiChatListener = () => void;
type FocusListener = () => void;
type InsertDraftListener = (text: string) => void;

function createId(): string {
  return crypto.randomUUID();
}

function parsePersistedMessages(raw: string | null): AiChatUiMessage[] {
  try {
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is AiChatUiMessage =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as AiChatUiMessage).id === "string" &&
          ((item as AiChatUiMessage).role === "user" ||
            (item as AiChatUiMessage).role === "assistant") &&
          typeof (item as AiChatUiMessage).content === "string",
      )
      .map((item) => ({
        ...item,
        status: item.status === "error" ? "error" : "done",
        at: typeof item.at === "number" ? item.at : undefined,
        model: typeof item.model === "string" ? item.model : undefined,
      }));
  } catch {
    return [];
  }
}

function loadPersistedMessages(): AiChatUiMessage[] {
  return parsePersistedMessages(readBrowserCopy(STORAGE_KEY));
}

/** Saved to the app's file; localStorage mirrors it for the next start. */
function persistMessages(messages: AiChatUiMessage[]): void {
  const durable = messages.filter((message) => message.status !== "streaming");
  writeStored("ai-chat-session", STORAGE_KEY, JSON.stringify(durable), { cache: true });
}

function mergeUsage(
  current: AiTokenUsage | undefined,
  next: AiTokenUsage | undefined,
): AiTokenUsage | undefined {
  if (!current && !next) return undefined;
  return {
    inputTokens: (current?.inputTokens ?? 0) + (next?.inputTokens ?? 0) || undefined,
    outputTokens:
      (current?.outputTokens ?? 0) + (next?.outputTokens ?? 0) || undefined,
  };
}

/** For the call log: arguments may name the user's objects, so only manual topics are kept. */
function describeToolCall(call: AiToolCall): string {
  return call.name === SILK_USAGE_GUIDE_TOOL.name
    ? `${call.name}(${matchTopicIds(call.arguments).join(", ")})`
    : call.name;
}

function formatToolStatus(names: string[]): string {
  const unique = [...new Set(names)];
  return `${I18nService.t("app.ai.usingTools")}: ${unique.join(", ")}`;
}

/** True when the bubble still shows the in-progress tool placeholder, not a real reply. */
function isToolStatusContent(content: string): boolean {
  const prefix = `${I18nService.t("app.ai.usingTools")}:`;
  return content.trimStart().startsWith(prefix);
}

/**
 * On failure/cancel, keep a real partial answer but replace the "Using tools: …"
 * placeholder so the bubble shows the actual outcome instead of looking stuck.
 */
function resolveFailureContent(currentContent: string, fallback: string): string {
  const trimmed = currentContent.trim();
  if (!trimmed || isToolStatusContent(trimmed)) {
    return fallback;
  }
  return currentContent;
}

/** A `SELECT * FROM table` block, with the sentence (not a list item or code) that introduces it. */
const BARE_SELECT_BLOCK =
  /(?:^|\n)(?:(?!```|\s*(?:[-*#|]\s|\d+\.))[^\n]+\n\s*)?```sql\s*SELECT\s+\*\s+FROM\s+[^\s;()]+\s*;?\s*```/gi;

/**
 * What an earlier message looks like to the model. Bare `SELECT *` suggestions are left out:
 * the model copies them into answers that didn't ask for data, and they carry no information
 * beyond the table name. Any other SQL stays, since a follow-up may refer to it.
 */
export function toHistoryContent(message: Pick<AiChatUiMessage, "role" | "content">): string {
  if (message.role !== "assistant") return message.content;
  const stripped = message.content.replace(BARE_SELECT_BLOCK, "").trim();
  return stripped || message.content;
}

class AiChatServiceImpl {
  private messages: AiChatUiMessage[] = loadPersistedMessages();
  private streaming = false;
  private error: string | null = null;
  private abortController: AbortController | null = null;
  private readonly listeners = new Set<AiChatListener>();
  private readonly focusListeners = new Set<FocusListener>();
  private readonly insertDraftListeners = new Set<InsertDraftListener>();

  constructor() {
    // The file is the source of truth; it only replaces the session while nothing new happened yet.
    void syncStored("ai-chat-session", () => readBrowserCopy(STORAGE_KEY), (text) => {
      if (this.streaming || this.messages.length > 0) return;
      this.messages = parsePersistedMessages(text);
      this.fireDidChange();
    });
  }

  getState(): AiChatSessionState {
    return {
      messages: this.messages,
      streaming: this.streaming,
      error: this.error,
    };
  }

  onDidChange(listener: AiChatListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onDidRequestFocus(listener: FocusListener): () => void {
    this.focusListeners.add(listener);
    return () => this.focusListeners.delete(listener);
  }

  requestFocus(): void {
    for (const listener of this.focusListeners) {
      listener();
    }
  }

  onDidRequestInsertDraft(listener: InsertDraftListener): () => void {
    this.insertDraftListeners.add(listener);
    return () => this.insertDraftListeners.delete(listener);
  }

  /** Puts text into the chat input at the cursor, without sending it. */
  insertIntoDraft(text: string): void {
    for (const listener of this.insertDraftListeners) {
      listener(text);
    }
  }

  clearSession(): void {
    this.cancel();
    this.messages = [];
    this.error = null;
    persistMessages(this.messages);
    this.fireDidChange();
  }

  cancel(): void {
    if (!this.abortController) return;
    this.abortController.abort();
    this.abortController = null;
  }

  /** Append a finished assistant note without calling the provider. */
  appendLocalAssistantMessage(content: string): void {
    const text = content.trim();
    if (!text) return;
    this.messages = [
      ...this.messages,
      {
        id: createId(),
        role: "assistant",
        content: text,
        status: "done",
        at: Date.now(),
      },
    ];
    persistMessages(this.messages);
    this.fireDidChange();
    this.requestFocus();
  }

  /**
   * After a confirmed SQL run: ask the model to interpret the outcome.
   * Falls back to a local note when AI is unavailable or already streaming.
   */
  async interpretExecutionOutcome(report: string): Promise<void> {
    const text = report.trim();
    if (!text) return;

    const ready = getAiReadyState();
    if (!ready.ready) {
      this.appendLocalAssistantMessage(
        `Execution finished.\n\n${text}\n\n(AI interpretation unavailable: ${ready.message})`,
      );
      return;
    }

    if (this.streaming) {
      this.appendLocalAssistantMessage(`Execution finished.\n\n${text}`);
      return;
    }

    await this.sendMessage(text, { skipGuide: true });
  }

  /** Asks the question behind the last answer again and replaces that answer. */
  async regenerateLastAnswer(): Promise<void> {
    const question = this.messages[this.messages.length - 2];
    const answer = this.messages[this.messages.length - 1];
    if (answer?.role !== "assistant" || question?.role !== "user") return;
    await this.sendMessage(question.content, { replaceFromId: question.id });
  }

  /**
   * With `replaceFromId`, the new message takes the place of that one and everything after it is
   * dropped (edited question, regenerated answer). `skipGuide` is for messages the app writes itself.
   */
  async sendMessage(
    text: string,
    options: { replaceFromId?: string; skipGuide?: boolean } = {},
  ): Promise<void> {
    const content = text.trim();
    if (!content || this.streaming) return;

    const ready = getAiReadyState();
    if (!ready.ready) {
      this.error = ready.message;
      this.fireDidChange();
      return;
    }

    const userMessage: AiChatUiMessage = {
      id: createId(),
      role: "user",
      content,
      status: "done",
      at: Date.now(),
    };
    const assistantMessage: AiChatUiMessage = {
      id: createId(),
      role: "assistant",
      content: "",
      status: "streaming",
      provider: ConfigurationService.getValue("ai.provider"),
      model: ConfigurationService.getValue("ai.model").trim(),
    };

    const replaceIndex = this.messages.findIndex(
      (message) => message.id === options.replaceFromId,
    );
    const kept =
      replaceIndex >= 0 ? this.messages.slice(0, replaceIndex) : this.messages;
    this.messages = [...kept, userMessage, assistantMessage];
    this.streaming = true;
    this.error = null;
    this.fireDidChange();

    const controller = new AbortController();
    this.abortController = controller;
    const startedAt = performance.now();
    const provider = ConfigurationService.getValue("ai.provider");
    const model = ConfigurationService.getValue("ai.model").trim();
    let usage: AiTokenUsage | undefined;
    const trace: AiAuditTrace & { requests: number; retries: number; tools: string[] } = {
      requests: 0,
      retries: 0,
      tools: [],
    };
    const onRetry = () => {
      trace.retries += 1;
    };
    let auditStatus: "success" | "error" | "cancelled" = "success";
    let errorCode: AiProviderError["code"] | undefined;

    try {
      const tools = AiToolHost.getTools();
      if (tools.length === 0) {
        const history = [
          { role: "system" as const, content: await buildAiSystemPrompt() },
          ...this.messages
            .filter(
              (message) =>
                message.id !== assistantMessage.id &&
                message.content.trim().length > 0 &&
                message.status !== "error",
            )
            .map((message) => ({
              role: message.role,
              content: toHistoryContent(message),
            })),
        ];
        trace.requests += 1;
        for await (const chunk of streamConfiguredChat(history, {
          signal: controller.signal,
          onRetry,
        })) {
          if (chunk.text) {
            this.patchAssistant(assistantMessage.id, (current) => ({
              ...current,
              content: current.content + chunk.text,
            }));
          }
          if (chunk.usage) {
            usage = chunk.usage;
          }
        }
      } else {
        const history = this.messages
          .filter(
            (message) =>
              message.id !== assistantMessage.id &&
              message.content.trim().length > 0 &&
              message.status !== "error",
          )
          .map((message) => ({
            role: message.role as "user" | "assistant",
            content: toHistoryContent(message),
          }));
        const wantsGuide =
          !options.skipGuide &&
          tools.some((tool) => tool.name === SILK_USAGE_GUIDE_TOOL.name);
        const chooseGuide = async () => {
          const chooseStartedAt = performance.now();
          trace.requests += 1;
          const chosen = await selectUsageGuide(history, controller.signal, onRetry);
          trace.guideMs = Math.round(performance.now() - chooseStartedAt);
          if (chosen.failed) trace.guideFailed = true;
          else trace.guideTopics = chosen.topicIds;
          return chosen;
        };
        const [systemPrompt, selection] = await Promise.all([
          buildAiSystemPrompt(),
          wantsGuide ? chooseGuide() : null,
        ]);
        usage = selection?.usage;
        if (controller.signal.aborted) {
          throw new AiProviderError("Request cancelled.", { code: "cancelled", provider });
        }
        const wire: AiWireMessage[] = [
          {
            role: "system",
            content: selection?.guide
              ? `${systemPrompt}\n\n${GUIDE_HEADING}\n${selection.guide}`
              : systemPrompt,
          },
          ...history,
        ];

        const turnTools = selection?.guide
          ? tools.map((tool) =>
              tool.name === SILK_USAGE_GUIDE_TOOL.name
                ? guideToolWithout(selection.topicIds)
                : tool,
            )
          : tools;

        let finalText = "";
        for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
          trace.requests += 1;
          const turn = await completeConfiguredTurn(wire, {
            signal: controller.signal,
            onRetry,
            tools: turnTools,
          });
          usage = mergeUsage(usage, turn.usage);

          if (turn.toolCalls && turn.toolCalls.length > 0) {
            this.patchAssistant(assistantMessage.id, (current) => ({
              ...current,
              content: formatToolStatus(turn.toolCalls!.map((call) => call.name)),
            }));

            wire.push({
              role: "assistant",
              content: turn.text,
              toolCalls: turn.toolCalls,
              providerContent: turn.providerContent,
            });

            for (const call of turn.toolCalls) {
              trace.tools.push(describeToolCall(call));
              if (controller.signal.aborted) {
                throw new AiProviderError("Request cancelled.", {
                  code: "cancelled",
                  provider,
                });
              }
              let result: string;
              try {
                result = await AiToolHost.executeTool(
                  call.name,
                  call.arguments,
                  controller.signal,
                );
              } catch (error) {
                result = JSON.stringify({
                  error:
                    error instanceof Error
                      ? error.message
                      : "Tool execution failed.",
                });
              }
              wire.push({
                role: "tool",
                toolCallId: call.id,
                name: call.name,
                content: result,
              });
            }
            continue;
          }

          finalText = turn.text;
          break;
        }

        if (!finalText.trim()) {
          // Last resort: one more turn without tools if the model only called tools.
          trace.requests += 1;
          const turn = await completeConfiguredTurn(wire, {
            signal: controller.signal,
            onRetry,
          });
          usage = mergeUsage(usage, turn.usage);
          finalText = turn.text;
        }

        this.patchAssistant(assistantMessage.id, (current) => ({
          ...current,
          content: finalText.trim()
            ? finalText
            : I18nService.t("app.ai.emptyToolResponse"),
        }));
      }

      this.patchAssistant(assistantMessage.id, (current) => ({
        ...current,
        status: "done",
      }));
    } catch (error) {
      const cancelled =
        (error instanceof AiProviderError && error.code === "cancelled") ||
        controller.signal.aborted;

      if (cancelled) {
        auditStatus = "cancelled";
        errorCode = "cancelled";
        this.patchAssistant(assistantMessage.id, (current) => {
          const content = resolveFailureContent(current.content, "Cancelled.");
          const keptPartial =
            content === current.content && current.content.trim().length > 0;
          return {
            ...current,
            status: keptPartial ? "done" : "error",
            error: keptPartial ? undefined : "Cancelled.",
            content,
          };
        });
      } else {
        auditStatus = "error";
        errorCode =
          error instanceof AiProviderError ? error.code : "unknown";
        const message =
          error instanceof Error
            ? error.message
            : "Failed to get a response from the AI provider.";
        this.error = message;
        this.patchAssistant(assistantMessage.id, (current) => ({
          ...current,
          status: "error",
          error: message,
          content: resolveFailureContent(current.content, message),
        }));
      }
    } finally {
      AiAuditLogService.record({
        kind: "chat",
        provider,
        model,
        status: auditStatus,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        errorCode,
        ...trace,
        durationMs: Math.round(performance.now() - startedAt),
      });

      if (this.abortController === controller) {
        this.abortController = null;
      }
      this.streaming = false;
      this.messages = this.messages.map((message) =>
        message.id === assistantMessage.id ? { ...message, at: Date.now() } : message,
      );
      persistMessages(this.messages);
      this.fireDidChange();
    }
  }

  private patchAssistant(
    id: string,
    update: (current: AiChatUiMessage) => AiChatUiMessage,
  ): void {
    this.messages = this.messages.map((message) =>
      message.id === id ? update(message) : message,
    );
    this.fireDidChange();
  }

  private fireDidChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const AiChatService = new AiChatServiceImpl();
