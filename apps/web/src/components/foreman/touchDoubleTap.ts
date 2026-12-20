export interface TouchTapRecord {
  readonly x: number;
  readonly y: number;
  readonly time: number;
}

export interface TouchTapCandidate {
  readonly x: number;
  readonly y: number;
  readonly downTime: number;
  readonly upTime: number;
  readonly maxMove: number;
}

export const TOUCH_DOUBLE_TAP_MAX_GAP_MS = 380;
export const TOUCH_DOUBLE_TAP_MAX_DURATION_MS = 320;
export const TOUCH_DOUBLE_TAP_MAX_MOVE_PX = 12;
export const TOUCH_DOUBLE_TAP_MAX_DISTANCE_PX = 36;

export function resolveTouchDoubleTap(
  previous: TouchTapRecord | null,
  tap: TouchTapCandidate,
): { readonly triggered: boolean; readonly next: TouchTapRecord | null } {
  if (
    tap.maxMove > TOUCH_DOUBLE_TAP_MAX_MOVE_PX ||
    tap.upTime - tap.downTime > TOUCH_DOUBLE_TAP_MAX_DURATION_MS
  ) {
    return { triggered: false, next: null };
  }
  if (
    previous !== null &&
    tap.downTime - previous.time <= TOUCH_DOUBLE_TAP_MAX_GAP_MS &&
    Math.hypot(tap.x - previous.x, tap.y - previous.y) <= TOUCH_DOUBLE_TAP_MAX_DISTANCE_PX
  ) {
    return { triggered: true, next: null };
  }
  return {
    triggered: false,
    next: { x: tap.x, y: tap.y, time: tap.upTime },
  };
}
