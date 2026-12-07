import type { MouseEvent as ReactMouseEvent } from "react";

const MARKER_SELECTOR =
  ".ag-header-cell.ag-header-cell-last-left-pinned:not(.ag-floating-filter):not([col-id='__rowNum']):not([col-id='__row_number'])";
// The pin is a CSS pseudo-element (right: 10px, ~11px wide), which cannot carry a tooltip itself.
// So the header cell gets a native `title` only while the pointer is over that area.
const MARKER_HIT_WIDTH = 28;

export function syncPinnedMarkerTitle(event: ReactMouseEvent<HTMLElement>, text: string): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const cell = target.closest<HTMLElement>(MARKER_SELECTOR);
  if (!cell) return;
  const onMarker = cell.getBoundingClientRect().right - event.clientX <= MARKER_HIT_WIDTH;
  if (onMarker) {
    if (cell.title !== text) cell.title = text;
  } else if (cell.title === text) {
    cell.removeAttribute("title");
  }
}
