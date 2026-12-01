import type { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import type { ContextMenuItem } from "./ContextMenu";

/** The export button's menu, shared by the query result grid and the column grid. */
export function exportMenuItems(
  t: ReturnType<typeof useI18n>["t"],
  xlsxEnabled: boolean,
): ContextMenuItem[] {
  return [
    { id: "exportCsv", label: t("app.query.exportCsv"), enabled: true },
    { id: "exportXlsx", label: t("app.query.exportXlsx"), enabled: xlsxEnabled },
  ];
}
