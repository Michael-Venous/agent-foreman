import { isHardwarePolicy } from "./HardwarePolicy.ts";
import { describe, expect, it } from "vite-plus/test";
import { resourceCommand, sessionMode, updateBrief } from "./SessionBrief.ts";

describe("session context", () => {
  it("keeps bare chats isolated, even with a saved personal preference", () => {
    const personal = { getMeta: () => "personal" };
    expect(sessionMode(personal, "a", "qwen-bare")).toBe("bare");
    expect(sessionMode(null, "a", "opencode")).toBe("personal");
    expect(sessionMode(personal, "a", "opencode")).toBe("personal");
    expect(sessionMode(null, "a", "codex")).toBe("personal");
    expect(sessionMode({ getMeta: () => "lean" }, "a", "codex")).toBe("lean");
  });
  it("preserves the objective on a partial milestone update", () => {
    const data = new Map<string, string>();
    const store = {
      getMeta: (key: string) => data.get(key) ?? null,
      setMeta: (key: string, value: string) => data.set(key, value),
      listScratchlist: () => [],
    };
    updateBrief(store, "a", "Ship the patch");
    updateBrief(store, "a", undefined, "Tests passed");
    expect(JSON.parse(data.get("brief:a")!)).toMatchObject({
      objective: "Ship the patch",
      milestone: "Tests passed",
    });
  });
  it("quotes shell-sensitive task labels and contact ids", () => {
    expect(resourceCommand("test id", "4060", "Bob's $scene", "3m")).toBe(
      "gpu run 4060 --contact 'test id' -l 'Bob'\\''s $scene' --eta 3m --",
    );
  });
});

describe("session hardware", () => {
  it("rejects empty, unknown, duplicate and contradictory assignments", () => {
    for (const bad of [
      { allowed: [] },
      { allowed: ["fake"] },
      { allowed: ["3090", "3090"] },
      { allowed: ["4060"], priority: { "3090": 2 } },
      { priority: { "3080": 4 } },
      { profile: "yes" },
      { priority: { "7600": 1.5 } },
    ])
      expect(isHardwarePolicy(bad)).toBe(false);
    expect(
      isHardwarePolicy({
        allowed: ["4060", "7600", "cpu"],
        priority: { "4060": 3, cpu: 2 },
        profile: true,
      }),
    ).toBe(true);
    expect(isHardwarePolicy({})).toBe(true);
  });
  it("returns a bounded asynchronous profile command with the caller attached", () => {
    expect(resourceCommand("root", "cpu", "pass", "2m", true, true)).toBe(
      "gpu submit cpu --profile --contact 'root' -l 'pass' --eta 2m --",
    );
  });
});
