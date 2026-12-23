const WINDOW_ZOOM_STORAGE_KEY = "foreman:window-zoom";

export const WINDOW_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

const zoomListeners = new Set<() => void>();
let indicatorTimer: ReturnType<typeof setTimeout> | null = null;
let indicatorEl: HTMLDivElement | null = null;

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(2, Math.max(0.5, value));
}

export function readWindowZoom(): number {
  if (typeof window === "undefined") return 1;
  try {
    const raw = sessionStorage.getItem(WINDOW_ZOOM_STORAGE_KEY);
    if (!raw) return 1;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 2 ? parsed : 1;
  } catch {
    return 1;
  }
}

function showZoomIndicator(zoom: number): void {
  if (typeof document === "undefined" || !document.body) return;
  if (!indicatorEl) {
    indicatorEl = document.createElement("div");
    indicatorEl.setAttribute("role", "status");
    indicatorEl.setAttribute("aria-live", "polite");
    indicatorEl.style.cssText =
      "position:fixed;top:3rem;right:1rem;z-index:9999;pointer-events:none;" +
      "border-radius:0.5rem;border:1px solid var(--border);background:var(--popover);" +
      "color:var(--popover-foreground);padding:0.25rem 0.625rem;font-size:12px;" +
      "font-weight:600;font-variant-numeric:tabular-nums;box-shadow:0 8px 24px rgba(0,0,0,0.35);" +
      "transition:opacity 150ms ease;";
    document.body.appendChild(indicatorEl);
  }
  indicatorEl.textContent = `${Math.round(zoom * 100)}%`;
  indicatorEl.style.opacity = "1";
  if (indicatorTimer !== null) clearTimeout(indicatorTimer);
  indicatorTimer = setTimeout(() => {
    if (indicatorEl) indicatorEl.style.opacity = "0";
    indicatorTimer = null;
  }, 900);
}

export function setWindowZoom(next: number, options?: { readonly showIndicator?: boolean }): number {
  const clamped = clampZoom(next);
  if (typeof window !== "undefined") {
    try {
      if (clamped === 1) sessionStorage.removeItem(WINDOW_ZOOM_STORAGE_KEY);
      else sessionStorage.setItem(WINDOW_ZOOM_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage restrictions.
    }
  }
  for (const listener of zoomListeners) listener();
  if (options?.showIndicator !== false) {
    showZoomIndicator(clamped);
  }
  return clamped;
}

export function stepWindowZoom(direction: 1 | -1): number {
  const current = readWindowZoom();
  if (direction > 0) {
    const next = WINDOW_ZOOM_STEPS.find((step) => step > current + 0.001) ?? WINDOW_ZOOM_STEPS.at(-1)!;
    return setWindowZoom(next);
  }
  for (let i = WINDOW_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = WINDOW_ZOOM_STEPS[i]!;
    if (step < current - 0.001) {
      return setWindowZoom(step);
    }
  }
  return setWindowZoom(WINDOW_ZOOM_STEPS[0]);
}

export function resetWindowZoom(): number {
  return setWindowZoom(1);
}

export function subscribeWindowZoom(listener: () => void): () => void {
  zoomListeners.add(listener);
  return () => {
    zoomListeners.delete(listener);
  };
}

let installed = false;

/**
 * Intercepts browser-level Ctrl/Cmd +/-/0 (and Ctrl+Wheel outside canvases) so zoom
 * applies per window via sessionStorage instead of Firefox/Chrome's shared per-origin zoom.
 */
export function installPerWindowZoom(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) return;
    if (
      event.key === "+" ||
      event.key === "=" ||
      event.code === "Equal" ||
      event.code === "NumpadAdd"
    ) {
      event.preventDefault();
      stepWindowZoom(1);
      return;
    }
    if (
      event.key === "-" ||
      event.key === "_" ||
      event.code === "Minus" ||
      event.code === "NumpadSubtract"
    ) {
      event.preventDefault();
      stepWindowZoom(-1);
      return;
    }
    if (!event.shiftKey && (event.key === "0" || event.code === "Digit0" || event.code === "Numpad0")) {
      event.preventDefault();
      resetWindowZoom();
    }
  });

  let lastWheelZoomAt = 0;
  window.addEventListener(
    "wheel",
    (event) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey)) return;
      if (event.deltaY === 0) return;
      event.preventDefault();
      const now = Date.now();
      if (now - lastWheelZoomAt < 120) return;
      lastWheelZoomAt = now;
      stepWindowZoom(event.deltaY < 0 ? 1 : -1);
    },
    { passive: false },
  );
}
