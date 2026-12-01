import { useEffect, useState, useSyncExternalStore } from "react";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import type { MessageKey } from "@silk-studio/workbench/platform/i18n/i18nService.ts";
import {
  ConnectionActivityService,
  type ConnectionActivityPhase,
} from "../connection/connectionActivityService";

/** Run start per key, kept outside the component so a remount mid-run keeps the clock. */
const runStartedAt = new Map<string, number>();

const PHASE_KEYS: Record<ConnectionActivityPhase, MessageKey> = {
  connecting: "app.query.connectingNote",
  connected: "app.query.connectedNote",
  reconnecting: "app.query.reconnectingNote",
  reconnected: "app.query.reconnectedNote",
};

/**
 * What to show beside a "running" message: the elapsed time (m:ss), and what happened to the
 * connection during this run. Both are null when idle.
 */
export function useRunProgress(
  key: string,
  running: boolean,
  connectionId: string | null | undefined,
): { elapsed: string | null; connectionNote: string | null } {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const activity = useSyncExternalStore(
    ConnectionActivityService.subscribe,
    () => (connectionId ? ConnectionActivityService.get(connectionId) : undefined),
    () => undefined,
  );
  if (running && !runStartedAt.has(key)) runStartedAt.set(key, Date.now());
  useEffect(() => {
    if (!running) {
      runStartedAt.delete(key);
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [key, running]);

  const startedAt = runStartedAt.get(key);
  if (!running || startedAt === undefined) return { elapsed: null, connectionNote: null };
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return {
    elapsed: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
    // The run may start connecting just before the first render records its start time.
    connectionNote: activity && activity.at >= startedAt - 1000 ? t(PHASE_KEYS[activity.phase]) : null,
  };
}
