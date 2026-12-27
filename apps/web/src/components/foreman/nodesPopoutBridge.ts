import { useNavigate } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";

export const NODES_POPOUT_NAME = "foreman-nodes";
export const SYSTEMS_POPOUT_NAME = "foreman-systems";
export const TASKS_POPOUT_NAME = "foreman-tasks";
export const CHAT_POPOUT_PREFIX = "foreman-chat-";
const CHANNEL_NAME = "foreman-nodes-control";
const OWNER_STORAGE_KEY = "foreman:window-owner-id";
const WINDOW_PIN_STORAGE_KEY = "foreman:window-pinned";

const pinListeners = new Set<() => void>();

export function isChatPopoutWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (window.name.startsWith(CHAT_POPOUT_PREFIX)) return true;
  try {
    return new URLSearchParams(window.location.search).get("pinned") === "1";
  } catch {
    return false;
  }
}

export function isSystemsPopoutWindow(): boolean {
  return (
    typeof window !== "undefined" &&
    (window.name === SYSTEMS_POPOUT_NAME ||
      (window.location.pathname === "/systems" &&
        new URLSearchParams(window.location.search).get("popout") === "1"))
  );
}

export function readWindowPinned(): boolean {
  if (typeof window === "undefined") return false;
  // Pop-outs inherit the opener's window ID and even an explicit "unpinned" preference.
  if (isSystemsPopoutWindow() || isTasksPopoutWindow()) return true;
  try {
    const stored = sessionStorage.getItem(WINDOW_PIN_STORAGE_KEY);
    if (stored === "1") return true;
    if (stored === "0") return false;
  } catch {
    // Ignore storage restrictions.
  }
  return isChatPopoutWindow();
}

export function setWindowPinned(pinned: boolean): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.setItem(WINDOW_PIN_STORAGE_KEY, pinned ? "1" : "0");
  } catch {
    // Ignore storage restrictions.
  }
  for (const listener of pinListeners) listener();
}

function subscribeWindowPinned(listener: () => void): () => void {
  pinListeners.add(listener);
  return () => {
    pinListeners.delete(listener);
  };
}

export function useWindowPinned(): readonly [boolean, (pinned: boolean) => void] {
  const pinned = useSyncExternalStore(subscribeWindowPinned, readWindowPinned, () => false);
  return [pinned, setWindowPinned] as const;
}

export interface OpenThreadMessage {
  readonly type: "foreman:open-thread";
  readonly environmentId: string;
  readonly threadId: string;
  readonly targetOwnerId: string | null;
  readonly nonce: string;
}

export interface ActiveThreadMessage {
  readonly type: "foreman:active-thread";
  readonly ownerId: string;
  readonly threadId: string | null;
}

export interface GraphUpdatedMessage {
  readonly type: "foreman:graph-updated";
  readonly workspaceId: string;
  readonly sourceWindowId: string;
}

export type NodesBridgeMessage = OpenThreadMessage | ActiveThreadMessage | GraphUpdatedMessage;

export function getT3WindowId(): string {
  try {
    const existing = sessionStorage.getItem(OWNER_STORAGE_KEY);
    if (existing) return existing;
    const id = crypto.randomUUID();
    sessionStorage.setItem(OWNER_STORAGE_KEY, id);
    return id;
  } catch {
    return "main";
  }
}

export function isNodesPopoutWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (window.name === NODES_POPOUT_NAME) return true;
  try {
    return new URLSearchParams(window.location.search).has("owner");
  } catch {
    return false;
  }
}

export function getNodesPopoutOwnerId(): string | null {
  try {
    return new URLSearchParams(window.location.search).get("owner");
  } catch {
    return null;
  }
}

export function openNodesPopoutUrl(): string {
  const ownerId = getT3WindowId();
  return `/graph?owner=${encodeURIComponent(ownerId)}`;
}

export function openSystemsPopout(): Window | null {
  if (typeof window === "undefined") return null;
  const win = window.open("/systems?popout=1", SYSTEMS_POPOUT_NAME, "popup,width=760,height=780");
  if (win) win.focus();
  return win;
}

export function isTasksPopoutWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (window.name === TASKS_POPOUT_NAME) return true;
  try {
    return (
      window.location.pathname === "/tasks" &&
      new URLSearchParams(window.location.search).has("owner")
    );
  } catch {
    return false;
  }
}

export function openTasksPopout(): Window | null {
  if (typeof window === "undefined") return null;
  const ownerId = getT3WindowId();
  const win = window.open(
    `/tasks?owner=${encodeURIComponent(ownerId)}`,
    TASKS_POPOUT_NAME,
    "popup,width=560,height=840",
  );
  if (win) win.focus();
  return win;
}

