import { describe, expect, it } from "vite-plus/test";
import { resolveTouchDoubleTap } from "./touchDoubleTap";

describe("resolveTouchDoubleTap", () => {
  it("triggers on two quick nearby touch taps with small finger wobble", () => {
    const first = resolveTouchDoubleTap(null, {
      x: 120,
      y: 240,
      downTime: 1000,
      upTime: 1060,
      maxMove: 4,
    });
    expect(first.triggered).toBe(false);
    expect(first.next).toEqual({ x: 120, y: 240, time: 1060 });

    const second = resolveTouchDoubleTap(first.next, {
      x: 135,
      y: 252,
      downTime: 1240,
      upTime: 1300,
      maxMove: 8,
    });
    expect(second).toEqual({ triggered: true, next: null });
  });

  it("does not trigger when taps are too far apart in time or distance", () => {
    const first = resolveTouchDoubleTap(null, {
      x: 100,
      y: 100,
      downTime: 1000,
      upTime: 1050,
      maxMove: 2,
    });

    const slow = resolveTouchDoubleTap(first.next, {
      x: 102,
      y: 102,
      downTime: 1500,
      upTime: 1560,
      maxMove: 2,
    });
    expect(slow.triggered).toBe(false);
    expect(slow.next).toEqual({ x: 102, y: 102, time: 1560 });

    const far = resolveTouchDoubleTap(first.next, {
      x: 180,
      y: 100,
      downTime: 1200,
      upTime: 1250,
      maxMove: 2,
    });
    expect(far.triggered).toBe(false);
    expect(far.next).toEqual({ x: 180, y: 100, time: 1250 });
  });

  it("rejects drags and long presses and resets pending state", () => {
    const first = resolveTouchDoubleTap(null, {
      x: 100,
      y: 100,
      downTime: 1000,
      upTime: 1050,
      maxMove: 1,
    });

    const drag = resolveTouchDoubleTap(first.next, {
      x: 105,
      y: 105,
      downTime: 1180,
      upTime: 1260,
      maxMove: 20,
    });
    expect(drag).toEqual({ triggered: false, next: null });

    const hold = resolveTouchDoubleTap(first.next, {
      x: 100,
      y: 100,
      downTime: 1180,
      upTime: 1550,
      maxMove: 2,
    });
    expect(hold).toEqual({ triggered: false, next: null });
  });
});
