import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import type { AiChatRole } from "./aiProviderTypes";

export type AiChatMessageStatus = "streaming" | "done" | "error";

export type AiChatUiMessage = {
  id: string;
  role: Extract<AiChatRole, "user" | "assistant">;
  content: string;
  status: AiChatMessageStatus;
  error?: string;
  /** When it was sent (user) or finished (assistant). Missing in chats from older versions. */
  at?: number;
  /** What answered; assistant messages only. */
  provider?: AiProviderId;
  model?: string;
};

export type AiChatSessionState = {
  messages: AiChatUiMessage[];
  streaming: boolean;
  error: string | null;
};
