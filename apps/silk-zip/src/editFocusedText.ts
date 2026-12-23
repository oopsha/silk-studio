import { invoke } from "@tauri-apps/api/core";
import { detectWorkbenchPlatform } from "@silk-studio/ui/platform/fonts.ts";

/**
 * macOS only: Copy and Paste in the menu bar take Cmd+C and Cmd+V before a text field sees them.
 * Hands them back to the focused field; returns false when no field has the focus.
 */
export function editFocusedText(paste: boolean): boolean {
  if (detectWorkbenchPlatform() !== "mac") return false;
  const focused = document.activeElement;
  const field = focused instanceof HTMLTextAreaElement
    || (focused instanceof HTMLInputElement && !["checkbox", "radio", "button"].includes(focused.type));
  if (field) void invoke("native_text_edit", { paste });
  return field;
}
