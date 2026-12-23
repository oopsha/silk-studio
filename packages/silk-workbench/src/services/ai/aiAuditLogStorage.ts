import { readBrowserCopy, syncStored, writeStored } from "../storage/fileStore";
import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import type { AiProviderErrorCode } from "./aiProviderTypes";
import type {
  AiAuditKind,
  AiAuditLogEntry,
  AiAuditStatus,
  AiAuditTrace,
} from "./aiAuditLogTypes";

export const AI_AUDIT_LOG_STORAGE_KEY = "silk-workbench.ai.auditLog.v1";
export const MAX_AI_AUDIT_LOG = 100;

const PROVIDERS = new Set<AiProviderId>([
  "gemini",
  "openai",
  "anthropic",
  "custom",
]);

const KINDS = new Set<AiAuditKind>(["chat", "test_connection"]);
const STATUSES = new Set<AiAuditStatus>(["success", "error", "cancelled"]);

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, 40)
    .map((item) => item.slice(0, 120));
}

/** Only the known fields, each in a safe size. */
export function normalizeTrace(record: { [key in keyof AiAuditTrace]?: unknown }): AiAuditTrace {
  const trace: AiAuditTrace = {};
  for (const key of ["requests", "retries", "guideMs"] as const) {
    const value = asOptionalNumber(record[key]);
    if (value !== undefined) trace[key] = Math.max(0, value);
  }
  for (const key of ["guideTopics", "tools"] as const) {
    const value = asNames(record[key]);
    if (value) trace[key] = value;
  }
  if (record.guideFailed === true) trace.guideFailed = true;
  return trace;
}

function normalizeEntry(value: unknown): AiAuditLogEntry | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id) return null;
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return null;
  if (typeof record.kind !== "string" || !KINDS.has(record.kind as AiAuditKind)) {
    return null;
  }
  if (
    typeof record.provider !== "string" ||
    !PROVIDERS.has(record.provider as AiProviderId)
  ) {
    return null;
  }
  if (typeof record.model !== "string") return null;
  if (
    typeof record.status !== "string" ||
    !STATUSES.has(record.status as AiAuditStatus)
  ) {
    return null;
  }

  const entry: AiAuditLogEntry = {
    id: record.id,
    at: record.at,
    kind: record.kind as AiAuditKind,
    provider: record.provider as AiProviderId,
    model: record.model.slice(0, 128),
    status: record.status as AiAuditStatus,
    ...normalizeTrace(record),
  };

  const inputTokens = asOptionalNumber(record.inputTokens);
  const outputTokens = asOptionalNumber(record.outputTokens);
  const estimatedCostUsd = asOptionalNumber(record.estimatedCostUsd);
  const durationMs = asOptionalNumber(record.durationMs);
  if (inputTokens !== undefined) entry.inputTokens = Math.max(0, inputTokens);
  if (outputTokens !== undefined) entry.outputTokens = Math.max(0, outputTokens);
  if (estimatedCostUsd !== undefined) {
    entry.estimatedCostUsd = Math.max(0, estimatedCostUsd);
  }
  if (durationMs !== undefined) entry.durationMs = Math.max(0, durationMs);
  if (typeof record.errorCode === "string" && record.errorCode) {
    entry.errorCode = record.errorCode as AiProviderErrorCode;
  }

  return entry;
}

function parseAiAuditLog(raw: string | null): AiAuditLogEntry[] {
  try {
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeEntry)
      .filter((entry): entry is AiAuditLogEntry => entry !== null)
      .slice(0, MAX_AI_AUDIT_LOG);
  } catch {
    return [];
  }
}

export function loadAiAuditLog(): AiAuditLogEntry[] {
  return parseAiAuditLog(readBrowserCopy(AI_AUDIT_LOG_STORAGE_KEY));
}

/** Saved to the app's file; localStorage mirrors it for the next start. */
export function saveAiAuditLog(entries: AiAuditLogEntry[]): void {
  writeStored("ai-audit-log", AI_AUDIT_LOG_STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_AI_AUDIT_LOG)), { cache: true });
}

/** Desktop app: hands over the log saved in the file (first run: writes the browser copy into it). */
export function syncAiAuditLog(apply: (entries: AiAuditLogEntry[]) => void): void {
  void syncStored("ai-audit-log", () => readBrowserCopy(AI_AUDIT_LOG_STORAGE_KEY), (text) => apply(parseAiAuditLog(text)));
}
