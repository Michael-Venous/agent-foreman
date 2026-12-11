import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

export const NODES_POPOUT_NAME = "foreman-nodes";
const CHANNEL_NAME = "foreman-nodes-control";
const OWNER_STORAGE_KEY = "foreman:window-owner-id";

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

export type NodesBridgeMessage = OpenThreadMessage | ActiveThreadMessage;

export function getForemanWindowId(): string {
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
  const ownerId = getForemanWindowId();
  return `/graph?owner=${encodeURIComponent(ownerId)}`;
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
      window.opener.focus();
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
    const ownerId = getForemanWindowId();
    const seenNonces = new Set<string>();

    const handlePayload = (data: unknown) => {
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
    if (isNodesPopoutWindow()) return;
    const ownerId = getForemanWindowId();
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
