import { describe, expect, it } from "vitest";
import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import { CONFIGURATION_DEFAULTS } from "../../platform/configuration/configurationDefaults";
import {
  AI_DEFAULT_MODEL,
  AI_MODELS,
  findAiModel,
  getAiModelReplacement,
  resolveAiModelForProvider,
} from "./aiSettingsConstants";

const BEFORE = new Date("2027-01-13T12:00:00Z");
const AFTER = new Date("2027-01-14T00:00:00Z");

describe("AI model catalog", () => {
  it("features every default model", () => {
    for (const provider of ["gemini", "openai", "anthropic"] as AiProviderId[]) {
      expect(findAiModel(provider, AI_DEFAULT_MODEL[provider])?.featured).toBe(true);
    }
    expect(CONFIGURATION_DEFAULTS["ai.model"]).toBe(AI_DEFAULT_MODEL.gemini);
  });

  it("starts Gemini on a model with a free tier", () => {
    expect(findAiModel("gemini", AI_DEFAULT_MODEL.gemini)?.freeTier).toBe(true);
  });

  it("never replaces a listed model", () => {
    for (const provider of Object.keys(AI_MODELS) as AiProviderId[]) {
      for (const model of AI_MODELS[provider]) {
        expect(resolveAiModelForProvider(provider, model.id, AFTER)).toBe(model.id);
      }
    }
  });
});

describe("resolveAiModelForProvider", () => {
  it("moves shut-down models to a listed replacement", () => {
    expect(resolveAiModelForProvider("gemini", "models/gemini-3.5-flash")).toBe("gemini-3.6-flash");
    expect(resolveAiModelForProvider("openai", "o3-mini")).toBe("gpt-6.1-terra");
    expect(resolveAiModelForProvider("anthropic", "claude-sonnet-4-20250514")).toBe("claude-sonnet-5-6");
  });

  it("keeps a model until its shutdown day", () => {
    expect(resolveAiModelForProvider("openai", "gpt-4o", BEFORE)).toBe("gpt-4o");
    expect(getAiModelReplacement("openai", "gpt-4o", BEFORE)).toBeUndefined();
    expect(resolveAiModelForProvider("openai", "gpt-4o", AFTER)).toBe("gpt-6-luna");
  });

  it("uses the provider default for another provider's model", () => {
    expect(resolveAiModelForProvider("anthropic", "gemini-helium")).toBe("claude-haiku-5-5");
    expect(resolveAiModelForProvider("gemini", "constructor")).toBe("gemini-helium");
  });

  it("leaves custom model ids alone", () => {
    expect(resolveAiModelForProvider("custom", " gpt-4o ", AFTER)).toBe("gpt-4o");
  });
});
