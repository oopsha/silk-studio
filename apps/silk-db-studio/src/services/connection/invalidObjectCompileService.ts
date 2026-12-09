import type { ConnectionCompileResult, MetadataObject } from "@silk-studio/db-protocol";
import { ConfigurationService } from "@silk-studio/workbench/platform/configuration/configurationService.ts";
import { tKey } from "@silk-studio/workbench/platform/i18n/activeLocale.ts";
import { I18nService } from "@silk-studio/workbench/platform/i18n/i18nService.ts";
import type { MessageKey } from "@silk-studio/workbench/platform/i18n/translate.ts";
import { ConfirmDialogService } from "@silk-studio/workbench/services/dialog/confirmDialogService.ts";
import { AppNotificationService } from "@silk-studio/workbench/services/notifications/appNotificationService.ts";
import { bridgeCompileObject } from "./connectionCompileBridge";
import { ConnectionTreeService } from "./connectionTreeService";

/** Kinds Oracle can recompile with `ALTER … COMPILE` (see the jdbc-agent's `compileObject`). */
const RECOMPILABLE_KINDS = new Set<MetadataObject["kind"]>([
  "view",
  "procedure",
  "function",
  "package",
  "trigger",
  "type",
  "synonym",
]);

/** "Recompile all" passes: dependents may only compile once what they reference is valid. */
const MAX_RECOMPILE_PASSES = 5;

/** Compile errors listed in the result dialog for one object. */
const DIALOG_ERROR_LIMIT = 20;

export function canRecompileObject(object: MetadataObject): boolean {
  return RECOMPILABLE_KINDS.has(object.kind);
}

/** Oracle object type → localized label, e.g. `PACKAGE BODY` → "패키지 바디". */
export function invalidTypeLabel(type: string): string {
  const key = `app.explorer.invalidObjectType.${type}`;
  const label = I18nService.t(key as MessageKey);
  return label === key ? type : label;
}

function assertWritable(): void {
  if (ConfigurationService.getValue("database.readOnly")) {
    throw new Error(tKey("app.explorer.stubReadOnly"));
  }
}

function isValid(result: ConnectionCompileResult): boolean {
  return result.objectStatus === "VALID" && result.success;
}

function compileErrorLines(result: ConnectionCompileResult): string[] {
  const errors = result.errors.filter((error) => error.attribute !== "WARNING");
  const lines = errors
    .slice(0, DIALOG_ERROR_LIMIT)
    .map(
      (error) =>
        `${error.type ? `${invalidTypeLabel(error.type)} ` : ""}${error.line}:${error.column}  ${error.message.trim()}`,
    );
  if (errors.length > DIALOG_ERROR_LIMIT) {
    lines.push(
      tKey("app.explorer.recompileMoreErrors").replace(
        "{count}",
        String(errors.length - DIALOG_ERROR_LIMIT),
      ),
    );
  }
  return lines;
}

/**
 * Compiles one object (a package's spec and body together), then updates just that object and
 * the objects referencing it in the Explorer tree — no schema reload. Falls back to a schema
 * refresh when the agent did not report the affected objects.
 */
async function compileAndApply(
  profileId: string,
  schemaName: string,
  object: MetadataObject,
  catalogName?: string | null,
): Promise<ConnectionCompileResult> {
  const result = await bridgeCompileObject(
    profileId,
    schemaName,
    object.name,
    object.kind,
    undefined,
    catalogName ?? undefined,
  );
  if (result.affectedObjects) {
    ConnectionTreeService.applyObjectValidity(
      profileId,
      schemaName,
      result.affectedObjects,
      catalogName ?? undefined,
    );
  } else {
    await ConnectionTreeService.invalidateAndRefreshSchema(
      profileId,
      schemaName,
      catalogName ?? undefined,
    );
  }
  return result;
}

/**
 * After compiling `object` (one or more compile calls — a package's spec and body), reflects the
 * new validity in the Explorer: patches just the affected rows when the agent reported them and
 * the object is already listed; otherwise (new object, older agent) reloads the schema like
 * before. A schema that isn't loaded in the tree needs nothing.
 */
export async function applyCompileResultsToTree(
  profileId: string,
  schemaName: string,
  object: Pick<MetadataObject, "name" | "kind">,
  results: readonly ConnectionCompileResult[],
  catalogName?: string | null,
): Promise<void> {
  const schema = ConnectionTreeService.findSchema(profileId, schemaName, catalogName ?? undefined);
  if (!schema || schema.status !== "loaded") return;
  const listed = schema.groups.some((group) =>
    group.objects.some((item) => item.kind === object.kind && item.name === object.name),
  );
  if (listed && results.length > 0 && results.every((result) => result.affectedObjects)) {
    const affected = new Map<string, MetadataObject>();
    for (const result of results) {
      for (const item of result.affectedObjects ?? []) affected.set(`${item.kind}:${item.name}`, item);
    }
    ConnectionTreeService.applyObjectValidity(
      profileId,
      schemaName,
      [...affected.values()],
      catalogName ?? undefined,
    );
    return;
  }
  await ConnectionTreeService.invalidateAndRefreshSchema(
    profileId,
    schemaName,
    catalogName ?? undefined,
  );
}

