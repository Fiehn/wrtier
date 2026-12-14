// The handlers listening for each event, in one place for an adapter to hand its events to: each
// adapter takes in every event once, and the hub gives it to whoever listens (`backend.on`).

import type { EventName, Payload } from "./table";

export type Hub = {
  /** `fn` gets what each `event` carries, until the function given back is called. */
  on<E extends EventName>(event: E, fn: (payload: Payload<E>) => void): () => void;
  /** Gives `payload` to every handler listening for `event` now. */
  emit<E extends EventName>(event: E, payload: Payload<E>): void;
};

export function createHub(): Hub {
  const listening = new Map<EventName, Set<{ fn: (payload: never) => void }>>();
  return {
    on(event, fn) {
      // Wrapped, so the same function given twice listens twice, and each stops on its own.
      const entry = { fn };
      const set = listening.get(event) ?? new Set();
      listening.set(event, set.add(entry));
      return () => void set.delete(entry);
    },
    emit(event, payload) {
      // A copy: a handler that stops listening (or starts) while it runs changes nothing here.
      for (const { fn } of [...(listening.get(event) ?? [])]) fn(payload as never);
    },
  };
}
