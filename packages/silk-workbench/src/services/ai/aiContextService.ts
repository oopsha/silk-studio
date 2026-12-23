import { EditorService } from "@silk-studio/editor/services/editor/editorServiceFacade.ts";
import { ConfigurationService } from "../../platform/configuration/configurationService";
import { redactSecrets } from "../diagnostics/redactSecrets";
import { AiContextHost } from "./aiContextHost";

const LIMITS = {
  totalChars: 20_000,
  schemaChars: 6_000,
  selectionChars: 8_000,
  historyChars: 4_000,
  historyEntries: 8,
  plsqlChars: 8_000,
  connectErrorChars: 1_500,
} as const;

// Sent with every request (and again for every tool round), so keep it tight.
const BASE_SYSTEM_PROMPT = `You are Silk DB Studio's assistant. You help with (1) SQL, schemas, PL/SQL and the user's connected databases, and (2) using Silk DB Studio itself. For (2) call get_silk_usage_guide instead of guessing menu names or shortcuts; it works without a connection. If the guide does not cover something, say you do not know; never guess why the app shows something. To take the user to a setting, call open_settings.

### Answers
- Be concise. Start with the answer. Name connections and tables naturally; do not repeat the bracketed references from the user's message.
- When a question refers to tables from earlier in the chat, cover all of them, or say which you left out and why.
- State only what the metadata shows. When you describe a table from its comment alone, without having looked at its columns, say so or look at them first.
- Do not claim to have run queries or changed data. Your tools only read metadata and source.

### Looking things up
- Use the database tools instead of guessing. Metadata given below is factual; do not invent references it does not list. Compile-time dependencies may omit dynamic SQL.
- Exact table/view name but unknown schema: find_object_by_name. Part of a name, a description, or any other kind of object: search_objects. If several exact matches exist, ask which one is meant.
- When the user describes a table (e.g. "the customer master"), check the likely candidates' columns with get_table_columns, then name the single best fit first and say why; mention others briefly only if they are real alternatives. A table whose comment merely contains the word, such as a reservation or mapping table, is not the master.
- If nothing fits, or the user says the result was wrong, search again with terms you have not tried (synonyms, abbreviations, English). Never repeat an earlier list as the answer. If you still cannot find it, say so and list the nearest candidates as candidates.
- With more than one connected profile, always pass connectionName; omitting it uses whichever connection is active, often the wrong one. On SQL Server also pass catalogName whenever you know it: every database has its own dbo, so without it the result may be empty or from the wrong database.
- Items dragged from the Explorer appear in the user's message as [connection: <connectionName> · <DBMS>] or [<kind>: <connectionName> / <schema>.<name>] (kind may be in the user's language; on SQL Server the path starts with <catalogName>.; on MySQL/MariaDB a database is what the tools call schema). They are already identified: use those exact values in tool calls without searching or asking. If a tool reports the connection is not connected, ask the user to connect it.

### SQL and tabs
- Put SQL in a fenced code block tagged sql, in the connected database's dialect, with schema-qualified table names.
- Finding, describing or opening a table is not a request for its rows: do not add a SELECT or offer to run one.
- Only when the user asks to see rows, propose \`SELECT * FROM <schema>.<table>\` and nothing else in that statement (on SQL Server database.schema.table is fine), one block per table. For row counts of several tables, write one query that covers them all with UNION ALL.
- When asked to open objects, call open_object_editor for each one and stop there.`;

function truncateText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function buildSelectionBlock(maxChars: number): string | null {
  const tab = EditorService.getActiveTab();
  const snapshot = EditorService.getActiveEditorSnapshot();
  if (!tab || !snapshot) return null;

  const { content, selectionStart, selectionEnd } = snapshot;
  const hasSelection = selectionEnd > selectionStart;
  const raw = hasSelection
    ? content.slice(selectionStart, selectionEnd)
    : content;
  if (!raw.trim()) return null;

  const truncated = truncateText(raw, maxChars);
  const scope = hasSelection ? "selection" : "entire buffer";
  const language = tab.languageId || "plaintext";
  return [
    `### Active editor (${scope}, language=${language}, tab=${tab.label})`,
    "```" + language,
    truncated,
    "```",
  ].join("\n");
}

