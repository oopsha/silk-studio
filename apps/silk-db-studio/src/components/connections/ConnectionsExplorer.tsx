import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { I18nService } from "@silk-studio/workbench/platform/i18n/i18nService.ts";
import { CommandService } from "@silk-studio/workbench/platform/commands/commandService.ts";
import { useConfiguration } from "@silk-studio/workbench/platform/configuration/useConfiguration.ts";
import { EditorService } from "@silk-studio/editor/services/editor/editorServiceFacade.ts";
import type {
  MetadataGroupId,
  MetadataObject,
  MetadataObjectKind,
} from "@silk-studio/db-protocol";
import { ConfirmDialogService } from "../../services/ui/confirmDialogService";
import { ConnectionEditorService } from "../../services/connection/connectionEditorService";
import { ConnectionService } from "../../services/connection/connectionService";
import { ConnectionTreeService } from "../../services/connection/connectionTreeService";
import { EditorConnectionBindingService } from "../../services/connection/editorConnectionBindingService";
import { monacoLanguageIdForProfile } from "../../services/sql/sqlDialect";
import {
  filterCatalogTree,
  filterSchemaTree,
  type FilteredSchemaView,
} from "../../services/connection/connectionTreeFilter";
import {
  buildCatalogMenuItems,
  buildConnectionsMenuItems,
  buildGroupMenuItems,
  buildInvalidObjectsGroupMenuItems,
  buildObjectMenuItems,
  buildProfileMenuItems,
  buildSchemaMenuItems,
  defaultObjectAction,
  EXPLORER_COMMANDS,
  formatQualifiedName,
  type ExplorerMenuItem,
  type ExplorerMenuOptions,
  type ExplorerObjectRef,
} from "../../services/connection/explorerObjectActions";
import { ExplorerUiService } from "../../services/connection/explorerUiService";
import { invalidTypeLabel } from "../../services/connection/invalidObjectCompileService";
import { formatErrorMessage } from "../../services/formatErrorMessage";
import {
  getMetadataGroupDefinition,
  sortMetadataGroups,
} from "../../services/connection/metadataGroups";
import { useConnectionState } from "../../services/connection/useConnectionState";
import { useConnectionTree } from "../../services/connection/useConnectionTree";
import type { ConnectionProfile } from "../../services/connection/connectionTypes";
import {
  driverIconName,
  effectiveDefaultSchema,
  getConnectionDriver,
} from "../../services/connection/connectionTypes";
import ContextMenu from "../common/ContextMenu";
import { formatChatReference } from "../../services/dnd/chatDrop";
import {
  beginExplorerObjectPointerDrag,
  shouldSuppressExplorerObjectClick,
} from "../../services/dnd/explorerObjectDrag";
import {
  beginProfileReorderDrag,
  shouldSuppressProfileReorderClick,
  SILK_PROFILE_ROW_ATTR,
} from "../../services/dnd/profileReorderDrag";
import "./ConnectionsExplorer.css";
import { commitConnection, confirmDiscardPending, rollbackConnection } from "../../services/connection/connectionTransactionService";
import { usePendingConnectionIds } from "../../services/connection/usePendingConnectionIds";


type ExpandedMap = Record<string, boolean>;

type SelectedObjectKey = string;

type ContextMenuState = {
  x: number;
  y: number;
  items: ExplorerMenuItem[];
  payload: unknown;
};

function objectIcon(kind: MetadataObjectKind): string {
  switch (kind) {
    case "view":
      return "symbol-interface";
    case "procedure":
      return "symbol-method";
    case "function":
      return "symbol-function";
    case "package":
      return "package";
    case "index":
      return "symbol-key";
    case "sequence":
      return "symbol-numeric";
    case "synonym":
      return "references";
    case "trigger":
      return "zap";
    case "type":
      return "symbol-structure";
    default:
      return "table";
  }
}

function objectSelectionKey(
  profileId: string,
  schemaName: string,
  objectName: string,
): SelectedObjectKey {
  return `${profileId}::${schemaName}::${objectName}`;
}

/** Pseudo group id of the Oracle "Invalid objects" node (not a jdbc-agent `MetadataGroupId`). */
const INVALID_OBJECTS_GROUP_ID = "invalidObjects";
type ExplorerGroupId = MetadataGroupId | typeof INVALID_OBJECTS_GROUP_ID;

/** Row tooltip: qualified name, comment, and — for invalid objects — status and compile errors. */
function objectRowTitle(schemaName: string, item: MetadataObject): string {
  const qualified = formatQualifiedName(schemaName, item.name);
  const lines = [item.comment ? `${qualified} — ${item.comment}` : qualified];
  if (item.invalid) {
    const types = item.invalidTypes?.map(invalidTypeLabel).join(", ");
    lines.push(
      `${I18nService.t("app.explorer.invalidObjectTooltip")}${types ? ` (${types})` : ""}`,
    );
    for (const error of item.invalidErrors ?? []) lines.push(error);
  }
  return lines.join("\n");
}

function treeGroupSelectionKey(
  kind: "catalog" | "schema" | "object-group",
  profileId: string,
  name: string,
  catalogName?: string,
): SelectedObjectKey {
  return `${kind}::${profileId}::${catalogName ?? ""}::${name}`;
}

