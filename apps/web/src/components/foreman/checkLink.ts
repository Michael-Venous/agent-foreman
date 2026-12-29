import { useNavigate } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";
import type { Goal } from "./goalsStore";
import { pausedToCheck, toCheck, type OwnerNeed } from "./goalStatus";

/** The card a notification or link points at, until Nodes has shown it. */
let wanted: string | null =
  typeof window !== "undefined" && window.location.pathname === "/graph"
    ? new URLSearchParams(window.location.search).get("check")
    : null;
const listeners = new Set<() => void>();

export function wantCheck(key: string | null) {
  if (key === wanted) return;
  wanted = key;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useWantedCheck = () =>
  useSyncExternalStore(
    subscribe,
    () => wanted,
    () => null,
  );

/** Where that card is now: its key in the open list, or a line on why it isn't there. */
export function placeOfCheck(
  goals: readonly Goal[],
  key: string,
): { readonly card: string } | { readonly notice: string } {
  const found = (needs: readonly OwnerNeed[]) =>
    // A later result can have taken it in.
    needs.find((n) => n.key === key || n.previews?.some((p) => p.id === key));
  const need = found(toCheck(goals));
  if (need) return { card: need.key };
  return {
    notice: found(pausedToCheck(goals))
      ? "Its goal is paused, so this can wait"
      : "Already settled",
  };
}

/** Lets a tapped notification show its card in this window instead of a new one. */
export function useCheckLinks() {
  const navigate = useNavigate();
  useEffect(() => {
    // Missing without HTTPS.
    const worker = navigator.serviceWorker as ServiceWorkerContainer | undefined;
    if (!worker) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { readonly type?: unknown; readonly check?: unknown } | null;
      if (data?.type !== "open-check" || typeof data.check !== "string") return;
      event.ports[0]?.postMessage(true);
      wantCheck(data.check);
      void navigate({ to: "/graph" });
    };
    worker.addEventListener("message", onMessage);
    worker.startMessages();
    return () => worker.removeEventListener("message", onMessage);
  }, [navigate]);
}