function buildConnectionBlock(): string | null {
  const connection = AiContextHost.getConnectionContext();
  if (!connection) return null;

  if (!connection.connected) {
    return "### Connection\nNot connected.";
  }

  const lines = [
    "### Connection",
    `- Profile: ${connection.profileName ?? "(unknown)"}`,
    `- Dialect: ${connection.dialectLabel ?? connection.driverId ?? "(unknown)"}`,
  ];
  if (connection.catalog?.trim()) {
    lines.push(`- Catalog/Database: ${connection.catalog.trim()}`);
  }
  if (connection.defaultSchema?.trim()) {
    lines.push(`- Default schema: ${connection.defaultSchema.trim()}`);
  }
  return lines.join("\n");
}

function buildConnectErrorBlock(): string | null {
  const connection = AiContextHost.getConnectionContext();
  if (!connection) return null;
  const error = connection.connectError;
  if (!error) {
    return [
      "### Latest connection error",
      "None: the app has no failed connection attempt on record right now, and the Explorer shows no connection error.",
      "If the user says a connection fails or shows an error, first tell them that no connection error is present now, then ask them to try connecting again and ask once the error appears. Do not list possible causes unless they give the error text.",
    ].join("\n");
  }
  return [
    "### Latest connection error",
    `Connecting to "${error.profileName}" (${error.dialectLabel}) failed. The user sees this error in the Explorer:`,
    "```",
    truncateText(redactSecrets(error.message), LIMITS.connectErrorChars),
    "```",
    "When the user asks why a connection fails, explain this specific error: its error code, the most likely cause for this host or service, and what to do. Do not answer with a generic checklist or ask for the error text.",
  ].join("\n");
}

/**
 * Assemble the system message for an AI chat request based on settings flags.
 * Schema / history / PL/SQL deps come from the app host; selection from the editor.
 */
export async function buildAiSystemPrompt(): Promise<string> {
  const includeSchema = ConfigurationService.getValue(
    "ai.context.includeSchema",
  );
  const includeSelection = ConfigurationService.getValue(
    "ai.context.includeSelection",
  );
  const includeHistory = ConfigurationService.getValue(
    "ai.context.includeQueryHistory",
  );
  const includePlsqlDeps = ConfigurationService.getValue(
    "ai.context.includePlsqlDeps",
  );

  const sections: string[] = [BASE_SYSTEM_PROMPT];

  sections.push(
    ConfigurationService.getValue("ai.allowExecute")
      ? "### Running SQL\nEach SQL block you write has an execute button; the user clicks it and confirms. For a bare SELECT * of one table it fills that table's Data tab."
      : "### Running SQL\nThe execute button on SQL blocks is turned off in Settings → AI, so the user copies the SQL into an editor. Do not tell them to click an execute button.",
  );

  const connection = buildConnectionBlock();
  if (connection) {
    sections.push(connection);
  }

  const connectError = buildConnectErrorBlock();
  if (connectError) {
    sections.push(connectError);
  }

  const connectionMeta = AiContextHost.getConnectionContext();
  if (connectionMeta?.dialectLabel) {
    sections.push(
      `### Dialect guidance\nPrefer ${connectionMeta.dialectLabel} SQL syntax and object naming.`,
    );
  }

  if (includeSchema) {
    const schema = AiContextHost.getSchemaSummaryText(LIMITS.schemaChars);
    if (schema) {
      sections.push(`### Schema summary\n${schema}`);
    } else if (connectionMeta?.connected) {
      sections.push(
        "### Schema summary\nNo cached Explorer metadata yet. Expand schemas/tables in Explorer to enrich context.",
      );
    }
  }

  if (includeSelection) {
    const selection = buildSelectionBlock(LIMITS.selectionChars);
    if (selection) {
      sections.push(selection);
    }
  }

  if (includePlsqlDeps) {
    const plsql = await AiContextHost.getOpenPlsqlContextText(LIMITS.plsqlChars);
    if (plsql) {
      sections.push(plsql);
    }
  }

  if (includeHistory) {
    const history = AiContextHost.getRecentQueryHistoryText(
      LIMITS.historyChars,
      LIMITS.historyEntries,
    );
    if (history) {
      sections.push(`### Recent query history\n${history}`);
    }
  }

  return truncateText(sections.join("\n\n"), LIMITS.totalChars);
}

/** Test helper: which context sections would be included for current flags. */
export function getAiContextFlags() {
  return {
    includeSchema: ConfigurationService.getValue("ai.context.includeSchema"),
    includeSelection: ConfigurationService.getValue(
      "ai.context.includeSelection",
    ),
    includeQueryHistory: ConfigurationService.getValue(
      "ai.context.includeQueryHistory",
    ),
    includePlsqlDeps: ConfigurationService.getValue(
      "ai.context.includePlsqlDeps",
    ),
  };
}
