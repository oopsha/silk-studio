import React from "react";
import ReactDOM from "react-dom/client";
import "@vscode/codicons/dist/codicon.css";
import "@silk-studio/ui/global.css";
import "./style.css";
// Registers the English menu titles before anything is drawn.
import "./i18n";
import App from "./App";
import { WindowTitleService } from "@silk-studio/workbench/services/windowTitle/windowTitleService.ts";
// Registers the title bar centre (back/forward and the search box) shared with the other apps.
import "@silk-studio/workbench/workbench/contributions/titlebar.contribution";
import "@silk-studio/workbench/workbench/contributions/commandPalette.contribution";
import { configureEditorHost } from "@silk-studio/editor/services/editor/editorHost.ts";
import { ContextKeyService } from "@silk-studio/workbench/platform/context/contextKeyService.ts";
import { CommandsRegistry } from "@silk-studio/workbench/platform/commands/commandRegistry.ts";
import { KeybindingsRegistry } from "@silk-studio/workbench/platform/keybinding/keybindingRegistry.ts";
import { hideCommandsFromPalette } from "@silk-studio/workbench/services/commands/commandCatalog.ts";
import { CommandPaletteService } from "@silk-studio/workbench/services/commands/commandPaletteService.ts";
import { LayoutService } from "@silk-studio/workbench/services/layout/layoutService.ts";
import { applyWorkbenchFonts, detectWorkbenchPlatform } from "@silk-studio/ui/platform/fonts.ts";

// The macOS title bar styles (traffic-light inset, drag area) hang on the `platform-mac` class. Only macOS gets it:
// Windows keeps the look it has without a platform class.
if (detectWorkbenchPlatform() === "mac") {
  applyWorkbenchFonts();
  // Registers "update.check" and the periodic background check (the plugins exist only in the macOS build).
  void import("@silk-studio/workbench/workbench/contributions/updateActions.contribution.ts");
}

// Lets the shared navigation history enable the title bar back/forward buttons.
configureEditorHost({
  setContextKey: (key, value) => ContextKeyService.set(key, value),
  updateWindowTitle: () => undefined,
  confirmCloseDirtyTab: () => Promise.resolve(true),
});

WindowTitleService.setWorkspaceName("Silk Zip");
LayoutService.setDefaultSidebarWidth(208);
// The shared quick pick lists database commands, so the title bar box opens the command palette.
CommandsRegistry.registerCommand("workbench.action.quickOpen", () => CommandPaletteService.toggle(), { replace: true });
KeybindingsRegistry.registerKeybinding("workbench.action.showCommands", "Ctrl+Shift+P");
hideCommandsFromPalette("workbench.action.quickOpen", "silkZip.recent.empty");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
