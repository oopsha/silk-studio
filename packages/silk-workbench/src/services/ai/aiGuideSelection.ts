import { completeConfiguredTurn } from "./aiProviderService";
import type { AiTokenUsage } from "./aiProviderTypes";
import { formatTopicIndex, getSilkUsageGuideText, matchTopicIds } from "./silkUsageGuide";

/** Past this the answer starts without the guide; the model can still look it up itself. */
const TIMEOUT_MS = 8_000;
const EARLIER_MESSAGES = 4;
const EARLIER_MESSAGE_CHARS = 300;
const QUESTION_CHARS = 2_000;

export type GuideSelection = {
  /** Text for the system prompt, or null when the question is not about the app. */
  guide: string | null;
  topicIds: string[];
  failed?: boolean;
  usage?: AiTokenUsage;
};

type HistoryMessage = { role: "user" | "assistant"; content: string };

function buildInstructions(): string {
  return `You choose manual pages for the assistant inside Silk DB Studio, a database client app. You do not answer the user.

Reply with the ids of the pages needed for the last message: the best one, at most 3, separated by commas. Reply none if no page is needed.

- Pages are needed for anything about the app itself: how to do something in it, whether it can do something, supported systems, settings, shortcuts, AI models and usage limits, a label, badge or message in it, or why it behaves a certain way.
- Reply none for finding or describing the user's own tables and data, writing or explaining SQL, listing connections, and small talk.
- A short follow-up ("open that setting", "why?") or a complaint about an answer continues the earlier topic.
- When unsure, choose the closest page instead of none.

Pages:
${formatTopicIndex()}`;
}

function buildQuestion(history: readonly HistoryMessage[]): string {
  const last = history[history.length - 1];
  const earlier = history
    .slice(0, -1)
    .slice(-EARLIER_MESSAGES)
    .map((message) => `${message.role}: ${message.content.slice(0, EARLIER_MESSAGE_CHARS)}`);
  return [
    ...(earlier.length > 0 ? ["Earlier in the chat:", ...earlier, ""] : []),
    "Last message:",
    last.content.slice(0, QUESTION_CHARS),
  ].join("\n");
}

/**
 * Asks the model, in a small separate request, which manual pages the last message needs, so the
 * answer does not depend on the model deciding to look them up. Any failure means "no guide".
 */
export async function selectUsageGuide(
  history: readonly HistoryMessage[],
  signal: AbortSignal,
  onRetry?: () => void,
): Promise<GuideSelection> {
  if (history.length === 0) return { guide: null, topicIds: [] };

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort);
  const timer = setTimeout(abort, TIMEOUT_MS);
  try {
    const turn = await completeConfiguredTurn(
      [
        { role: "system", content: buildInstructions() },
        { role: "user", content: buildQuestion(history) },
      ],
      { signal: controller.signal, onRetry },
    );
    const topicIds = matchTopicIds(turn.text);
    return {
      guide: topicIds.length > 0 ? getSilkUsageGuideText(topicIds) : null,
      topicIds,
      usage: turn.usage,
    };
  } catch {
    return { guide: null, topicIds: [], failed: true };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
