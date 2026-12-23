/**
 * Pointer-based Connections explorer → SQL editor / AI chat drag session.
 * Avoids HTML5 DnD so it works alongside Tauri native OS file-drop
 * (dragDropEnabled / onDragDropEvent) on Windows WebView2.
 */

import { dropIntoChat, updateChatDropHover } from "./chatDrop";

export type SilkExplorerObjectDragPayload = {
  schemaName: string;
  objectName: string;
  kind?: string;
  profileId?: string;
  /** Catalog/database name (SQL Server) the object belongs to, when known. */
  databaseName?: string;
};

export function encodeExplorerObjectDrag(
  payload: SilkExplorerObjectDragPayload,
): string {
  return JSON.stringify(payload);
}

export function decodeExplorerObjectDrag(
  raw: string,
): SilkExplorerObjectDragPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SilkExplorerObjectDragPayload>;
    const schemaName = parsed.schemaName?.trim();
    const objectName = parsed.objectName?.trim();
    if (!schemaName || !objectName) return null;
    return {
      schemaName,
      objectName,
      kind: parsed.kind,
      profileId: parsed.profileId,
      databaseName: parsed.databaseName,
    };
  } catch {
    return null;
  }
}

type ActiveDrag = {
  /** Null for schemas and databases, which only the chat accepts. */
  payload: SilkExplorerObjectDragPayload | null;
  chatReference: string | undefined;
  label: string;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  suppressClick: boolean;
  ghost: HTMLDivElement | null;
};

const DRAG_THRESHOLD_PX = 4;
/** Drop target marker on the editor column (see AppShell). */
export const SILK_EDITOR_DROP_ATTR = "data-silk-editor-drop";
/** Which editor group a drop target belongs to (see EditorGroupsView). */
export const SILK_EDITOR_DROP_GROUP_ATTR = "data-silk-editor-drop-group";

let activeDrag: ActiveDrag | null = null;
let listenersAttached = false;
/** Sticky until the next click-check after a drag gesture. */
let suppressNextClick = false;

function ensureGhost(label: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "silk-explorer-drag-ghost";
  el.textContent = label;
  el.setAttribute("aria-hidden", "true");
  el.style.pointerEvents = "none";
  document.body.appendChild(el);
  return el;
}

function positionGhost(ghost: HTMLDivElement, x: number, y: number): void {
  ghost.style.transform = `translate(${x + 12}px, ${y + 12}px)`;
}

function removeGhost(ghost: HTMLDivElement | null): void {
  ghost?.remove();
}

function clearDrag(): void {
  if (!activeDrag) return;
  removeGhost(activeDrag.ghost);
  dragCallbacks.onDragMove?.(null);
  updateChatDropHover(null);
  document.documentElement.classList.remove("silk-explorer-dragging");
  activeDrag = null;
}

/** Returns the target's editor group id, or `null` if not over a drop target. */
function resolveEditorDropTarget(clientX: number, clientY: number): string | null {
  const el = document.elementFromPoint(clientX, clientY);
  const target = el?.closest(`[${SILK_EDITOR_DROP_ATTR}]`);
  if (!target) return null;
  return target.getAttribute(SILK_EDITOR_DROP_GROUP_ATTR);
}

function onPointerMove(event: PointerEvent): void {
  if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;

  const dx = event.clientX - activeDrag.startX;
  const dy = event.clientY - activeDrag.startY;
  if (
    !activeDrag.active &&
    dx * dx + dy * dy >= DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX
  ) {
    activeDrag.active = true;
    activeDrag.suppressClick = true;
    suppressNextClick = true;
    document.documentElement.classList.add("silk-explorer-dragging");
    activeDrag.ghost = ensureGhost(activeDrag.label);
  }

  if (!activeDrag.active || !activeDrag.ghost) return;
  event.preventDefault();
  positionGhost(activeDrag.ghost, event.clientX, event.clientY);
  const point = { clientX: event.clientX, clientY: event.clientY };
  if (activeDrag.payload) dragCallbacks.onDragMove?.(point);
  if (activeDrag.chatReference) updateChatDropHover(point);
}

/** A click caused by the drag itself comes right after pointerup; later ones are real clicks. */
function resetClickSuppressionSoon(): void {
  setTimeout(() => {
    suppressNextClick = false;
  }, 0);
}

function onPointerUp(event: PointerEvent): void {
  if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;

  const drag = activeDrag;
  const groupId = drag.active
    ? resolveEditorDropTarget(event.clientX, event.clientY)
    : null;
  const dropped = groupId !== null ? drag.payload : null;

  clearDrag();
  detachListeners();
  resetClickSuppressionSoon();
  if (drag.active && dropIntoChat(drag.chatReference, event)) return;

  if (dropped) {
    const { onExplorerObjectDrop } = dragCallbacks;
    onExplorerObjectDrop?.(dropped, groupId, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
  }
}

function onPointerCancel(event: PointerEvent): void {
  if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
  clearDrag();
  detachListeners();
}

function attachListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);
}

function detachListeners(): void {
  if (!listenersAttached) return;
  listenersAttached = false;
  window.removeEventListener("pointermove", onPointerMove);
  window.removeEventListener("pointerup", onPointerUp);
  window.removeEventListener("pointercancel", onPointerCancel);
}

export type ExplorerDragPoint = { clientX: number; clientY: number };

type DropHandler = (
  payload: SilkExplorerObjectDragPayload,
  groupId: string | null,
  point: ExplorerDragPoint,
) => void;

type DragCallbacks = {
  onExplorerObjectDrop?: DropHandler;
  /** Pointer position while dragging; null once the drag ends. */
  onDragMove?: (point: ExplorerDragPoint | null) => void;
};

const dragCallbacks: DragCallbacks = {};

/** Register how a completed explorer→editor drop should insert SQL. */
export function setExplorerObjectDropHandler(
  handler: DropHandler | null,
  onDragMove?: DragCallbacks["onDragMove"],
): void {
  dragCallbacks.onExplorerObjectDrop = handler ?? undefined;
  dragCallbacks.onDragMove = onDragMove;
}

/**
 * Begin tracking a potential object drag from the explorer tree.
 * Call from `pointerdown` on an object row (primary button only).
 */
export function beginExplorerObjectPointerDrag(input: {
  payload: SilkExplorerObjectDragPayload | null;
  chatReference?: string;
  label: string;
  pointerId: number;
  clientX: number;
  clientY: number;
}): void {
  clearDrag();
  activeDrag = {
    payload: input.payload,
    chatReference: input.chatReference,
    label: input.label,
    pointerId: input.pointerId,
    startX: input.clientX,
    startY: input.clientY,
    active: false,
    suppressClick: false,
    ghost: null,
  };
  attachListeners();
}

/** True when the last pointer interaction should not fire a click (consumes flag). */
export function shouldSuppressExplorerObjectClick(): boolean {
  if (!suppressNextClick) return false;
  suppressNextClick = false;
  return true;
}

export function peekExplorerObjectDrag(): SilkExplorerObjectDragPayload | null {
  return activeDrag?.active ? activeDrag.payload : null;
}