export function threadUrl(environmentId: string, threadId: string): string {
  return `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

export function openThreadInNewWindow(environmentId: string, threadId: string): void {
  if (typeof window === "undefined") return;
  const url = `${threadUrl(environmentId, threadId)}?pinned=1`;
  const win = window.open(url, `${CHAT_POPOUT_PREFIX}${threadId}`, "popup,width=1200,height=860");
  if (win) {
    win.focus();
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * When called from the Nodes popout window, tells the exact owning chat window
 * to navigate to `(environmentId, threadId)` while keeping Nodes open.
 * Returns `true` if delegated to the owning window, `false` if this window should navigate itself.
 */
export function openThreadInOwnerWindow(environmentId: string, threadId: string): boolean {
  if (!isNodesPopoutWindow()) return false;
  const targetOwnerId = getNodesPopoutOwnerId();
  const payload: OpenThreadMessage = {
    type: "foreman:open-thread",
    environmentId,
    threadId,
    targetOwnerId,
    nonce: crypto.randomUUID(),
  };

  let sentToOpener = false;
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
      sentToOpener = true;
    }
  } catch {
    // Opener may be inaccessible; fall back to BroadcastChannel.
  }

  let sentToChannel = false;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(CHANNEL_NAME);
      ch.postMessage(payload);
      ch.close();
      sentToChannel = true;
    }
  } catch {
    // BroadcastChannel unavailable.
  }

  return sentToOpener || sentToChannel;
}

/**
 * Mounted in the main chat layout (`_chat.tsx`). Listens for navigation commands
 * from the Nodes popout window and broadcasts the active thread ID back to Nodes.
 */
export function useNodesPopoutController(activeThreadId: string | null) {
  const navigate = useNavigate();

  useEffect(() => {
    if (isNodesPopoutWindow()) return;
    const ownerId = getT3WindowId();
    const seenNonces = new Set<string>();

    const handlePayload = (data: unknown) => {
      if (readWindowPinned()) return;
      if (!data || typeof data !== "object") return;
      const msg = data as Partial<OpenThreadMessage>;
      if (msg.type !== "foreman:open-thread") return;
      if (typeof msg.environmentId !== "string" || typeof msg.threadId !== "string") return;
      if (msg.targetOwnerId && msg.targetOwnerId !== ownerId) return;
      if (msg.nonce) {
        if (seenNonces.has(msg.nonce)) return;
        seenNonces.add(msg.nonce);
        if (seenNonces.size > 64) {
          const first = seenNonces.values().next().value;
          if (first) seenNonces.delete(first);
        }
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: msg.environmentId,
          threadId: msg.threadId,
        },
      });
      try {
        window.focus();
      } catch {
        // Ignore browser focus restrictions.
      }
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      handlePayload(event.data);
    };
    window.addEventListener("message", onWindowMessage);

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = (event) => handlePayload(event.data);
      }
    } catch {
      channel = null;
    }

    return () => {
      window.removeEventListener("message", onWindowMessage);
      channel?.close();
    };
  }, [navigate]);

  // Broadcast active thread to Nodes popout so it can highlight the currently open chat.
  useEffect(() => {
    if (isNodesPopoutWindow() || readWindowPinned()) return;
    const ownerId = getT3WindowId();
    try {
      if (typeof BroadcastChannel !== "undefined") {
        const ch = new BroadcastChannel(CHANNEL_NAME);
        const msg: ActiveThreadMessage = {
          type: "foreman:active-thread",
          ownerId,
          threadId: activeThreadId,
        };
        ch.postMessage(msg);
        ch.close();
      }
    } catch {
      // Ignore BroadcastChannel errors.
    }
  }, [activeThreadId]);
}

export function subscribeOwnerActiveThread(
  onActiveThread: (threadId: string | null) => void,
): () => void {
  if (!isNodesPopoutWindow() || typeof BroadcastChannel === "undefined") {
    return () => {};
  }
  const targetOwnerId = getNodesPopoutOwnerId();
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event) => {
      const data = event.data as Partial<ActiveThreadMessage> | null;
      if (!data || data.type !== "foreman:active-thread") return;
      if (targetOwnerId && data.ownerId !== targetOwnerId) return;
      onActiveThread(typeof data.threadId === "string" ? data.threadId : null);
    };
  } catch {
    return () => {};
  }
  return () => channel?.close();
}

const GRAPH_UPDATED_EVENT = "foreman:graph-updated";

export function broadcastNodeGraphUpdated(workspaceId: string): void {
  if (typeof window === "undefined") return;
  const sourceWindowId = getT3WindowId();
  const payload: GraphUpdatedMessage = {
    type: "foreman:graph-updated",
    workspaceId,
    sourceWindowId,
  };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(CHANNEL_NAME);
      ch.postMessage(payload);
      ch.close();
    }
  } catch {
    // Ignore BroadcastChannel errors.
  }
  try {
    window.dispatchEvent(new CustomEvent(GRAPH_UPDATED_EVENT, { detail: { workspaceId } }));
  } catch {
    // Ignore CustomEvent errors.
  }
}

export function subscribeNodeGraphUpdated(onUpdated: (workspaceId: string) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const selfWindowId = getT3WindowId();
  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (event) => {
        const data = event.data as Partial<GraphUpdatedMessage> | null;
        if (!data || data.type !== "foreman:graph-updated") return;
        if (data.sourceWindowId === selfWindowId) return;
        if (typeof data.workspaceId === "string") onUpdated(data.workspaceId);
      };
    }
  } catch {
    channel = null;
  }
  const onLocalEvent = (event: Event) => {
    const detail = (event as CustomEvent<{ readonly workspaceId?: string }>).detail;
    if (typeof detail?.workspaceId === "string") onUpdated(detail.workspaceId);
  };
  window.addEventListener(GRAPH_UPDATED_EVENT, onLocalEvent);
  return () => {
    window.removeEventListener(GRAPH_UPDATED_EVENT, onLocalEvent);
    channel?.close();
  };
}
