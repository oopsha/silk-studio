import type { AiProviderId } from "../../platform/configuration/configurationDefaults";

export const AI_PROVIDER_LABELS: Record<AiProviderId, string> = {
  gemini: "Google Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  custom: "Custom (OpenAI-compatible)",
};

export type AiModelInfo = {
  id: string;
  label: string;
  /** The provider offers this model on a free tier (only for keys without billing). */
  freeTier: boolean;
  /** Current models are listed directly; the others sit behind "More models". */
  featured: boolean;
  /** USD per 1M tokens, list price. */
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
};

/** Checked against the providers' model and pricing pages on 2026-12-24. */
export const AI_MODELS: Record<AiProviderId, readonly AiModelInfo[]> = {
  gemini: [
    { id: "gemini-helium", label: "Gemini Helium", freeTier: true, featured: true, inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5 },
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", freeTier: true, featured: true, inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
    { id: "gemini-4-neon", label: "Gemini Neon", freeTier: false, featured: true, inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
    { id: "gemini-4-carbon", label: "Gemini Carbon", freeTier: false, featured: true, inputPerMillionUsd: 4, outputPerMillionUsd: 20 },
    { id: "gemini-4-hydrogen", label: "Gemini Hydrogen", freeTier: true, featured: false, inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5 },
    // 3.8 and 3.6 Flash: prices from 2027-01-01 (half of this until then).
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", freeTier: true, featured: false, inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5 },
    { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", freeTier: true, featured: false, inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5 },
    { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite", freeTier: true, featured: false, inputPerMillionUsd: 0.25, outputPerMillionUsd: 1.5 },
  ],
  openai: [
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", freeTier: false, featured: true, inputPerMillionUsd: 8, outputPerMillionUsd: 40 },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", freeTier: false, featured: true, inputPerMillionUsd: 2, outputPerMillionUsd: 10 },
    { id: "gpt-6-luna", label: "GPT-6 Luna", freeTier: false, featured: true, inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", freeTier: false, featured: false, inputPerMillionUsd: 1, outputPerMillionUsd: 5 },
  ],
  anthropic: [
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", freeTier: false, featured: true, inputPerMillionUsd: 4, outputPerMillionUsd: 20 },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", freeTier: false, featured: true, inputPerMillionUsd: 2, outputPerMillionUsd: 10 },
    // Prompts over 100K tokens cost five times as much.
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", freeTier: false, featured: true, inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", freeTier: false, featured: false, inputPerMillionUsd: 8, outputPerMillionUsd: 40 },
  ],
  custom: [],
};

type RetiredModel = {
  replacement: string;
  /** Still works until this day (UTC); a saved choice is kept until then. */
  until?: string;
};

/** Models that were offered before. A saved choice moves to the replacement. */
const RETIRED_MODELS: Record<
  AiProviderId,
  Readonly<Record<string, RetiredModel | undefined>>
> = {
  gemini: {
    "gemini-3.5-flash": { replacement: "gemini-3.6-flash" },
    "gemini-2.5-flash": { replacement: "gemini-3.5-flash-lite" },
    "gemini-2.5-flash-lite": { replacement: "gemini-3.5-flash-lite" },
    "gemini-2.5-pro": { replacement: "gemini-3.8-flash" },
    "gemini-2.0-flash": { replacement: "gemini-3.5-flash-lite" },
    "gemini-2.0-flash-lite": { replacement: "gemini-3.5-flash-lite" },
    "gemini-1.5-flash": { replacement: "gemini-3.5-flash-lite" },
    "gemini-1.5-pro": { replacement: "gemini-3.8-flash" },
  },
  openai: {
    "gpt-4o": { replacement: "gpt-6-luna", until: "2027-01-14" },
    "gpt-4o-mini": { replacement: "gpt-6-luna", until: "2027-01-14" },
    "gpt-4.1": { replacement: "gpt-6-luna", until: "2027-01-14" },
    "o3-mini": { replacement: "gpt-6.1-terra" },
  },
  anthropic: {
    "claude-sonnet-4-20250514": { replacement: "claude-sonnet-5-6" },
    "claude-3-5-haiku-20241022": { replacement: "claude-haiku-5-5" },
  },
  custom: {},
};

export const AI_DEFAULT_MODEL: Record<AiProviderId, string> = {
  gemini: "gemini-helium",
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  custom: "",
};

export const AI_API_KEY_PLACEHOLDERS: Record<AiProviderId, string> = {
  gemini: "AIza...",
  openai: "sk-...",
  anthropic: "sk-ant-...",
  custom: "API key",
};

/** Where the user sees real usage and sets a spend limit. Unknown for custom endpoints. */
export const AI_SPEND_URLS: Record<AiProviderId, string | null> = {
  gemini: "https://aistudio.google.com/spend",
  openai: "https://platform.openai.com/settings/organization/limits",
  anthropic: "https://platform.claude.com/spending/spend-limits",
  custom: null,
};

export function normalizeAiModelId(model: string): string {
  return model.trim().replace(/^models\//i, "");
}

export function findAiModel(
  provider: AiProviderId,
  model: string,
): AiModelInfo | undefined {
  const id = normalizeAiModelId(model);
  return AI_MODELS[provider].find((item) => item.id === id);
}

function findRetiredModel(
  provider: AiProviderId,
  model: string,
): RetiredModel | undefined {
  const id = normalizeAiModelId(model);
  const isListed = Object.keys(RETIRED_MODELS[provider]).includes(id);
  return isListed ? RETIRED_MODELS[provider][id] : undefined;
}

/** Last day of a model that still works but is about to be shut down. */
export function getAiModelEndDate(
  provider: AiProviderId,
  model: string,
): string | undefined {
  return findRetiredModel(provider, model)?.until;
}

/** The model that takes over from a shut-down one, or undefined when `model` still works. */
export function getAiModelReplacement(
  provider: AiProviderId,
  model: string,
  now: Date = new Date(),
): string | undefined {
  const retired = findRetiredModel(provider, model);
  if (!retired) return undefined;
  if (retired.until && now.toISOString().slice(0, 10) < retired.until) {
    return undefined;
  }
  return retired.replacement;
}

export function resolveAiModelForProvider(
  provider: AiProviderId,
  model: string,
  now: Date = new Date(),
): string {
  const id = normalizeAiModelId(model);
  if (provider === "custom") return id;
  const replacement = getAiModelReplacement(provider, id, now);
  if (replacement) return replacement;
  if (findAiModel(provider, id) || findRetiredModel(provider, id)) return id;
  return AI_DEFAULT_MODEL[provider];
}
