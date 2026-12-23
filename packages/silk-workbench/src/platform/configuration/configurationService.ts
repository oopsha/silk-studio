import { onSystemColorSchemeChange } from "@silk-studio/ui/platform/colorTheme.ts";
import {
  CONFIGURATION_DEFAULTS,
  type ConfigurationKey,
  type WorkbenchConfiguration,
} from "./configurationDefaults";
import { applyWorkbenchConfiguration } from "./applyConfiguration";
import { COLOR_THEMES } from "./colorThemes";
import { loadConfiguration, saveConfiguration, syncConfigurationFile } from "./configurationStorage";
import {
  getAiModelReplacement,
  resolveAiModelForProvider,
} from "../../services/settings/aiSettingsConstants";
import { detectDefaultLocale, isLocaleId } from "../i18n/locale";

type ConfigurationChangeListener = () => void;

class ConfigurationServiceImpl {
  private values: WorkbenchConfiguration = { ...CONFIGURATION_DEFAULTS };
  private readonly listeners = new Set<ConfigurationChangeListener>();
  private replacedAiModel: { from: string; to: string } | null = null;

  constructor() {
    this.restoreFromStorage();
    applyWorkbenchConfiguration(this.values);
    // Desktop app: the configuration file is the source of truth.
    syncConfigurationFile((stored) => {
      this.values = this.mergeAndValidate(stored);
      applyWorkbenchConfiguration(this.values);
      // Store the replacement so the user is told about it only once.
      if (this.replacedAiModel) saveConfiguration(this.values);
      this.fireDidChange();
    });
    // "system" resolves at apply-time (see applyWorkbenchConfiguration), so an OS-level flip
    // while the app is running needs its own trigger — the stored `workbench.colorTheme` value
    // itself never changes, only what it resolves to.
    onSystemColorSchemeChange(() => {
      if (this.values["workbench.colorTheme"] !== "system") return;
      // React subscribers need a new snapshot even though the saved preference
      // remains "system"; its effective appearance has changed.
      this.values = { ...this.values };
      applyWorkbenchConfiguration(this.values);
      this.fireDidChange();
    });
  }

  getValue<K extends ConfigurationKey>(
    key: K,
  ): WorkbenchConfiguration[K] {
    return this.values[key];
  }

  getAll(): Readonly<WorkbenchConfiguration> {
    return this.values;
  }

  /** Set when the saved AI model was shut down and replaced while loading the settings. */
  getReplacedAiModel(): { from: string; to: string } | null {
    return this.replacedAiModel;
  }

  /** Full settings export payload — safe to write to disk as-is (no secrets live here). */
  exportAll(): { formatVersion: 1; exportedAt: string; settings: WorkbenchConfiguration } {
    return {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      settings: this.values,
    };
  }

  /**
   * Replaces current settings with `data` (expected to be a `WorkbenchConfiguration`-shaped
   * object, e.g. from an imported export file). Every individual key is defended by
   * `mergeAndValidate` — this only guards the top-level shape. Returns `false` (no-op) if
   * `data` isn't an object at all.
   */
  importAll(data: unknown): boolean {
    if (!data || typeof data !== "object") return false;
    this.values = this.mergeAndValidate(data as Partial<WorkbenchConfiguration>);
    applyWorkbenchConfiguration(this.values);
    saveConfiguration(this.values);
    this.fireDidChange();
    return true;
  }

  updateValue<K extends ConfigurationKey>(
    key: K,
    value: WorkbenchConfiguration[K],
  ): void {
    if (this.values[key] === value) return;
    this.values = { ...this.values, [key]: value };
    applyWorkbenchConfiguration(this.values);
    saveConfiguration(this.values);
    this.fireDidChange();
  }

