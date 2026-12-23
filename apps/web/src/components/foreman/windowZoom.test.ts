import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  readWindowZoom,
  resetWindowZoom,
  setWindowZoom,
  stepWindowZoom,
} from "./windowZoom";

function installMemorySessionStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
  Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: mockStorage, configurable: true });
  return store;
}

describe("windowZoom", () => {
  beforeEach(() => {
    installMemorySessionStorage();
    resetWindowZoom();
  });

  it("steps zoom up, down, clamps, and resets independently in sessionStorage", () => {
    expect(readWindowZoom()).toBe(1);
    expect(stepWindowZoom(1)).toBe(1.1);
    expect(stepWindowZoom(1)).toBe(1.25);
    expect(stepWindowZoom(-1)).toBe(1.1);
    expect(stepWindowZoom(-1)).toBe(1);
    expect(stepWindowZoom(-1)).toBe(0.9);
    expect(setWindowZoom(5)).toBe(2);
    expect(stepWindowZoom(1)).toBe(2);
    expect(setWindowZoom(0.1)).toBe(0.5);
    expect(stepWindowZoom(-1)).toBe(0.5);
    expect(resetWindowZoom()).toBe(1);
    expect(readWindowZoom()).toBe(1);
  });
});