function ExplorerRowAction({
  item,
  icon,
  onClick,
}: {
  item: ExplorerMenuItem;
  icon: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="connections-explorer__icon-button"
      title={item.label}
      aria-label={item.label}
      disabled={!item.enabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <Codicon name={icon} />
    </button>
  );
}

/** Only commands whose target is the object row itself belong in its hover actions. */
function objectHoverMenuItems(
  kind: MetadataObjectKind,
  options: ExplorerMenuOptions,
  invalid = false,
): ExplorerMenuItem[] {
  const allowedIds =
    kind === "table" || kind === "view"
      ? [
          "openObjectEditor",
          "openObjectData",
          "copyName",
          kind === "table" ? "duplicateTable" : "duplicateSqlObject",
          "renameObject",
          "dropObject",
        ]
      : [
          "viewDdl",
          "copyName",
          "duplicateSqlObject",
          "renameObject",
          "dropObject",
        ];
  // Invalid objects lead with "Recompile" (only present in the menu when `invalid`).
  return buildObjectMenuItems(kind, options, invalid).filter((item) =>
    item.id === "recompileObject" || allowedIds.includes(item.id),
  );
}

function objectHoverIcon(id: string): string {
  switch (id) {
    case "openObjectEditor":
      // Routines already use the DDL document glyph for "속성 열기". Relations use the
      // same glyph so the common label has one visual meaning throughout the explorer.
      return "file-code";
    case "openObjectData":
      return "table";
    case "viewDdl":
      return "file-code";
    case "copyName":
      return "copy";
    case "duplicateTable":
    case "duplicateSqlObject":
      return "clone";
    case "renameObject":
      return "rename";
    case "dropObject":
      return "trash";
    case "recompileObject":
      return "debug-restart";
    default:
      return "ellipsis";
  }
}

function groupHoverIcon(id: string): string {
  // A group row may offer more than one way to create its object (for example, table
  // editor and SQL). Keep the creation glyph for the usual flow; the SQL alternative needs
  // its own glyph because the table group exposes both side by side.
  if (id === "recompileInvalidObjects") return "debug-restart";
  return id === "newTableSql" ? "edit-code" : "add";
}

function ProfileTree({
  profile,
  isConnected,
  isConnecting,
  hasPendingTransaction,
  hasConnectedProfiles,
  isActive,
  filter,
  selectedKey,
  onSelectObject,
  onOpenContextMenu,
  onFlash,
  menuOptions,
}: {
  profile: ConnectionProfile;
  isConnected: boolean;
  isConnecting: boolean;
  hasPendingTransaction: boolean;
  hasConnectedProfiles: boolean;
  isActive: boolean;
  filter: string;
  selectedKey: SelectedObjectKey | null;
  onSelectObject: (key: SelectedObjectKey | null) => void;
  onOpenContextMenu: (state: ContextMenuState) => void;
  onFlash: (message: string) => void;
  menuOptions: ExplorerMenuOptions;
}) {
  const { t } = useI18n();
  const configuration = useConfiguration();
  const showObjectDescriptions =
    configuration["database.explorer.showObjectDescriptions"];
  const tree = useConnectionTree(isConnected ? profile.id : null);
  const [expanded, setExpanded] = useState<ExpandedMap>({});
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [profileMenu, setProfileMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const filterActive = filter.trim().length > 0;
  /** Object keys with an open flow currently in flight — see `handleObjectAction`. */
  const pendingActionKeysRef = useRef<Set<SelectedObjectKey>>(new Set());

  useEffect(() => {
    if (!isConnected) {
      setExpanded({});
      setLocalError(null);
    }
  }, [isConnected]);

  useEffect(() => {
    let lastCollapse = ExplorerUiService.getCollapseGeneration();
    return ExplorerUiService.onDidChange(() => {
      const collapseGen = ExplorerUiService.getCollapseGeneration();
      if (collapseGen !== lastCollapse) {
        lastCollapse = collapseGen;
        setExpanded({});
      }

      const expand = ExplorerUiService.getExpandRequest();
      if (expand && expand.profileId === profile.id && isConnected) {
        const schemaKey = expand.catalogName
          ? `schema:${profile.id}:${expand.catalogName}:${expand.schemaName}`
          : `schema:${profile.id}:${expand.schemaName}`;
        setExpanded({
          [`profile:${profile.id}`]: true,
          ...(expand.catalogName
            ? { [`catalog:${profile.id}:${expand.catalogName}`]: true }
            : {}),
          [schemaKey]: true,
        });
        ExplorerUiService.clearExpandRequest();
      }
    });
  }, [profile.id, isConnected]);

  function toggle(key: string, defaultValue = false) {
    setExpanded((current) => ({
      ...current,
      [key]: !(current[key] ?? defaultValue),
    }));
  }

  function setExpandedValue(key: string, value: boolean) {
    setExpanded((current) => ({
      ...current,
      [key]: value,
    }));
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setLocalError(null);
    try {
      await action();
    } catch (error) {
      setLocalError(formatErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const useCatalogs = tree.catalogs.length > 0;
  const filteredSchemas = useMemo(
    () => filterSchemaTree(tree.schemas, filter),
    [tree.schemas, filter],
  );
  const filteredCatalogs = useMemo(
    () => filterCatalogTree(tree.catalogs, filter),
    [tree.catalogs, filter],
  );
  // `main` is SQLite's mandatory alias for the one database file initially connected.
  // It does not help navigation until another file has been ATTACHed, at which point every
  // database alias must remain visible to disambiguate object ownership.
  const flattenSingleSqliteMain =
    profile.driverId === "sqlite" &&
    tree.catalogs.length === 0 &&
    tree.schemas.length === 1 &&
    tree.schemas[0].name.toLowerCase() === "main";

  useEffect(() => {
    const main = flattenSingleSqliteMain ? tree.schemas[0] : undefined;
    if (!main || main.status !== "idle") return;
    void ConnectionTreeService.loadSchemaObjects(profile.id, main.name).catch((error) => {
      setLocalError(formatErrorMessage(error));
    });
  }, [flattenSingleSqliteMain, tree.schemas, profile.id]);

  async function refreshSchema(schemaName: string, catalogName?: string) {
    await run(async () => {
      await ConnectionTreeService.refreshSchemaObjects(
        profile.id,
        schemaName,
        catalogName,
      );
      onFlash(
        catalogName
          ? `Refreshed ${catalogName}.${schemaName}`
          : `Refreshed ${schemaName}`,
      );
    });
  }

  async function refreshCatalog(catalogName: string) {
    await run(async () => {
      await ConnectionTreeService.loadCatalogSchemas(
        profile.id,
        catalogName,
        true,
      );
      onFlash(`Refreshed ${catalogName}`);
    });
  }

  /** Runs the same registered command as the context menu, scoped to this tree row. */
  async function executeExplorerCommand(item: ExplorerMenuItem, payload: unknown) {
    if (!item.enabled || !item.commandId) return;
    try {
      await CommandService.executeCommand(item.commandId, payload);
    } catch (error) {
      onFlash(formatErrorMessage(error, t("app.explorer.actionFailed")));
    }
  }

  /** Opens a new SQL tab bound to this row's specific `profile.id` — not the globally "active"
   *  profile `silk.file.newTextFile` uses, so this stays correct when opened from a row that
   *  isn't currently active. If not yet connected, kicks off the connection in the background
   *  rather than making the user connect first: the tab opens immediately (so typing can start
   *  right away) and a failed connect surfaces through the row's existing error UI (`run`)
   *  without discarding the tab. */
  function openNewQueryForProfile() {
    ConnectionService.setActiveProfile(profile.id);
    const tabId = EditorService.openUntitled(monacoLanguageIdForProfile(profile.id));
    EditorConnectionBindingService.setBinding(tabId, { profileId: profile.id });
    if (!isConnected && !isConnecting) {
      void run(() => ConnectionService.connect(profile.id));
    }
  }

  async function reconnectProfile() {
    if (!(await confirmDiscardPending([profile.id]))) return;
    await run(async () => {
      await ConnectionService.reconnect(profile.id);
      onFlash(t("app.explorer.reconnected").replace("{name}", profile.name));
    });
  }

  /** Handles the profile row's own context menu (see `buildProfileMenuItems`) — each branch
   *  mirrors the matching hover icon button's onClick exactly, always targeting `profile.id`
   *  captured in this closure rather than whatever profile happens to be globally "active". */
  async function handleProfileMenuSelect(itemId: string) {
    switch (itemId) {
      case "newQuery":
        openNewQueryForProfile();
        return;
      case "commit":
        await run(() => commitConnection(profile.id));
        return;
      case "rollback":
        await run(() => rollbackConnection(profile.id));
        return;
      case "connect":
        await run(() => ConnectionService.connect(profile.id));
        return;
      case "disconnect":
        if (!(await confirmDiscardPending([profile.id]))) return;
        await run(() => ConnectionService.disconnect(profile.id));
        return;
      case "reconnect":
        await reconnectProfile();
        return;
      case "refresh":
        await run(async () => {
          await ConnectionTreeService.loadSchemas(profile.id, true);
          onFlash(
            tree.catalogs.length > 0
              ? t("app.explorer.databasesRefreshed")
              : t("app.explorer.schemasRefreshed"),
          );
        });
        return;
      case "collapseProfile":
        setExpanded({});
        return;
      case "edit":
        ConnectionEditorService.openConnection(profile.id);
        return;
      case "duplicate":
        await run(async () => {
          const duplicate = await ConnectionService.duplicateProfile(profile.id);
          ConnectionEditorService.openConnection(duplicate.id);
        });
        return;
      case "delete":
        await run(async () => {
          const confirmed = await ConfirmDialogService.confirm({
            title: t("common.delete"),
            message: t("app.explorer.deleteConnectionConfirm").replace(
              "{name}",
              profile.name,
            ),
            confirmLabel: t("common.delete"),
            danger: true,
          });
          if (!confirmed) return;
          if (!(await confirmDiscardPending([profile.id]))) return;
          await ConnectionService.deleteProfile(profile.id);
        });
        return;
      default:
        return;
    }
  }

  async function handleObjectAction(ref: ExplorerObjectRef) {
    // Opening an object (fetching DDL/columns over a possibly tunneled connection) can take a
    // visible moment with no feedback in between — a double-click or a few extra Enter presses
    // in that window would otherwise each independently re-run the whole open flow. Ignore
    // re-triggers for the same object while one is still in flight.
    const key = objectSelectionKey(profile.id, ref.schemaName, ref.object.name);
    if (pendingActionKeysRef.current.has(key)) return;
    pendingActionKeysRef.current.add(key);

    const action = defaultObjectAction(ref.object.kind, profile.driverId);
    if (!action) {
      pendingActionKeysRef.current.delete(key);
      return;
    }
    const commandId =
      action === "openObjectEditor"
        ? EXPLORER_COMMANDS.openObjectEditor
        : action === "openSource"
          ? EXPLORER_COMMANDS.openSource
          : EXPLORER_COMMANDS.viewDdl;
    try {
      await CommandService.executeCommand(commandId, ref);
    } catch (error) {
      onFlash(formatErrorMessage(error, t("app.explorer.actionFailed")));
    } finally {
      pendingActionKeysRef.current.delete(key);
    }
  }

  const profileExpanded = expanded[`profile:${profile.id}`] ?? false;

  /** Schemas and databases can only be dropped on the AI chat. */
  function beginNamespaceDrag(
    event: ReactPointerEvent,
    kind: "schema" | "database",
    path: string,
  ) {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    beginExplorerObjectPointerDrag({
      payload: null,
      chatReference: formatChatReference(kind, profile.id, path),
      label: path,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
    });
  }

  function renderSchemaEntry(
    entry: FilteredSchemaView,
    catalogName?: string,
    flattenSchema = false,
  ) {
    /** Oracle "Invalid objects" node, rendered after the regular groups. */
    const renderInvalidObjectsGroup = (invalidObjects: MetadataObject[]) => {
      const schema = entry.schema;
      const groupKey = catalogName
        ? `group:${INVALID_OBJECTS_GROUP_ID}:${profile.id}:${catalogName}:${schema.name}`
        : `group:${INVALID_OBJECTS_GROUP_ID}:${profile.id}:${schema.name}`;
      const groupForceExpand = filterActive && invalidObjects.length > 0;
      return (
        <ObjectGroup
          key={INVALID_OBJECTS_GROUP_ID}
          profileId={profile.id}
          schemaName={schema.name}
          databaseName={catalogName}
          menuOptions={menuOptions}
          groupId={INVALID_OBJECTS_GROUP_ID}
          title={t("app.groups.invalidObjects")}
          icon="warning"
          items={invalidObjects}
          showObjectDescriptions={showObjectDescriptions}
          expanded={expanded[groupKey] ?? groupForceExpand}
          selectedKey={selectedKey}
          busy={busy}
          onToggle={() => toggle(groupKey, false)}
          onSelectObject={onSelectObject}
          onOpenContextMenu={onOpenContextMenu}
          onRefresh={() => void refreshSchema(schema.name, catalogName)}
          onObjectAction={(object) =>
            void handleObjectAction({
              profileId: profile.id,
              schemaName: schema.name,
              object,
              catalogName,
            })
          }
          onCommand={(item, payload) => void executeExplorerCommand(item, payload)}
        />
      );
    };
    if (!entry.visible) return null;
    const { schema } = entry;
    const schemaKey = catalogName
      ? `schema:${profile.id}:${catalogName}:${schema.name}`
      : `schema:${profile.id}:${schema.name}`;
    const forceExpand = filterActive && entry.visible;
    const schemaExpanded = flattenSchema || (expanded[schemaKey] ?? (forceExpand ? true : false));
    const effective = effectiveDefaultSchema(profile);
    const isDefaultSchema =
      effective.length > 0 &&
      schema.name.toLowerCase() === effective.toLowerCase();
    // MySQL/MariaDB have no schema concept distinct from the database itself — the agent
    // reports each database as a "schema" node (see effectiveDefaultSchema's doc comment),
    // but switching one is a *catalog* operation (useDatabase, not useSchema, which these
    // drivers don't support mid-session). Show and dispatch it as a database here too, or
    // "Use this schema" throws immediately and the row-actions label lies about what it does.
    const isDatabaseNode = !getConnectionDriver(profile.driverId).showSchemaField;
    const schemaSelectionKey = treeGroupSelectionKey(
      isDatabaseNode ? "catalog" : "schema",
      profile.id,
      schema.name,
      catalogName,
    );
    const selectSchema = () => {
      EditorConnectionBindingService.setExplorerProfileId(profile.id);
      ConnectionService.setActiveProfile(profile.id);
      onSelectObject(schemaSelectionKey);
    };

    return (
      <div
        key={catalogName ? `${catalogName}:${schema.name}` : schema.name}
        className="connections-explorer__node"
      >
        {!flattenSchema ? (
          <div
            className={`connections-explorer__row${
              selectedKey === schemaSelectionKey
                ? " connections-explorer__row--selected"
                : ""
            }`}
            onPointerDown={(event) =>
              beginNamespaceDrag(
                event,
                isDatabaseNode ? "database" : "schema",
                catalogName ? `${catalogName}.${schema.name}` : schema.name,
              )
            }
            onClick={selectSchema}
            onContextMenu={(event) => {
              event.preventDefault();
              selectSchema();
              onOpenContextMenu({
                x: event.clientX,
                y: event.clientY,
                items: isDatabaseNode
                  ? buildCatalogMenuItems({ isDefault: isDefaultSchema })
                  : buildSchemaMenuItems({ isDefault: isDefaultSchema }),
                payload: isDatabaseNode
                  ? { profileId: profile.id, catalogName: schema.name }
                  : {
                      profileId: profile.id,
                      schemaName: schema.name,
                      catalogName,
                    },
              });
            }}
          >
          <button
            type="button"
            className="connections-explorer__twistie"
            aria-label={schemaExpanded ? t("common.collapse") : t("common.expand")}
            onClick={(event) => {
              event.stopPropagation();
              const next = !schemaExpanded;
              setExpandedValue(schemaKey, next);
              // A "lite" schema (loaded with only tables/views/procedures/functions, e.g. by
              // Ctrl+Shift+O's live search) is already `status: "loaded"`, but doesn't have
              // the full picture the user expects from manually expanding a node —
              // loadSchemaObjects's own guard reloads it for real when detail is "lite"
              // (see connectionTreeService.ts).
              const needsFullLoad =
                schema.status === "idle" ||
                (schema.status === "loaded" && schema.detail === "lite");
              if (next && needsFullLoad) {
                void run(() =>
                  ConnectionTreeService.loadSchemaObjects(
                    profile.id,
                    schema.name,
                    false,
                    catalogName,
                  ),
                );
              }
            }}
          >
            <Codicon
              name={schemaExpanded ? "chevron-down" : "chevron-right"}
            />
          </button>
          <span
            className={`connections-explorer__label${
              isDefaultSchema
                ? " connections-explorer__label--default-schema"
                : ""
            }`}
            title={
              isDefaultSchema
                ? t("app.explorer.defaultSchemaTitle")
                : undefined
            }
          >
            <Codicon name="symbol-namespace" />
            <span>{schema.name}</span>
          </span>
          <div className="connections-explorer__row-actions">
            {(isDatabaseNode
              ? buildCatalogMenuItems({
                  isCurrent: isDefaultSchema,
                  isDefault: isDefaultSchema,
                })
              : buildSchemaMenuItems({ isDefault: isDefaultSchema })
            )
              .filter((item) => !["refreshSchema", "refreshCatalog"].includes(item.id))
              .map((item) => (
                <ExplorerRowAction
                  key={item.id}
                  item={item}
                  icon={item.id === "useSchema" || item.id === "useDatabase" ? "arrow-swap" : "check"}
                  onClick={() =>
                    void executeExplorerCommand(item, {
                      profileId: profile.id,
                      ...(isDatabaseNode
                        ? { catalogName: schema.name }
                        : { schemaName: schema.name, catalogName }),
                    })
                  }
                />
              ))}
            <button
              type="button"
              className="connections-explorer__icon-button"
              title={t("app.explorer.refreshNamed").replace("{name}", schema.name)}
              disabled={busy || !isConnected}
              onClick={(event) => {
                event.stopPropagation();
                void refreshSchema(schema.name, catalogName);
              }}
            >
              <Codicon name="refresh" />
            </button>
          </div>
          </div>
        ) : null}
        {schemaExpanded ? (
          <div className="connections-explorer__children">
            {schema.status === "loading" ? (
              <div className="connections-explorer__empty">
                Loading objects…
              </div>
            ) : schema.status === "error" ? (
              <div className="connections-explorer__error">
                <span>{schema.errorMessage}</span>
                <button
                  type="button"
                  className="connections-explorer__link-button"
                  disabled={busy}
                  onClick={() => void refreshSchema(schema.name, catalogName)}
                >
                  {t("app.explorer.retry")}
                </button>
              </div>
            ) : schema.status === "idle" ? (
              <div className="connections-explorer__empty">
                {t("app.explorer.expandToLoadObjects")}
              </div>
            ) : entry.groups.length === 0 && filterActive ? (
              <div className="connections-explorer__empty">
                {t("app.explorer.noMatchingObjects")}
              </div>
            ) : (
              sortMetadataGroups(entry.groups.map((item) => item.group)).map(
                (group) => {
                  const definition = getMetadataGroupDefinition(group.id);
                  const filteredObjects =
                    entry.groups.find((item) => item.group.id === group.id)
                      ?.objects ?? group.objects;
                  const groupKey = catalogName
                    ? `group:${definition.id}:${profile.id}:${catalogName}:${schema.name}`
                    : `group:${definition.id}:${profile.id}:${schema.name}`;
                  const defaultExpanded = definition.id === "tables";
                  const groupForceExpand =
                    filterActive && filteredObjects.length > 0;
                  return (
                    <ObjectGroup
                      key={definition.id}
                      profileId={profile.id}
                      schemaName={schema.name}
                      databaseName={catalogName}
                      menuOptions={menuOptions}
                      groupId={definition.id}
                      title={definition.title}
                      icon={definition.icon}
                      items={filteredObjects}
                      showObjectDescriptions={showObjectDescriptions}
                      expanded={
                        expanded[groupKey] ??
                        (groupForceExpand || defaultExpanded)
                      }
                      selectedKey={selectedKey}
                      busy={busy}
                      onToggle={() => toggle(groupKey, defaultExpanded)}
                      onSelectObject={onSelectObject}
                      onOpenContextMenu={onOpenContextMenu}
                      onRefresh={() =>
                        void refreshSchema(schema.name, catalogName)
                      }
                      onObjectAction={(object) =>
                        void handleObjectAction({
                          profileId: profile.id,
                          schemaName: schema.name,
                          object,
                          catalogName,
                        })
                      }
                      onCommand={(item, payload) =>
                        void executeExplorerCommand(item, payload)
                      }
                    />
                  );
                },
              ).concat(
                entry.invalidObjects
                  ? [renderInvalidObjectsGroup(entry.invalidObjects)]
                  : [],
              )
            )}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={`connections-explorer__profile${
        isActive ? " connections-explorer__profile--active" : ""
      }${isConnected ? " connections-explorer__profile--connected" : ""}`}
    >
      <div
        className="connections-explorer__row"
        {...{ [SILK_PROFILE_ROW_ATTR]: profile.id }}
        onContextMenu={(event) => {
          event.preventDefault();
          // Selecting a connection drops the object selection, as in any single-selection tree.
          onSelectObject(null);
          setProfileMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        <button
          type="button"
          className="connections-explorer__twistie"
          aria-label={profileExpanded ? t("common.collapse") : t("common.expand")}
          onClick={() => {
            if (!isConnected) {
              if (isConnecting) return;
              void run(async () => {
                await ConnectionService.connect(profile.id);
                setExpandedValue(`profile:${profile.id}`, true);
                await ConnectionTreeService.loadSchemas(profile.id);
              });
              return;
            }
            const next = !profileExpanded;
            setExpandedValue(`profile:${profile.id}`, next);
            if (next && tree.status === "idle") {
              void run(() => ConnectionTreeService.loadSchemas(profile.id));
            }
          }}
        >
          <Codicon name={profileExpanded ? "chevron-down" : "chevron-right"} />
        </button>
        <button
          type="button"
          className="connections-explorer__label"
          title={
            profile.catalog.trim()
              ? `${profile.user} · ${profile.catalog} · ${profile.url}`
              : `${profile.user} · ${profile.url}`
          }
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            beginProfileReorderDrag({
              profileId: profile.id,
              chatReference: formatChatReference("connection", profile.id),
              label: profile.name,
              pointerId: event.pointerId,
              clientX: event.clientX,
              clientY: event.clientY,
              onDrop: (targetProfileId, position) => {
                ConnectionService.reorderProfile(profile.id, targetProfileId, position);
              },
            });
          }}
          onClick={() => {
            if (shouldSuppressProfileReorderClick()) return;
            onSelectObject(null);
            EditorConnectionBindingService.setExplorerProfileId(profile.id);
            ConnectionService.setActiveProfile(profile.id);
          }}
          onDoubleClick={() => {
            if (!isConnected && isConnecting) return;
            void run(async () => {
              if (isConnected) {
                if (!(await confirmDiscardPending([profile.id]))) return;
                await ConnectionService.disconnect(profile.id);
              } else {
                await ConnectionService.connect(profile.id);
              }
            });
          }}
        >
          <Codicon name={driverIconName(profile.driverId)} />
          <span
            className="connections-explorer__status"
            aria-hidden
            title={isConnecting ? t("app.explorer.connecting") : undefined}
          >
            {isConnecting ? (
              <Codicon
                name="loading"
                className="connections-explorer__status-spinner"
              />
            ) : (
              <span
                className={
                  isConnected
                    ? "connections-explorer__status-dot connections-explorer__status-dot--connected"
                    : "connections-explorer__status-dot"
                }
              />
            )}
          </span>
          <span>{profile.name}</span>
          {hasPendingTransaction ? (
            <span
              className="connections-explorer__pending-dot"
              title={t("app.transaction.pendingTooltip").replace("{name}", profile.name)}
            />
          ) : null}
        </button>
        <div className="connections-explorer__row-actions">
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("app.explorer.newQueryWithConnection")}
            disabled={busy}
            onClick={openNewQueryForProfile}
          >
            <Codicon name="new-file" />
          </button>
          {isConnected ? (
            <button
              type="button"
              className="connections-explorer__icon-button"
              title={t("common.disconnect")}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (!(await confirmDiscardPending([profile.id]))) return;
                  await ConnectionService.disconnect(profile.id);
                })
              }
            >
              <Codicon name="debug-disconnect" />
            </button>
          ) : (
            <button
              type="button"
              className="connections-explorer__icon-button"
              title={t("common.connect")}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await ConnectionService.connect(profile.id);
                })
              }
            >
              <Codicon name="plug" />
            </button>
          )}
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("app.explorer.reconnect")}
            disabled={busy || isConnecting || !isConnected}
            onClick={() => void reconnectProfile()}
          >
            <Codicon name="debug-restart" />
          </button>
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("app.explorer.refreshConnection")}
            disabled={busy || !isConnected}
            onClick={() =>
              void run(async () => {
                await ConnectionTreeService.loadSchemas(profile.id, true);
                onFlash(
                  tree.catalogs.length > 0
                    ? t("app.explorer.databasesRefreshed")
                    : t("app.explorer.schemasRefreshed"),
                );
              })
            }
          >
            <Codicon name="refresh" />
          </button>
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("common.edit")}
            disabled={busy}
            onClick={() => ConnectionEditorService.openConnection(profile.id)}
          >
            <Codicon name="edit" />
          </button>
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("common.duplicate")}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const duplicate = await ConnectionService.duplicateProfile(
                  profile.id,
                );
                ConnectionEditorService.openConnection(duplicate.id);
              })
            }
          >
            <Codicon name="copy" />
          </button>
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("common.delete")}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const confirmed = await ConfirmDialogService.confirm({
                  title: t("common.delete"),
                  message: t("app.explorer.deleteConnectionConfirm").replace(
                    "{name}",
                    profile.name,
                  ),
                  confirmLabel: t("common.delete"),
                  danger: true,
                });
                if (!confirmed) return;
                if (!(await confirmDiscardPending([profile.id]))) return;
                await ConnectionService.deleteProfile(profile.id);
              })
            }
          >
            <Codicon name="trash" />
          </button>
        </div>
      </div>

      {profileMenu ? (
        <ContextMenu
          anchor={{ top: profileMenu.y, left: profileMenu.x }}
          items={buildProfileMenuItems({ isConnected, hasConnectedProfiles, hasPendingTransaction })}
          onClose={() => setProfileMenu(null)}
          onSelect={(item) => {
            setProfileMenu(null);
            if (item.commandId) {
              void CommandService.executeCommand(item.commandId);
              return;
            }
            void handleProfileMenuSelect(item.id);
          }}
        />
      ) : null}

      {localError || tree.errorMessage ? (
        <div className="connections-explorer__error">
          <span>{localError ?? tree.errorMessage}</span>
          {isConnected ? (
            <button
              type="button"
              className="connections-explorer__link-button"
              disabled={busy}
              onClick={() =>
                void run(() => ConnectionTreeService.loadSchemas(profile.id, true))
              }
            >
              {t("app.explorer.retry")}
            </button>
          ) : null}
        </div>
      ) : null}

      {profileExpanded ? (
        <div className="connections-explorer__children">
          {!isConnected ? (
            <div className="connections-explorer__empty">
              {t("app.explorer.connectToBrowse")}
            </div>
          ) : tree.status === "loading" ? (
            <div className="connections-explorer__empty">
              {useCatalogs ? t("app.explorer.loadingDatabases") : t("app.explorer.loadingSchemas")}
            </div>
          ) : useCatalogs ? (
            tree.catalogs.length === 0 ? (
              <div className="connections-explorer__empty">
                No databases found.
              </div>
            ) : filteredCatalogs.every((entry) => !entry.visible) ? (
              <div className="connections-explorer__empty">
                No matches for “{filter.trim()}”.
              </div>
            ) : (
              filteredCatalogs.map((entry) => {
                if (!entry.visible) return null;
                const { catalog } = entry;
                const catalogKey = `catalog:${profile.id}:${catalog.name}`;
                const forceExpand = filterActive && entry.visible;
                const catalogExpanded =
                  expanded[catalogKey] ?? (forceExpand ? true : false);
                const isCurrent =
                  tree.currentCatalog != null &&
                  catalog.name.toLowerCase() ===
                    tree.currentCatalog.toLowerCase();
                const isDefault =
                  profile.catalog.trim().length > 0 &&
                  catalog.name.toLowerCase() ===
                    profile.catalog.trim().toLowerCase();

                return (
                  <div
                    key={catalog.name}
                    className="connections-explorer__node"
                  >
                    <div
                      className="connections-explorer__row"
                      onPointerDown={(event) =>
                        beginNamespaceDrag(event, "database", catalog.name)
                      }
                      onContextMenu={(event) => {
                        event.preventDefault();
                        onOpenContextMenu({
                          x: event.clientX,
                          y: event.clientY,
                          items: buildCatalogMenuItems({
                            isCurrent,
                            isDefault,
                          }),
                          payload: {
                            profileId: profile.id,
                            catalogName: catalog.name,
                          },
                        });
                      }}
                    >
                      <button
                        type="button"
                        className="connections-explorer__twistie"
                        aria-label={catalogExpanded ? t("common.collapse") : t("common.expand")}
                        onClick={() => {
                          const next = !catalogExpanded;
                          setExpandedValue(catalogKey, next);
                          if (!next) return;
                          // Pure read — does not switch the shared JDBC session's current
                          // database. "Use this database" (context menu) does that explicitly.
                          if (catalog.status !== "idle") return;
                          void run(() =>
                            ConnectionTreeService.loadCatalogSchemas(
                              profile.id,
                              catalog.name,
                            ),
                          );
                        }}
                      >
                        <Codicon
                          name={
                            catalogExpanded ? "chevron-down" : "chevron-right"
                          }
                        />
                      </button>
                      <span
                        className={`connections-explorer__label${
                          isCurrent
                            ? " connections-explorer__label--current-catalog"
                            : ""
                        }`}
                        title={
                          isCurrent
                            ? t("app.explorer.currentDatabaseTitle")
                            : undefined
                        }
                      >
                        <Codicon name="database" />
                        <span>{catalog.name}</span>
                      </span>
                      <div className="connections-explorer__row-actions">
                        {buildCatalogMenuItems({ isCurrent, isDefault })
                          .filter((item) => item.id !== "refreshCatalog")
                          .map((item) => (
                            <ExplorerRowAction
                              key={item.id}
                              item={item}
                              icon={item.id === "useDatabase" ? "arrow-swap" : "check"}
                              onClick={() =>
                                void executeExplorerCommand(item, {
                                  profileId: profile.id,
                                  catalogName: catalog.name,
                                })
                              }
                            />
                          ))}
                        <button
                          type="button"
                          className="connections-explorer__icon-button"
                          title={t("app.explorer.refreshNamed").replace("{name}", catalog.name)}
                          disabled={busy || !isConnected}
                          onClick={(event) => {
                            event.stopPropagation();
                            void refreshCatalog(catalog.name);
                          }}
                        >
                          <Codicon name="refresh" />
                        </button>
                      </div>
                    </div>
                    {catalogExpanded ? (
                      <div className="connections-explorer__children">
                        {catalog.status === "loading" ? (
                          <div className="connections-explorer__empty">
                            Loading schemas…
                          </div>
                        ) : catalog.status === "error" ? (
                          <div className="connections-explorer__error">
                            <span>{catalog.errorMessage}</span>
                            <button
                              type="button"
                              className="connections-explorer__link-button"
                              disabled={busy}
                              onClick={() => void refreshCatalog(catalog.name)}
                            >
                              {t("app.explorer.retry")}
                            </button>
                          </div>
                        ) : catalog.status === "idle" ? (
                          <div className="connections-explorer__empty">
                            {t("app.explorer.expandToLoadSchemas")}
                          </div>
                        ) : entry.schemas.every((schema) => !schema.visible) &&
                          filterActive ? (
                          <div className="connections-explorer__empty">
                            {t("app.explorer.noMatchingSchemas")}
                          </div>
                        ) : (
                          entry.schemas.map((schemaEntry) =>
                            renderSchemaEntry(schemaEntry, catalog.name),
                          )
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )
          ) : tree.schemas.length === 0 ? (
            <div className="connections-explorer__empty">
              {t("app.explorer.noSchemasFound")}
            </div>
          ) : filteredSchemas.every((entry) => !entry.visible) ? (
            <div className="connections-explorer__empty">
              No matches for “{filter.trim()}”.
            </div>
          ) : (
            filteredSchemas.map((entry) =>
              renderSchemaEntry(entry, undefined, flattenSingleSqliteMain),
            )
          )}
        </div>
      ) : null}
    </div>
  );
}

function ObjectGroup({
  profileId,
  schemaName,
  databaseName,
  groupId,
  title,
  icon,
  items,
  showObjectDescriptions,
  expanded,
  selectedKey,
  busy,
  onToggle,
  onSelectObject,
  onOpenContextMenu,
  onRefresh,
  onObjectAction,
  onCommand,
  menuOptions,
}: {
  profileId: string;
  schemaName: string;
  databaseName?: string;
  menuOptions: ExplorerMenuOptions;
  groupId: ExplorerGroupId;
  title: string;
  icon: string;
  items: MetadataObject[];
  showObjectDescriptions: boolean;
  expanded: boolean;
  selectedKey: SelectedObjectKey | null;
  busy: boolean;
  onToggle: () => void;
  onSelectObject: (key: SelectedObjectKey | null) => void;
  onOpenContextMenu: (state: ContextMenuState) => void;
  onRefresh: () => void;
  onObjectAction: (object: MetadataObject) => void;
  onCommand: (item: ExplorerMenuItem, payload: unknown) => void;
}) {
  const { t } = useI18n();
  const selectionKey = treeGroupSelectionKey(
    "object-group",
    profileId,
    groupId,
    databaseName ? `${databaseName}:${schemaName}` : schemaName,
  );

  const selectOwningProfile = () => {
    EditorConnectionBindingService.setExplorerProfileId(profileId);
    ConnectionService.setActiveProfile(profileId);
  };

  const isInvalidGroup = groupId === INVALID_OBJECTS_GROUP_ID;
  const groupMenuItems = isInvalidGroup
    ? buildInvalidObjectsGroupMenuItems({
        canMutate: menuOptions.canMutate ?? false,
        readOnly: menuOptions.readOnly ?? false,
        hasObjects: items.length > 0,
      })
    : buildGroupMenuItems({
        groupId,
        canMutate: menuOptions.canMutate ?? false,
        readOnly: menuOptions.readOnly ?? false,
        driverId: menuOptions.driverId,
      });
  const groupPayload = {
    profileId,
    schemaName,
    catalogName: databaseName,
    groupId,
    ...(isInvalidGroup ? { objects: items } : {}),
  };

  return (
    <div className="connections-explorer__node">
      <div
        className={`connections-explorer__row${
          selectedKey === selectionKey
            ? " connections-explorer__row--selected"
            : ""
        }`}
        onClick={() => {
          selectOwningProfile();
          onSelectObject(selectionKey);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          selectOwningProfile();
          onSelectObject(selectionKey);
          onOpenContextMenu({
            x: event.clientX,
            y: event.clientY,
            items: groupMenuItems,
            payload: groupPayload,
          });
        }}
      >
        <button
          type="button"
          className="connections-explorer__twistie"
          aria-label={expanded ? t("common.collapse") : t("common.expand")}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <Codicon name={expanded ? "chevron-down" : "chevron-right"} />
        </button>
        <span className="connections-explorer__label">
          <Codicon name={icon} />
          <span>
            {title} ({items.length})
          </span>
        </span>
        <div className="connections-explorer__row-actions">
          {groupMenuItems
            .filter((item) =>
              [
                "newTable",
                "newTableSql",
                "newView",
                "newProcedure",
                "newFunction",
                "newPackage",
                "recompileInvalidObjects",
              ].includes(item.id),
            )
            .map((item) => (
              <ExplorerRowAction
                key={item.id}
                item={item}
                icon={groupHoverIcon(item.id)}
                onClick={() =>
                  onCommand(item, groupPayload)
                }
              />
            ))}
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("app.explorer.refreshNamed").replace("{name}", title)}
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              onRefresh();
            }}
          >
            <Codicon name="refresh" />
          </button>
        </div>
      </div>
      {expanded ? (
        <div className="connections-explorer__children">
          {items.length === 0 ? (
            <div className="connections-explorer__empty">
              {t("app.explorer.none")}
            </div>
          ) : (
            items.map((item) => {
              // The invalid node can repeat a name across kinds and shares names with the
              // regular groups, so its rows get their own keys.
              const key = isInvalidGroup
                ? `${objectSelectionKey(profileId, schemaName, item.name)}::invalid::${item.kind}`
                : objectSelectionKey(profileId, schemaName, item.name);
              const selected = selectedKey === key;
              return (
                <div
                  key={isInvalidGroup ? `${item.kind}:${item.name}` : item.name}
                  className={`connections-explorer__row connections-explorer__row--object${
                    selected ? " connections-explorer__row--selected" : ""
                  }`}
                  role="treeitem"
                  tabIndex={0}
                  aria-selected={selected}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    const qualified = formatQualifiedName(schemaName, item.name, {
                      databaseName,
                      driverId: menuOptions.driverId,
                    });
                    beginExplorerObjectPointerDrag({
                      payload: {
                        schemaName,
                        objectName: item.name,
                        kind: item.kind,
                        profileId,
                        databaseName,
                      },
                      chatReference: formatChatReference(item.kind, profileId, qualified),
                      label: qualified,
                      pointerId: event.pointerId,
                      clientX: event.clientX,
                      clientY: event.clientY,
                    });
                  }}
                  onClick={() => {
                    if (shouldSuppressExplorerObjectClick()) return;
                    selectOwningProfile();
                    onSelectObject(key);
                  }}
                  onDoubleClick={() => {
                    selectOwningProfile();
                    onObjectAction(item);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      selectOwningProfile();
                      onObjectAction(item);
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    selectOwningProfile();
                    onSelectObject(key);
                    onOpenContextMenu({
                      x: event.clientX,
                      y: event.clientY,
                      items: buildObjectMenuItems(item.kind, menuOptions, item.invalid === true),
                      payload: {
                        profileId,
                        schemaName,
                        object: item,
                        catalogName: databaseName,
                      } satisfies ExplorerObjectRef,
                    });
                  }}
                >
                  <span className="connections-explorer__twistie-spacer" />
                  <span
                    className="connections-explorer__label"
                    title={objectRowTitle(schemaName, item)}
                  >
                    <span
                      className={`connections-explorer__object-icon${
                        item.invalid ? " connections-explorer__object-icon--invalid" : ""
                      }`}
                    >
                      <Codicon name={objectIcon(item.kind)} />
                    </span>
                    <span className="connections-explorer__object-name">
                      {item.name}
                    </span>
                    {isInvalidGroup && item.invalidTypes?.length ? (
                      <span className="connections-explorer__object-comment">
                        {item.invalidTypes.map(invalidTypeLabel).join(", ")}
                      </span>
                    ) : null}
                    {showObjectDescriptions && item.comment ? (
                      <span className="connections-explorer__object-comment">
                        {item.comment}
                      </span>
                    ) : null}
                  </span>
                  <div className="connections-explorer__row-actions">
                    {objectHoverMenuItems(item.kind, menuOptions, item.invalid === true).map((action) => (
                      <ExplorerRowAction
                        key={action.id}
                        item={action}
                        icon={objectHoverIcon(action.id)}
                        onClick={() =>
                          onCommand(action, {
                            profileId,
                            schemaName,
                            object: item,
                            catalogName: databaseName,
                          } satisfies ExplorerObjectRef)
                        }
                      />
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}

function ConnectionsExplorer() {
  const { t } = useI18n();
  const connection = useConnectionState();
  const configuration = useConfiguration();
  const readOnly = configuration["database.readOnly"];
  const pendingConnectionIds = usePendingConnectionIds();
  const [filter, setFilter] = useState("");
  const [selectedKey, setSelectedKey] = useState<SelectedObjectKey | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const actionTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (actionTimerRef.current != null) {
        window.clearTimeout(actionTimerRef.current);
      }
    };
  }, []);

  function flash(message: string) {
    setActionMessage(message);
    if (actionTimerRef.current != null) {
      window.clearTimeout(actionTimerRef.current);
    }
    actionTimerRef.current = window.setTimeout(() => {
      setActionMessage(null);
      actionTimerRef.current = null;
    }, 2800);
  }

  async function handleMenuSelect(item: ExplorerMenuItem, payload: unknown) {
    if (item.stubMessage) {
      if (item.commandId) {
        await CommandService.executeCommand(item.commandId, payload);
      }
      flash(item.stubMessage);
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.copyName) {
      await CommandService.executeCommand(item.commandId, payload);
      flash(t("app.explorer.nameCopied"));
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.refreshSchema) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
        const schemaName =
          payload &&
          typeof payload === "object" &&
          "schemaName" in payload &&
          typeof (payload as { schemaName: unknown }).schemaName === "string"
            ? (payload as { schemaName: string }).schemaName
            : "schema";
        flash(`Refreshed ${schemaName}`);
      } catch (error) {
        flash(formatErrorMessage(error, t("app.explorer.refreshFailed")));
      }
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.useDatabase) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
        const catalogName =
          payload &&
          typeof payload === "object" &&
          "catalogName" in payload &&
          typeof (payload as { catalogName: unknown }).catalogName === "string"
            ? (payload as { catalogName: string }).catalogName
            : "";
        flash(
          catalogName
            ? t("app.explorer.usingDatabase").replace("{name}", catalogName)
            : t("app.explorer.useDatabase"),
        );
      } catch (error) {
        flash(formatErrorMessage(error, t("app.explorer.useDatabaseFailed")));
      }
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.setDefaultDatabase) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
        const catalogName =
          payload &&
          typeof payload === "object" &&
          "catalogName" in payload &&
          typeof (payload as { catalogName: unknown }).catalogName === "string"
            ? (payload as { catalogName: string }).catalogName
            : "";
        flash(
          catalogName
            ? t("app.explorer.defaultDatabaseSet").replace(
                "{name}",
                catalogName,
              )
            : t("app.explorer.setDefaultDatabase"),
        );
      } catch (error) {
        flash(
          formatErrorMessage(
            error,
            t("app.explorer.setDefaultDatabaseFailed"),
          ),
        );
      }
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.useSchema) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
        const schemaName =
          payload &&
          typeof payload === "object" &&
          "schemaName" in payload &&
          typeof (payload as { schemaName: unknown }).schemaName === "string"
            ? (payload as { schemaName: string }).schemaName
            : "";
        flash(
          schemaName
            ? t("app.explorer.usingSchema").replace("{name}", schemaName)
            : t("app.explorer.useSchema"),
        );
      } catch (error) {
        flash(formatErrorMessage(error, t("app.explorer.useSchemaFailed")));
      }
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.setDefaultSchema) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
        const schemaName =
          payload &&
          typeof payload === "object" &&
          "schemaName" in payload &&
          typeof (payload as { schemaName: unknown }).schemaName === "string"
            ? (payload as { schemaName: string }).schemaName
            : "";
        flash(
          schemaName
            ? t("app.explorer.defaultSchemaSet").replace("{name}", schemaName)
            : t("app.explorer.setDefaultSchema"),
        );
      } catch (error) {
        flash(
          formatErrorMessage(error, t("app.explorer.setDefaultSchemaFailed")),
        );
      }
      return;
    }

    if (item.commandId === EXPLORER_COMMANDS.refreshCatalog) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
        const catalogName =
          payload &&
          typeof payload === "object" &&
          "catalogName" in payload &&
          typeof (payload as { catalogName: unknown }).catalogName === "string"
            ? (payload as { catalogName: string }).catalogName
            : "database";
        flash(t("app.explorer.refreshNamed").replace("{name}", catalogName));
      } catch (error) {
        flash(formatErrorMessage(error, t("app.explorer.refreshFailed")));
      }
      return;
    }

    if (
      item.commandId === EXPLORER_COMMANDS.openObjectEditor ||
      item.commandId === EXPLORER_COMMANDS.openObjectData ||
      item.commandId === EXPLORER_COMMANDS.importObjectData ||
      item.commandId === EXPLORER_COMMANDS.newTable ||
      item.commandId === EXPLORER_COMMANDS.newTableSql ||
      item.commandId === EXPLORER_COMMANDS.duplicateTable ||
      item.commandId === EXPLORER_COMMANDS.duplicateSqlObject ||
      item.commandId === EXPLORER_COMMANDS.newIndex ||
      item.commandId === EXPLORER_COMMANDS.newTrigger ||
      item.commandId === EXPLORER_COMMANDS.openSource ||
      item.commandId === EXPLORER_COMMANDS.openPackageBody ||
      item.commandId === EXPLORER_COMMANDS.viewDdl ||
      item.commandId === EXPLORER_COMMANDS.dropObject ||
      item.commandId === EXPLORER_COMMANDS.renameObject
    ) {
      try {
        await CommandService.executeCommand(item.commandId, payload);
      } catch (error) {
        flash(formatErrorMessage(error, t("app.explorer.actionFailed")));
      }
      return;
    }

    if (item.commandId) {
      await CommandService.executeCommand(item.commandId, payload);
    }
  }

  return (
    <div className="connections-explorer">
      <div className="connections-explorer__toolbar">
        <div className="connections-explorer__filter">
          <Codicon name="search" />
          <input
            type="search"
            className="connections-explorer__filter-input"
            placeholder={t("app.explorer.filterPlaceholder")}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            aria-label={t("app.explorer.filterAria")}
          />
          {filter ? (
            <button
              type="button"
              className="connections-explorer__icon-button"
              title={t("app.explorer.clearFilter")}
              aria-label={t("app.explorer.clearFilter")}
              onClick={() => setFilter("")}
            >
              <Codicon name="clear-all" />
            </button>
          ) : null}
          <button
            type="button"
            className="connections-explorer__icon-button"
            title={t("workbench.explorer.searchObjectsTitle")}
            aria-label={t("workbench.explorer.searchObjects")}
            disabled={connection.connectedProfileIds.length === 0}
            onClick={() =>
              void CommandService.executeCommand(EXPLORER_COMMANDS.searchObjects)
            }
          >
            <Codicon name="zoom-in" />
          </button>
        </div>
        {actionMessage ? (
          <div className="connections-explorer__action-msg" role="status">
            {actionMessage}
          </div>
        ) : null}
      </div>

      <div
        className="connections-explorer__body"
        onContextMenu={(event) => {
          // Child rows own their context menu. The empty-state message is part of the
          // background, so it should open the same menu as unused space in the view.
          if (
            event.target instanceof Element &&
            event.target.closest(".connections-explorer__profile")
          ) {
            return;
          }
          event.preventDefault();
          setContextMenu({
            x: event.clientX,
            y: event.clientY,
            items: buildConnectionsMenuItems({
              hasConnectedProfiles: connection.connectedProfileIds.length > 0,
              hasProfiles: connection.profiles.length > 0,
            }),
            payload: undefined,
          });
        }}
      >
        {connection.profiles.length === 0 ? (
          <div className="connections-explorer__empty connections-explorer__empty--root">
            No connections yet. Use + to create one.
          </div>
        ) : (
          connection.profiles.map((profile) => (
            <ProfileTree
              key={profile.id}
              profile={profile}
              isActive={connection.activeProfileId === profile.id}
              isConnected={connection.connectedProfileIds.includes(profile.id)}
              isConnecting={connection.connectingProfileIds.includes(profile.id)}
              hasPendingTransaction={pendingConnectionIds.includes(profile.id)}
              hasConnectedProfiles={connection.connectedProfileIds.length > 0}
              filter={filter}
              selectedKey={selectedKey}
              onSelectObject={setSelectedKey}
              onOpenContextMenu={setContextMenu}
              onFlash={flash}
              menuOptions={{
                driverId: profile.driverId,
                readOnly,
                canMutate:
                  connection.connectedProfileIds.includes(profile.id) &&
                  connection.status === "connected" &&
                  !readOnly,
              }}
            />
          ))
        )}
        {connection.status === "error" && connection.errorMessage ? (
          <div className="connections-explorer__error connections-explorer__error--root">
            {connection.errorMessage}
          </div>
        ) : null}
      </div>

      {contextMenu ? (
        <ContextMenu
          anchor={{ top: contextMenu.y, left: contextMenu.x }}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
          onSelect={(item) => {
            void handleMenuSelect(item, contextMenu.payload);
          }}
        />
      ) : null}
    </div>
  );
}

export default ConnectionsExplorer;
