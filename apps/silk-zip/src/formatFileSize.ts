import { displayLocale } from "./i18n";

/** "512 B", "42 MB", "127.2 MB": at most one decimal. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toLocaleString(displayLocale(), { maximumFractionDigits: 1 })} ${units[unit]}`;
}
