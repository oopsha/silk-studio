import type { GridApi, IRowNode } from "ag-grid-community";

/**
 * While a cell range is dragged out, selects the rows it covers (display order), so that the
 * painted range and the rows acted on (delete, copy rows) are the same. `keep` holds the rows
 * that were already selected when a Ctrl/Cmd drag started.
 */
export function selectDraggedRows<Row>(
  api: GridApi<Row>,
  fromRowIndex: number,
  toRowIndex: number,
  keep: IRowNode<Row>[],
): void {
  const nodes = new Set(keep);
  for (let index = Math.min(fromRowIndex, toRowIndex); index <= Math.max(fromRowIndex, toRowIndex); index += 1) {
    const node = api.getDisplayedRowAtIndex(index);
    if (node) nodes.add(node);
  }
  api.deselectAll();
  api.setNodesSelected({ nodes: [...nodes], newValue: true });
}
