import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import {
  AI_DEFAULT_MODEL,
  findAiModel,
  normalizeAiModelId,
} from "../settings/aiSettingsConstants";

/** USD per 1M tokens — rough list prices for estimation only (not billing). */
export type AiModelPricing = {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
};

/** Models no longer in the catalog that a saved choice may still use. */
const LEGACY_PRICING: Record<string, AiModelPricing> = {
  "gpt-4o": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
  "gpt-4o-mini": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "gpt-4.1": { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
};

const CUSTOM_PRICING: AiModelPricing = { inputPerMillionUsd: 1, outputPerMillionUsd: 3 };

export function resolveAiModelPricing(
  provider: AiProviderId,
  model: string,
): AiModelPricing {
  const known =
    findAiModel(provider, model) ??
    LEGACY_PRICING[normalizeAiModelId(model)] ??
    findAiModel(provider, AI_DEFAULT_MODEL[provider]) ??
    CUSTOM_PRICING;
  return {
    inputPerMillionUsd: known.inputPerMillionUsd,
    outputPerMillionUsd: known.outputPerMillionUsd,
  };
}

/** Returns undefined when neither token count is known. */
export function estimateAiCostUsd(
  provider: AiProviderId,
  model: string,
  inputTokens?: number,
  outputTokens?: number,
): number | undefined {
  const hasInput = typeof inputTokens === "number" && Number.isFinite(inputTokens);
  const hasOutput =
    typeof outputTokens === "number" && Number.isFinite(outputTokens);
  if (!hasInput && !hasOutput) return undefined;

  const pricing = resolveAiModelPricing(provider, model);
  const input = hasInput ? Math.max(0, inputTokens!) : 0;
  const output = hasOutput ? Math.max(0, outputTokens!) : 0;
  return (
    (input / 1_000_000) * pricing.inputPerMillionUsd +
    (output / 1_000_000) * pricing.outputPerMillionUsd
  );
}

export function formatEstimatedCostUsd(cost: number | undefined): string {
  if (cost === undefined || !Number.isFinite(cost)) return "—";
  if (cost < 0.0001) return "<$0.0001";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}