  onDidChange(listener: ConfigurationChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private restoreFromStorage(): void {
    this.values = this.mergeAndValidate(loadConfiguration() ?? undefined);
  }

  /**
   * Merges `stored` (a possibly-partial, possibly-untrusted `WorkbenchConfiguration`) over
   * `CONFIGURATION_DEFAULTS`, validating/clamping every key. Shared by `restoreFromStorage`
   * (reading from localStorage) and `importAll` (reading from an imported export file) — both
   * inputs are equally untrusted, so both need the same defensive merge.
   */
  private mergeAndValidate(
    stored: Partial<WorkbenchConfiguration> | null | undefined,
  ): WorkbenchConfiguration {
    this.replacedAiModel = null;
    if (!stored) {
      return {
        ...CONFIGURATION_DEFAULTS,
        "workbench.locale": detectDefaultLocale(),
      };
    }

    const values: WorkbenchConfiguration = { ...CONFIGURATION_DEFAULTS };
    for (const key of Object.keys(CONFIGURATION_DEFAULTS) as ConfigurationKey[]) {
      if (stored[key] !== undefined) {
        (values as WorkbenchConfiguration)[key] = stored[key] as never;
      }
    }

    if (stored["workbench.locale"] === undefined) {
      values["workbench.locale"] = detectDefaultLocale();
    } else if (!isLocaleId(values["workbench.locale"])) {
      values["workbench.locale"] = detectDefaultLocale();
    }

    if (
      !COLOR_THEMES.some((theme) => theme.id === values["workbench.colorTheme"])
    ) {
      values["workbench.colorTheme"] = CONFIGURATION_DEFAULTS["workbench.colorTheme"];
    }

    values["editor.fontSize"] = clampNumber(
      values["editor.fontSize"],
      10,
      24,
      CONFIGURATION_DEFAULTS["editor.fontSize"],
    );
    const configuredFontFamily =
      typeof values["editor.fontFamily"] === "string"
        ? values["editor.fontFamily"].trim().slice(0, 500)
        : "";
    values["editor.fontFamily"] =
      configuredFontFamily || CONFIGURATION_DEFAULTS["editor.fontFamily"];
    values["editor.tabSize"] = clampNumber(
      values["editor.tabSize"],
      2,
      8,
      CONFIGURATION_DEFAULTS["editor.tabSize"],
    );
    values["queryResult.rowHeight"] = clampNumber(
      values["queryResult.rowHeight"],
      22,
      48,
      CONFIGURATION_DEFAULTS["queryResult.rowHeight"],
    );
    values["queryResult.fontSize"] = clampNumber(
      values["queryResult.fontSize"],
      10,
      16,
      CONFIGURATION_DEFAULTS["queryResult.fontSize"],
    );
    values["queryResult.maxRows"] = clampNumber(
      values["queryResult.maxRows"],
      1,
      5000,
      CONFIGURATION_DEFAULTS["queryResult.maxRows"],
    );
    if (values["queryResult.pagingMode"] !== "page" && values["queryResult.pagingMode"] !== "scroll") {
      values["queryResult.pagingMode"] = CONFIGURATION_DEFAULTS["queryResult.pagingMode"];
    }
    if (typeof values["queryResult.nullDisplay"] !== "string") {
      values["queryResult.nullDisplay"] =
        CONFIGURATION_DEFAULTS["queryResult.nullDisplay"];
    } else {
      values["queryResult.nullDisplay"] =
        values["queryResult.nullDisplay"].slice(0, 32);
    }
    if (typeof values["queryResult.filterEnabled"] !== "boolean") {
      values["queryResult.filterEnabled"] =
        CONFIGURATION_DEFAULTS["queryResult.filterEnabled"];
    }
    if (!["never", "always", "multiline"].includes(values["editor.find.autoFindInSelection"])) {
      values["editor.find.autoFindInSelection"] =
        CONFIGURATION_DEFAULTS["editor.find.autoFindInSelection"];
    }
    if (typeof values["queryResult.pinAnimation"] !== "boolean") {
      values["queryResult.pinAnimation"] =
        CONFIGURATION_DEFAULTS["queryResult.pinAnimation"];
    }
    values["database.queryTimeoutSec"] = clampNumber(
      values["database.queryTimeoutSec"],
      0,
      3600,
      CONFIGURATION_DEFAULTS["database.queryTimeoutSec"],
    );
    if (typeof values["database.autoCommit"] !== "boolean") {
      values["database.autoCommit"] =
        CONFIGURATION_DEFAULTS["database.autoCommit"];
    }
    values["database.importSqlPreviewMaxRows"] = clampNumber(
      values["database.importSqlPreviewMaxRows"], 0, 10000,
      CONFIGURATION_DEFAULTS["database.importSqlPreviewMaxRows"],
    );
    if (typeof values["database.readOnly"] !== "boolean") {
      values["database.readOnly"] =
        CONFIGURATION_DEFAULTS["database.readOnly"];
    }
    if (typeof values["database.explorer.preloadDefaultSchema"] !== "boolean") {
      values["database.explorer.preloadDefaultSchema"] =
        CONFIGURATION_DEFAULTS["database.explorer.preloadDefaultSchema"];
    }
    if (typeof values["database.explorer.showObjectDescriptions"] !== "boolean") {
      values["database.explorer.showObjectDescriptions"] =
        CONFIGURATION_DEFAULTS["database.explorer.showObjectDescriptions"];
    }
    if (typeof values["experimental.sqliteComments.enabled"] !== "boolean") {
      values["experimental.sqliteComments.enabled"] =
        CONFIGURATION_DEFAULTS["experimental.sqliteComments.enabled"];
    }
    if (typeof values["sql.parameters.anonymousEnabled"] !== "boolean") {
      values["sql.parameters.anonymousEnabled"] =
        CONFIGURATION_DEFAULTS["sql.parameters.anonymousEnabled"];
    }
    if (typeof values["sql.parameters.namedEnabled"] !== "boolean") {
      values["sql.parameters.namedEnabled"] =
        CONFIGURATION_DEFAULTS["sql.parameters.namedEnabled"];
    }
    if (typeof values["sql.parameters.namedPrefix"] !== "string") {
      values["sql.parameters.namedPrefix"] =
        CONFIGURATION_DEFAULTS["sql.parameters.namedPrefix"];
    } else {
      values["sql.parameters.namedPrefix"] = values[
        "sql.parameters.namedPrefix"
      ].slice(0, 4);
    }
    if (typeof values["sql.parameters.mybatisEnabled"] !== "boolean") {
      values["sql.parameters.mybatisEnabled"] =
        CONFIGURATION_DEFAULTS["sql.parameters.mybatisEnabled"];
    }
    if (typeof values["ai.enabled"] !== "boolean") {
      values["ai.enabled"] = CONFIGURATION_DEFAULTS["ai.enabled"];
    }
    if (
      values["ai.provider"] !== "gemini" &&
      values["ai.provider"] !== "openai" &&
      values["ai.provider"] !== "anthropic" &&
      values["ai.provider"] !== "custom"
    ) {
      values["ai.provider"] = CONFIGURATION_DEFAULTS["ai.provider"];
    }
    if (typeof values["ai.model"] !== "string") {
      values["ai.model"] = CONFIGURATION_DEFAULTS["ai.model"];
    } else {
      const savedModel = values["ai.model"].slice(0, 128);
      values["ai.model"] = resolveAiModelForProvider(
        values["ai.provider"],
        savedModel,
      );
      if (getAiModelReplacement(values["ai.provider"], savedModel)) {
        this.replacedAiModel = { from: savedModel, to: values["ai.model"] };
      }
    }
    if (typeof values["ai.customBaseUrl"] !== "string") {
      values["ai.customBaseUrl"] =
        CONFIGURATION_DEFAULTS["ai.customBaseUrl"];
    } else {
      values["ai.customBaseUrl"] = values["ai.customBaseUrl"].slice(
        0,
        512,
      );
    }
    if (typeof values["ai.context.includeSchema"] !== "boolean") {
      values["ai.context.includeSchema"] =
        CONFIGURATION_DEFAULTS["ai.context.includeSchema"];
    }
    if (typeof values["ai.context.includeSelection"] !== "boolean") {
      values["ai.context.includeSelection"] =
        CONFIGURATION_DEFAULTS["ai.context.includeSelection"];
    }
    if (typeof values["ai.context.includeQueryHistory"] !== "boolean") {
      values["ai.context.includeQueryHistory"] =
        CONFIGURATION_DEFAULTS["ai.context.includeQueryHistory"];
    }
    if (typeof values["ai.context.includePlsqlDeps"] !== "boolean") {
      values["ai.context.includePlsqlDeps"] =
        CONFIGURATION_DEFAULTS["ai.context.includePlsqlDeps"];
    }
    if (typeof values["ai.allowExecute"] !== "boolean") {
      values["ai.allowExecute"] =
        CONFIGURATION_DEFAULTS["ai.allowExecute"];
    }
    if (typeof values["ai.debug.dumpHttp"] !== "boolean") {
      values["ai.debug.dumpHttp"] =
        CONFIGURATION_DEFAULTS["ai.debug.dumpHttp"];
    }

    return values;
  }

  private fireDidChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function clampNumber(
  value: number,
  min: number,
  max: number,
  fallback: number,
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export const ConfigurationService = new ConfigurationServiceImpl();
