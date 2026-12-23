import { SILK_CHAT_DROP_ATTR } from "@silk-studio/workbench/components/layout/SecondarySidebar/chatDropTarget.ts";
import { tKey } from "@silk-studio/workbench/platform/i18n/activeLocale.ts";
import { AiChatService } from "@silk-studio/workbench/services/ai/aiChatService.ts";
import type { MetadataObjectKind } from "@silk-studio/db-protocol";
import { ConnectionService } from "../connection/connectionService";
import { getConnectionDriver } from "../connection/connectionTypes";

const DROP_CLASS = "secondary-sidebar--drop";

type ChatReferenceKind = "connection" | "database" | "schema" | MetadataObjectKind;

/**
 * Text that stands for an Explorer item in a chat question. The AI system prompt
 * (aiContextService) explains this format to the model — change both together.
 */
export function formatChatReference(
  kind: ChatReferenceKind,
  profileId: string,
  path?: string,
): string | undefined {
  const profile = ConnectionService.getProfile(profileId);
  if (!profile) return undefined;
  // "Oracle (ojdbc11)" → "Oracle": the driver version means nothing in a question.
  const dbms = getConnectionDriver(profile.driverId).label.replace(/\s*\(.*\)$/, "");
  const target = path ? `${profile.name} / ${path}` : `${profile.name} · ${dbms}`;
  return `[${tKey(`app.ai.reference.${kind}`)}: ${target}]`;
}

function resolveChatPanel(x: number, y: number): Element | null {
  return document.elementFromPoint(x, y)?.closest(`[${SILK_CHAT_DROP_ATTR}]`) ?? null;
}

let hovered: Element | null = null;

/** Highlights the chat panel while something droppable is over it; null ends the drag. */
export function updateChatDropHover(point: { clientX: number; clientY: number } | null): void {
  const panel = point ? resolveChatPanel(point.clientX, point.clientY) : null;
  if (panel === hovered) return;
  hovered?.classList.remove(DROP_CLASS);
  panel?.classList.add(DROP_CLASS);
  hovered = panel;
}

/** Puts the reference into the chat input. False when the drop was not on the chat panel. */
export function dropIntoChat(
  reference: string | undefined,
  point: { clientX: number; clientY: number },
): boolean {
  if (!reference || !resolveChatPanel(point.clientX, point.clientY)) return false;
  AiChatService.insertIntoDraft(reference);
  return true;
}
