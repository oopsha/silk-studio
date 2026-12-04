import { describe, expect, it, vi } from "vitest";
import { createWindowCloseHandler } from "./windowCloseHandler";

const closeEvent = () => ({ preventDefault: vi.fn() });

describe("window close handler", () => {
  it("keeps the window open, without saving, when the user declines", async () => {
    const beforeClose = vi.fn(async () => {});
    const handle = createWindowCloseHandler({ canClose: async () => false, beforeClose });
    const event = closeEvent();
    await handle(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(beforeClose).not.toHaveBeenCalled();
  });

  it("ignores a second request while the question is open, then closes once allowed", async () => {
    let answer!: (allowed: boolean) => void;
    const beforeClose = vi.fn(async () => {});
    const handle = createWindowCloseHandler({
      canClose: () => new Promise((resolve) => { answer = resolve; }),
      beforeClose,
    });
    const first = closeEvent();
    const pending = handle(first);
    const second = closeEvent();
    await handle(second);
    expect(second.preventDefault).toHaveBeenCalled();

    answer(true);
    await pending;
    expect(first.preventDefault).not.toHaveBeenCalled();
    expect(beforeClose).toHaveBeenCalledTimes(1);
  });
});
