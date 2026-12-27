import { describe, expect, it } from "vite-plus/test";

import { isLongCheckText, isLongDeviationList, parseDeviationMessage } from "./checkFormat";

describe("checkFormat", () => {
  it("parses semicolon-joined 'Made differently from what you agreed' messages into labeled bullets", () => {
    const raw =
      "Made differently from what you agreed: Raw render matches or beats NR: Tone is about 14% closer, but pixel diff stayed flat (0.0530 vs 0.0514). No blind side by side was run; I compared stills myself.; Four-way comparison of the same frames: The fourth picture is the earlier look with NR on the old speed ramp.; Every camera angle checked for track edges: I checked eight frames plus a 48-frame clip.; Smoke motion blur: It stays on as a deliberate choice.. Is that what you want?";
    const parsed = parseDeviationMessage(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.intro).toBe("What fell short");
    expect(parsed!.footer).toBe("Is that what you want?");
    expect(parsed!.items.length).toBe(4);
    expect(parsed!.items[0]).toMatchObject({
      label: "Raw render matches or beats NR",
      detail: expect.stringContaining("Tone is about 14% closer"),
    });
    expect(parsed!.items.at(-1)).toEqual({
      label: "Smoke motion blur",
      detail: "It stays on as a deliberate choice.",
    });
    expect(isLongDeviationList(parsed!)).toBe(true);
  });

  it("only highlights outstanding parts after an exact partial answer", () => {
    const text =
      "Made differently from what you agreed: Paint: Too warm; Wheels: Good tread; little side detail.";
    expect(parseDeviationMessage(text, ["Wheels"])?.items).toEqual([
      { label: "Wheels", detail: "Good tread; little side detail." },
    ]);
    expect(parseDeviationMessage(text, ["unknown"])?.items).toHaveLength(2);
  });

  it("returns null for ordinary messages and detects long check text", () => {
    expect(parseDeviationMessage("Check lighting on shot 3")).toBeNull();
    expect(isLongCheckText("Short message")).toBe(false);
    expect(isLongCheckText("a\nb\nc\nd\ne")).toBe(true);
    expect(isLongCheckText("x".repeat(250))).toBe(true);
  });
});
