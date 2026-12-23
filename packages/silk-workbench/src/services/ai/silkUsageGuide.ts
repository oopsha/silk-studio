import {
  CONFIGURATION_DEFAULTS,
  type ConfigurationKey,
} from "../../platform/configuration/configurationDefaults";
import { ConfigurationService } from "../../platform/configuration/configurationService";
import { tKey } from "../../platform/i18n/activeLocale";
import type { MessageKey } from "../../platform/i18n/translate";
import { KeybindingsRegistry } from "../../platform/keybinding/keybindingRegistry";
import { resolveCommandDisplayLabel } from "../commands/commandDisplayLabel";
import { SETTINGS_CATEGORY_ORDER } from "../settings/settingsConstants";
import type { AiToolDefinition } from "./aiToolTypes";
import { SILK_USAGE_TOPICS } from "./silkUsageTopics";

/** Enough for a question that spans features, without letting the whole manual be pulled in. */
const MAX_TOPICS_PER_CALL = 3;

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);

/** Shortcuts are registered as "Ctrl+…"; on a Mac the same binding is pressed with ⌘. */
function formatShortcut(label: string): string {
  return isMac
    ? label.replace(/Ctrl\+/g, "⌘").replace(/Alt\+/g, "⌥").replace(/Shift\+/g, "⇧")
    : label;
}

function describeShortcut(commandId: string): string {
  const label = KeybindingsRegistry.lookupKeybinding(commandId);
  return label
    ? formatShortcut(label)
    : `Command Palette → "${resolveCommandDisplayLabel(commandId)}"`;
}

function formatValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return value === "" ? "empty" : String(value);
}

function describeSetting(key: ConfigurationKey): string {
  const current = formatValue(ConfigurationService.getValue(key));
  const initial = formatValue(CONFIGURATION_DEFAULTS[key]);
  return current === initial ? `now ${current}, the default` : `now ${current}, default ${initial}`;
}

function listShortcuts(): string {
  return KeybindingsRegistry.getKeybindings()
    .map(
      ({ commandId, labels }) =>
        `- ${labels.map(formatShortcut).join(" or ")}: ${resolveCommandDisplayLabel(commandId)}`,
    )
    .join("\n");
}

function fillPlaceholders(text: string): string {
  return text.replace(/\{\{(?:(key|set):)?([\w.]+)\}\}/g, (_, type: string | undefined, id: string) => {
    if (type === "key") return describeShortcut(id);
    if (type === "set") return describeSetting(id as ConfigurationKey);
    return id === "keys" ? listShortcuts() : tKey(id as MessageKey);
  });
}

export function formatTopicIndex(topics = SILK_USAGE_TOPICS): string {
  return topics.map((topic) => `${topic.id}: ${topic.title}`).join("\n");
}

/** The topic ids named in a model's reply, in its order of preference. */
export function matchTopicIds(reply: string): string[] {
  const known = new Set(SILK_USAGE_TOPICS.map((topic) => topic.id));
  const words = reply.toLowerCase().match(/[a-z]+(?:-[a-z]+)*/g) ?? [];
  return [...new Set(words)].filter((word) => known.has(word)).slice(0, MAX_TOPICS_PER_CALL);
}

/** The requested topics, or the topic list when none of the ids is known. */
export function getSilkUsageGuideText(topicIds: readonly string[]): string {
  const ids = [...new Set(topicIds.map((id) => id.trim().toLowerCase()))];
  const found = SILK_USAGE_TOPICS.filter((topic) => ids.includes(topic.id));
  if (found.length === 0) {
    return `Pass one of these topic ids:\n${formatTopicIndex()}`;
  }
  return found
    .slice(0, MAX_TOPICS_PER_CALL)
    .map((topic) => fillPlaceholders(`## ${topic.title}\n${topic.content}`))
    .join("\n\n");
}

export const SILK_USAGE_GUIDE_TOOL: AiToolDefinition = {
  name: "get_silk_usage_guide",
  description: `Read the app's manual: how a Silk DB Studio feature works, where it is, which shortcut or setting it has (with the current value), or what a label, badge or message in the app means. Not for questions about the user's data or schema. Topics:\n${formatTopicIndex()}`,
  parameters: {
    type: "object",
    properties: {
      topics: {
        type: "array",
        items: { type: "string", enum: SILK_USAGE_TOPICS.map((topic) => topic.id) },
        description: `The best matching topic, or up to ${MAX_TOPICS_PER_CALL}.`,
      },
    },
    required: ["topics"],
    additionalProperties: false,
  },
};

/** The guide tool once some topics are already in the prompt: only the others can be read. */
export function guideToolWithout(givenIds: readonly string[]): AiToolDefinition {
  const others = SILK_USAGE_TOPICS.filter((topic) => !givenIds.includes(topic.id));
  return {
    ...SILK_USAGE_GUIDE_TOOL,
    description: `Read another page of the app's manual. The pages for this question are already in your instructions, so call this only if they do not answer it. Topics:\n${formatTopicIndex(others)}`,
    parameters: {
      ...SILK_USAGE_GUIDE_TOOL.parameters,
      properties: {
        topics: { type: "array", items: { type: "string", enum: others.map((topic) => topic.id) } },
      },
    },
  };
}

/** Opens the Settings tab for the user; changing a setting stays with them. */
export const OPEN_SETTINGS_TOOL: AiToolDefinition = {
  name: "open_settings",
  description:
    "Open the app's Settings on one section, when the user asks to open it or to be taken there. It changes nothing; the user edits the setting.",
  parameters: {
    type: "object",
    properties: {
      section: {
        type: "string",
        enum: [...SETTINGS_CATEGORY_ORDER],
        description: "database: autocommit, read-only mode. ai: models, keys, SQL execution.",
      },
    },
    required: ["section"],
    additionalProperties: false,
  },
};