/**
 * Result dialog shared by Explorer "Recompile" and the PL/SQL editors' Save: success, or the
 * object is still INVALID with its compile errors, plus referencing objects still invalid.
 * `results` may hold several compiles of the same object (a package's spec and body).
 */
export function showCompileResultDialog(
  object: Pick<MetadataObject, "name" | "kind">,
  results: readonly ConnectionCompileResult[],
): void {
  const lines: string[] = [];
  if (results.length > 0 && results.every(isValid)) {
    lines.push(tKey("app.explorer.recompileSucceeded").replace("{name}", object.name));
  } else {
    lines.push(tKey("app.explorer.recompileStillInvalid").replace("{name}", object.name));
    const errors = results.flatMap(compileErrorLines);
    if (errors.length > 0) lines.push("", ...errors);
  }
  const otherInvalid = new Set(
    results
      .flatMap((result) => result.affectedObjects ?? [])
      .filter(
        (affected) =>
          affected.invalid && !(affected.name === object.name && affected.kind === object.kind),
      )
      .map((affected) => affected.name),
  );
  if (otherInvalid.size > 0) {
    lines.push(
      "",
      tKey("app.explorer.recompileDependentsInvalid"),
      ...[...otherInvalid].map((name) => `- ${name}`),
    );
  }
  showResultDialog(lines.join("\n"));
}

function showResultDialog(message: string): void {
  void ConfirmDialogService.confirm({
    title: tKey("app.explorer.recompileResultTitle"),
    message,
    confirmLabel: tKey("common.ok"),
    hideCancel: true,
  });
}

/** Explorer "Recompile" on one invalid object; the result (and errors) opens in a dialog. */
export async function recompileInvalidObject(
  profileId: string,
  schemaName: string,
  object: MetadataObject,
  catalogName?: string | null,
): Promise<void> {
  assertWritable();
  AppNotificationService.show(
    tKey("app.explorer.recompileRunning").replace("{name}", object.name),
    "info",
  );
  const result = await compileAndApply(profileId, schemaName, object, catalogName);
  showCompileResultDialog(object, [result]);
}

/**
 * Explorer "Recompile all" on the "Invalid objects" node: compiles every object, then retries
 * the ones still invalid while each pass fixes at least one (an object can only compile once the
 * objects it depends on are valid). Each compile updates the tree as it goes; a summary of what
 * is still invalid (with each object's first errors) opens in a dialog.
 */
export async function recompileInvalidObjects(
  profileId: string,
  schemaName: string,
  objects: readonly MetadataObject[],
  catalogName?: string | null,
): Promise<void> {
  assertWritable();
  let remaining = objects.filter(canRecompileObject);
  const total = remaining.length;
  AppNotificationService.show(
    tKey("app.explorer.recompileAllRunning").replace("{total}", String(total)),
    "info",
  );
  const lastResults = new Map<MetadataObject, ConnectionCompileResult | Error>();
  for (let pass = 0; pass < MAX_RECOMPILE_PASSES && remaining.length > 0; pass += 1) {
    const stillInvalid: MetadataObject[] = [];
    for (const object of remaining) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one shared JDBC session; run in order.
        const result = await compileAndApply(profileId, schemaName, object, catalogName);
        lastResults.set(object, result);
        if (!isValid(result)) stillInvalid.push(object);
      } catch (error) {
        lastResults.set(object, error instanceof Error ? error : new Error(String(error)));
        stillInvalid.push(object);
      }
    }
    const progressed = stillInvalid.length < remaining.length;
    remaining = stillInvalid;
    if (!progressed) break;
  }

  const lines = [
    tKey("app.explorer.recompileAllDone")
      .replace("{fixed}", String(total - remaining.length))
      .replace("{total}", String(total))
      .replace("{remaining}", String(remaining.length)),
  ];
  for (const object of remaining) {
    const last = lastResults.get(object);
    lines.push("", `■ ${object.name}`);
    if (last instanceof Error) {
      lines.push(last.message);
    } else if (last) {
      lines.push(...compileErrorLines(last).slice(0, 3));
    }
  }
  showResultDialog(lines.join("\n"));
}
