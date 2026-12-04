import { useMemo, useSyncExternalStore } from "react";
import { ConnectionTransactionService } from "./connectionTransactionService";

/** Connections that currently have uncommitted changes. */
export function usePendingConnectionIds(): string[] {
  // A joined string keeps the snapshot stable between changes.
  const joined = useSyncExternalStore(
    (listener) => ConnectionTransactionService.onDidChange(listener),
    () => ConnectionTransactionService.getPendingIds().join("\n"),
    () => "",
  );
  return useMemo(() => (joined ? joined.split("\n") : []), [joined]);
}
