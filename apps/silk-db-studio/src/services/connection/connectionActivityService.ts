/**
 * Records a session being (re)opened on behalf of a running request, so that the "running"
 * indicator can say why it is taking long. Only the latest event per connection is kept; a
 * consumer shows it when it happened during its own run.
 */
export type ConnectionActivityPhase = "connecting" | "connected" | "reconnecting" | "reconnected";

export type ConnectionActivity = { phase: ConnectionActivityPhase; at: number };

const latest = new Map<string, ConnectionActivity>();
const listeners = new Set<() => void>();

export const ConnectionActivityService = {
  report(connectionId: string, phase: ConnectionActivityPhase): void {
    latest.set(connectionId, { phase, at: Date.now() });
    listeners.forEach((listener) => listener());
  },
  get(connectionId: string): ConnectionActivity | undefined {
    return latest.get(connectionId);
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
