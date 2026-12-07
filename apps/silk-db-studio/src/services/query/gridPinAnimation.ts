import type { ApplyColumnStateParams, GridApi } from "ag-grid-community";

// `animate` comes from the `queryResult.pinAnimation` setting. AG Grid has no pin-only switch for
// column move animation, so when it is off the animation is suppressed just for the pin change and
// restored once the (otherwise animated) layout update has settled.
export function applyPinState(api: GridApi, params: ApplyColumnStateParams, animate = true): void {
  if (animate) {
    api.applyColumnState(params);
    return;
  }
  api.setGridOption("suppressColumnMoveAnimation", true);
  api.applyColumnState(params);
  window.setTimeout(() => {
    if (!api.isDestroyed()) api.setGridOption("suppressColumnMoveAnimation", false);
  }, 400);
}
