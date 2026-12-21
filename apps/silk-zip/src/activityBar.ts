import { COLOR_THEMES } from "@silk-studio/workbench/platform/configuration/colorThemes.ts";
import { CommandsRegistry } from "@silk-studio/workbench/platform/commands/commandRegistry.ts";
import { detectWorkbenchPlatform } from "@silk-studio/ui/platform/fonts.ts";
import { MenuId } from "@silk-studio/workbench/platform/actions/menuId.ts";
import { MenuRegistry } from "@silk-studio/workbench/platform/actions/menuRegistry.ts";
import { themeCheckKey } from "@silk-studio/workbench/platform/configuration/themeMenuChecks.ts";
import { ConfigurationService } from "@silk-studio/workbench/platform/configuration/configurationService.ts";

const registrationState = globalThis as typeof globalThis & {
  __silkZipActivityMenuRegistered?: boolean;
};

if (!registrationState.__silkZipActivityMenuRegistered) {
  registrationState.__silkZipActivityMenuRegistered = true;

  // Shared palette command (registered by the workbench contribution).
  MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
    command: { id: "workbench.action.showCommands", title: "명령 팔레트..." },
    group: "1_command",
    order: 1,
  });

  MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
    command: { id: "workbench.action.openSettings", title: "설정" },
    group: "2_configuration",
    order: 1,
  });

  MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
    command: { id: "workbench.action.openGlobalKeybindings", title: "키보드 단축키" },
    group: "2_configuration",
    order: 2,
  });

  MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
    submenu: MenuId.GlobalActivityThemesSubmenu,
    title: "테마",
    group: "2_configuration",
    order: 3,
  });

  // Only the macOS build updates itself (the Windows build comes from the Store).
  if (detectWorkbenchPlatform() === "mac") {
    MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
      command: { id: "update.check", title: "Check for Updates..." },
      group: "4_updates",
      order: 1,
    });
  }

  for (const [index, theme] of COLOR_THEMES.entries()) {
    const id = `silkZip.activity.theme.${theme.id}`;
    CommandsRegistry.registerCommand(id, () => {
      ConfigurationService.updateValue("workbench.colorTheme", theme.id);
    });
    MenuRegistry.appendMenuItem(MenuId.GlobalActivityThemesSubmenu, {
      command: { id, title: theme.label },
      checkedWhen: themeCheckKey(theme.id),
      group: "1_themes",
      order: index + 1,
    });
  }
}
