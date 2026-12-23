import { afterEach, beforeAll, expect, it } from "vitest";
import {
  CONFIGURATION_DEFAULTS,
  type ConfigurationKey,
} from "../../platform/configuration/configurationDefaults";
import { getActiveLocale, setActiveLocale } from "../../platform/i18n/activeLocale";
import { lookupMessage, messagesForLocale } from "../../platform/i18n/translate";
import { KeybindingsRegistry } from "../../platform/keybinding/keybindingRegistry";
import { getSilkUsageGuideText } from "./silkUsageGuide";
import { SILK_USAGE_TOPICS } from "./silkUsageTopics";

const initialLocale = getActiveLocale();
const allContent = SILK_USAGE_TOPICS.map((topic) => topic.content).join("\n");

function placeholders(pattern: RegExp): string[] {
  return [...new Set([...allContent.matchAll(pattern)].map((match) => match[1]))];
}

beforeAll(() => {
  KeybindingsRegistry.registerKeybinding("silk.query.execute", "Ctrl+Enter");
});
afterEach(() => setActiveLocale(initialLocale));

it("uses the labels the user sees in their language", () => {
  setActiveLocale("ko");
  expect(getSilkUsageGuideText(["results-edit"])).toContain("'저장 차단'");
  expect(getSilkUsageGuideText(["ai-chat"])).toContain("'SQL 실행 허용'");
  setActiveLocale("en");
  expect(getSilkUsageGuideText(["results-edit"])).toContain("'Save blocked'");
});

it("fills in every placeholder of every topic", () => {
  for (const topic of SILK_USAGE_TOPICS) {
    const text = getSilkUsageGuideText([topic.id]);
    expect(text).not.toContain("{{");
    expect(text).not.toContain("undefined");
  }
});

it("refers only to labels and settings that exist", () => {
  const labels = placeholders(/\{\{([\w.]+)\}\}/g).filter((key) => key !== "keys");
  expect(labels.filter((key) => !lookupMessage(messagesForLocale("ko"), key))).toEqual([]);
  expect(labels.filter((key) => !lookupMessage(messagesForLocale("en"), key))).toEqual([]);
  expect(placeholders(/\{\{set:([\w.]+)\}\}/g).filter((key) => !(key in CONFIGURATION_DEFAULTS))).toEqual([]);
});

it("covers every setting, so a new one is not forgotten", () => {
  // Described without a value, or not shown in Settings.
  const withoutValue: ConfigurationKey[] = [
    "window.commandCenter",
    "workbench.navigationControl.enabled",
    "workbench.layoutControl.enabled",
    "editor.fontFamily",
    "ai.enabled",
    "ai.provider",
    "ai.model",
    "ai.customBaseUrl",
    "ai.debug.dumpHttp",
  ];
  const described = placeholders(/\{\{set:([\w.]+)\}\}/g);
  expect(
    Object.keys(CONFIGURATION_DEFAULTS).filter(
      (key) => !described.includes(key) && !withoutValue.includes(key as ConfigurationKey),
    ),
  ).toEqual([]);
});

it("shows current shortcuts and setting values", () => {
  expect(getSilkUsageGuideText(["shortcuts"])).toMatch(/(Ctrl\+|⌘)Enter/);
  expect(getSilkUsageGuideText(["transactions"])).toContain("now off, the default");
});

it("returns a few topics at most, and the list for unknown ids", () => {
  expect(getSilkUsageGuideText(SILK_USAGE_TOPICS.map((t) => t.id)).match(/^## /gm)).toHaveLength(3);
  expect(getSilkUsageGuideText(["nope"])).toContain("results-edit:");
});

it("keeps topics short enough to be cheap to read", () => {
  for (const topic of SILK_USAGE_TOPICS) {
    expect(getSilkUsageGuideText([topic.id]).length, topic.id).toBeLessThan(5000);
  }
});
