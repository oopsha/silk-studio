import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import type { AiProviderErrorCode } from "./aiProviderTypes";

export type AiAuditKind = "chat" | "test_connection";
export type AiAuditStatus = "success" | "error" | "cancelled";

/** Where the tokens and time of one chat answer went. */
export type AiAuditTrace = {
  /** Requests sent for the answer, retries not counted. */
  requests?: number;
  /** Extra attempts because the provider was overloaded. */
  retries?: number;
  /** Manual pages chosen before answering; empty when none were needed. */
  guideTopics?: string[];
  guideFailed?: boolean;
  guideMs?: number;
  /** Tool names in call order; for the manual with the topic ids, otherwise no arguments. */
  tools?: string[];
};

/** Metadata-only audit entry — never stores prompts or API keys. */
export type AiAuditLogEntry = AiAuditTrace & {
  id: string;
  at: number;
  kind: AiAuditKind;
  provider: AiProviderId;
  model: string;
  status: AiAuditStatus;
  inputTokens?: number;
  outputTokens?: number;
  /** Rough USD estimate from the v1 pricing table; omitted when tokens unknown. */
  estimatedCostUsd?: number;
  errorCode?: AiProviderErrorCode;
  durationMs?: number;
};

export type AiAuditLogRecordInput = AiAuditTrace & {
  kind: AiAuditKind;
  provider: AiProviderId;
  model: string;
  status: AiAuditStatus;
  inputTokens?: number;
  outputTokens?: number;
  errorCode?: AiProviderErrorCode;
  durationMs?: number;
};
