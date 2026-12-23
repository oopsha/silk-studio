import {
  configureAiContextHost,
  type AiConnectionContext,
} from "@silk-studio/workbench/services/ai/aiContextHost.ts";
import { ConnectionService } from "../connection/connectionService";
import { ConnectionTreeService } from "../connection/connectionTreeService";
import {
  effectiveDefaultSchema,
  getConnectionDriver,
} from "../connection/connectionTypes";
import { EditorConnectionBindingService } from "../connection/editorConnectionBindingService";
import { QueryHistoryService } from "../query/queryHistoryService";

import { getExplorerSchemas } from "../connection/useConnectionTree";
import { buildOpenPlsqlContextText } from "./aiPlsqlContextService";

const MAX_SCHEMAS = 30;
const MAX_OBJECTS_PER_GROUP = 40;
const NAMED_GROUPS: ReadonlySet<string> = new Set([
  "tables",
  "views",
  "procedures",
  "functions",
  "packages",
]);

function truncate(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function resolveAiContextProfile() {
  const bindingId =
    EditorConnectionBindingService.getActiveBinding().profileId?.trim() || null;
  if (bindingId) {
    const bound = ConnectionService.getProfile(bindingId);
    if (bound && ConnectionService.isConnected(bindingId)) {
      return bound;
    }
  }
  return ConnectionService.getConnectedProfile();
}

function buildSchemaSummaryText(maxChars: number): string | null {
  const connected = resolveAiContextProfile();
  if (!connected) return null;

  const cache = ConnectionTreeService.getCache(connected.id);
  const explorerSchemas = getExplorerSchemas(cache);
  if (cache.status === "idle" && explorerSchemas.length === 0) {
    return null;
  }

  const lines: string[] = [];
  if (cache.status === "error" && cache.errorMessage) {
    lines.push(`Explorer metadata error: ${cache.errorMessage}`);
  }
  if (cache.currentCatalog) {
    lines.push(`Current database: ${cache.currentCatalog}`);
  }

  const defaultSchema = effectiveDefaultSchema(connected).trim().toLowerCase();
  const schemas = [...explorerSchemas].sort((a, b) => {
    const aDefault = defaultSchema && a.name.toLowerCase() === defaultSchema ? 0 : 1;
    const bDefault = defaultSchema && b.name.toLowerCase() === defaultSchema ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    return a.name.localeCompare(b.name);
  });

  const listed = schemas.slice(0, MAX_SCHEMAS);
  for (const schema of listed) {
    const marker =
      defaultSchema && schema.name.toLowerCase() === defaultSchema
        ? " (default)"
        : "";
    lines.push(`Schema ${schema.name}${marker} [${schema.status}]`);

    if (schema.status !== "loaded" || schema.groups.length === 0) {
      continue;
    }

    for (const group of schema.groups) {
      if (group.objects.length === 0) continue;
      // A cut-off list only costs tokens: the assistant searches by name or comment instead.
      const names =
        NAMED_GROUPS.has(group.id) && group.objects.length <= MAX_OBJECTS_PER_GROUP
          ? group.objects.map((object) => object.name).join(", ")
          : `${group.objects.length} (not listed; use search_objects)`;
      lines.push(`  ${group.id}: ${names}`);
    }
  }

  if (schemas.length > MAX_SCHEMAS) {
    lines.push(`… ${schemas.length - MAX_SCHEMAS} more schemas omitted`);
  }

  if (lines.length === 0) return null;
  return truncate(lines.join("\n"), maxChars);
}

function buildQueryHistoryText(
  maxChars: number,
  maxEntries: number,
): string | null {
  const entries = QueryHistoryService.getEntries().slice(0, maxEntries);
  if (entries.length === 0) return null;

  const blocks: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const sql = truncate(entry.sql.replace(/\s+/g, " "), 500);
    const header = `- [${entry.status}] ${entry.summary || "(no summary)"}`;
    const block = `${header}\n  ${sql}`;
    if (used + block.length + 1 > maxChars) break;
    blocks.push(block);
    used += block.length + 1;
  }

  return blocks.length > 0 ? blocks.join("\n") : null;
}

function describeConnectError(): AiConnectionContext["connectError"] {
  const failure = ConnectionService.getConnectError();
  if (!failure) return undefined;
  return {
    profileName: failure.profile.name,
    dialectLabel: getConnectionDriver(failure.profile.driverId).label,
    message: failure.message.replace("__SILK_CONNECTION_LOST__", "").trim(),
  };
}

/** Wire DB Studio connection / Explorer / history / PL/SQL into the workbench AI context host. */
export function configureDbStudioAiContextHost(): void {
  configureAiContextHost({
    getConnectionContext: () => {
      const profile = resolveAiContextProfile();
      if (!profile) {
        return { connected: false, connectError: describeConnectError() };
      }
      const driver = getConnectionDriver(profile.driverId);
      return {
        connected: ConnectionService.isConnected(profile.id),
        profileName: profile.name,
        driverId: profile.driverId,
        dialectLabel: driver.label,
        catalog: profile.catalog,
        defaultSchema: effectiveDefaultSchema(profile),
        connectError: describeConnectError(),
      };
    },
    getSchemaSummaryText: buildSchemaSummaryText,
    getRecentQueryHistoryText: buildQueryHistoryText,
    getOpenPlsqlContextText: async (maxChars) => {
      const profile = resolveAiContextProfile();
      return buildOpenPlsqlContextText(profile?.id, maxChars);
    },
  });
}
