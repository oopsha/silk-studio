import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import * as monaco from "monaco-editor";
import { useCloseOnAppBlur } from "@silk-studio/ui/hooks/useCloseOnAppBlur.ts";
import { EditorService } from "@silk-studio/editor/services/editor/editorServiceFacade.ts";
import { CommandsRegistry } from "@silk-studio/workbench/platform/commands/commandRegistry.ts";
import { KeybindingsRegistry } from "@silk-studio/workbench/platform/keybinding/keybindingRegistry.ts";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import type { MessageKey } from "@silk-studio/workbench/platform/i18n/i18nService.ts";
import "@silk-studio/editor/components/layout/TabBar/TabBarMenu.css";
import {
  EditorContextMenuService,
  type EditorContextMenuState,
} from "../../services/editor/editorContextMenuService";
import { shouldUsePlsqlSave } from "../../services/connection/plsqlSaveService";
import { parseDdlEditorUri } from "../../services/connection/ddlEditorConstants";
import { isSqlLanguageId } from "../../services/sql/sqlDialect";

type MenuItem = { label: MessageKey; keybinding?: string; run: () => void };

/** Menu groups in VS Code's order (run, navigate, modify, clipboard, commands). */
function buildGroups(instance: monaco.editor.ICodeEditor): MenuItem[][] {
  const readOnly = instance.getOption(monaco.editor.EditorOption.readOnly);
  const sql = isSqlLanguageId(instance.getModel()?.getLanguageId() ?? "");
  const tab = EditorService.getActiveTab();
  // Run and format act on the tab's own editor, not on editors embedded in object views.
  const isMainEditor = instance === EditorService.getActiveTextEditor();
  const isScript = isMainEditor && !tab?.uri?.startsWith("silk://");
  // Oracle PL/SQL source and package tabs.
  const isPlsql =
    Boolean(tab) &&
    (shouldUsePlsqlSave(tab!.uri) || parseDdlEditorUri(tab!.uri)?.kind === "package");
  const hasSelection = !instance.getSelection()?.isEmpty();

  const command = (label: MessageKey, id: string): MenuItem => ({
    label,
    keybinding: KeybindingsRegistry.lookupKeybinding(id),
    run: () => void CommandsRegistry.getCommand(id)?.handler(),
  });
  const action = (label: MessageKey, id: string, keybinding: string): MenuItem => ({
    label,
    keybinding,
    run: () => instance.trigger("silk.contextMenu", id, null),
  });

  return [
    isScript && sql
      ? [
          command("app.editorMenu.run", "silk.query.execute"),
          command("app.editorMenu.runScript", "silk.query.executeScript"),
          command("app.editorMenu.explain", "silk.query.explain"),
        ]
      : [],
    isPlsql && !readOnly ? [command("app.editorMenu.compile", "silk.plsql.compile")] : [],
    sql ? [command("app.editorMenu.goToDefinition", "silk.editor.goToDefinition")] : [],
    readOnly
      ? []
      : [
          action("app.editorMenu.changeAll", "editor.action.changeAll", "Ctrl+F2"),
          ...(isMainEditor && sql
            ? [
                hasSelection
                  ? command("app.editorMenu.formatSelection", "silk.sql.formatSelection")
                  : command("app.editorMenu.formatDocument", "silk.sql.formatDocument"),
              ]
            : []),
          action("app.editorMenu.toggleComment", "editor.action.commentLine", "Ctrl+/"),
        ],
    [
      ...(readOnly
        ? []
        : [action("app.editorMenu.cut", "editor.action.clipboardCutAction", "Ctrl+X")]),
      action("app.editorMenu.copy", "editor.action.clipboardCopyAction", "Ctrl+C"),
      ...(readOnly
        ? []
        : [action("app.editorMenu.paste", "editor.action.clipboardPasteAction", "Ctrl+V")]),
    ],
    [command("app.editorMenu.commandPalette", "workbench.action.showCommands")],
  ].filter((group) => group.length > 0);
}

function Menu({ editor, top, left }: EditorContextMenuState) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const close = () => EditorContextMenuService.close();

  useLayoutEffect(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;
    const padding = 4;
    setPosition({
      top: Math.max(
        padding,
        top + rect.height > window.innerHeight - padding ? top - rect.height : top,
      ),
      left: Math.max(padding, Math.min(left, window.innerWidth - rect.width - padding)),
    });
  }, [top, left]);

  useEffect(() => {
    function handlePointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) close();
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        close();
        editor.focus();
      }
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [editor]);

  useCloseOnAppBlur(close);

  return createPortal(
    <div
      ref={rootRef}
      className="tab-bar-menu"
      role="menu"
      style={position ?? { top, left, visibility: "hidden" }}
    >
      {buildGroups(editor).map((group, index) => (
        <div key={group[0].label}>
          {index > 0 ? <div className="tab-bar-menu__separator" /> : null}
          {group.map((item) => (
            <button
              key={item.label}
              type="button"
              className="tab-bar-menu__item"
              role="menuitem"
              onClick={() => {
                close();
                editor.focus();
                item.run();
              }}
            >
              <span className="tab-bar-menu__check" aria-hidden />
              <span className="tab-bar-menu__label">{t(item.label)}</span>
              {item.keybinding ? (
                <span className="tab-bar-menu__keybinding">{item.keybinding}</span>
              ) : null}
            </button>
          ))}
        </div>
      ))}
    </div>,
    document.body,
  );
}

function EditorContextMenu() {
  const state = useSyncExternalStore(
    EditorContextMenuService.subscribe,
    EditorContextMenuService.getState,
  );
  return state ? <Menu key={`${state.top}:${state.left}`} {...state} /> : null;
}

export default EditorContextMenu;
