/**
 * The window's single close-request handler. There must be only one: Tauri's wrapper destroys the
 * window after any `onCloseRequested` listener that does not prevent the event, so a second
 * listener would close the window while the first is still asking the user.
 */
export function createWindowCloseHandler(options: {
  /** Resolves false to keep the window open. */
  canClose?: () => Promise<boolean>;
  beforeClose: () => Promise<void>;
}): (event: { preventDefault: () => void }) => Promise<void> {
  let asking = false;
  let closing = false;

  return async (event) => {
    if (closing) return;
    if (asking) {
      // A repeated request while the question is open must not close the window.
      event.preventDefault();
      return;
    }

    asking = true;
    let allowed = true;
    try {
      allowed = (await options.canClose?.()) ?? true;
    } catch (error) {
      // A broken check must not make the application impossible to close.
      console.warn("[silk.window] close check failed", error);
    } finally {
      asking = false;
    }
    if (!allowed) {
      event.preventDefault();
      return;
    }

    closing = true;
    await options.beforeClose();
  };
}
