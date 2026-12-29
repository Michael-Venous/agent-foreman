import { describe, expect, it } from "vite-plus/test";
import { deviceNotes, deviceReading, deviceState, staleMinutes } from "./deviceState";
import type { Device } from "./SessionOverview";

const device = (id: string, patch: Partial<Device> = {}): Device => ({
  id,
  holder: null,
  waiting: [],
  ...patch,
});
const job = { session: "s", task: "render" } as unknown as NonNullable<Device["holder"]>;
const texts = (d: Device, metrics = {}) => deviceNotes([d], metrics).map((n) => n.text);

describe("device state", () => {
  it("tells a board grant, a job and a hold apart", () => {
    const label = (d: Device) => deviceState(d, deviceReading(d, {})).label;
    expect(label(device("3090"))).toBe("Unreserved");
    expect(label(device("3090", { given: "“Reel”" }))).toBe("Assigned · no job");
    expect(label(device("3090", { given: "“Reel”", utilization: 60 }))).toBe("In use");
    expect(label(device("3090", { holder: job }))).toBe("Reserved");
    expect(label(device("3090", { holder: { ...job, autoHold: true } }))).toBe("Auto-hold");
    expect(label(device("3090", { personal: 1 }))).toBe("Yours");
    expect(label(device("3090", { personal: 1, holder: job }))).toBe("Waiting for handoff");
  });

  it("only mentions devices that are idle while assigned, held or out of reach", () => {
    expect(texts(device("3090"))).toEqual([]);
    expect(texts(device("3090", { holder: job, given: "“Reel”" }))).toEqual([]);
    expect(texts(device("3090", { given: "“Reel”", utilization: 60 }))).toEqual([]);
    expect(texts(device("3090", { given: "“Reel”" }))).toEqual(["3090 Ti idle"]);
    expect(texts(device("4060", { personal: 1 }))).toEqual(["4060 Ti held"]);
    // The render PC's load comes from its own reading.
    const render = device("3080", { given: "“Reel”" });
    expect(texts(render, { render: { cards: { 3080: { utilization: 80 } } } })).toEqual([]);
    expect(texts(render, { render: null })).toEqual(["3080 Ti offline"]);
    // A laptop that sleeps while nothing needs it is no news.
    expect(texts(device("laptop"), { laptop: null })).toEqual([]);
  });

  it("marks a reading that stopped being renewed", () => {
    expect(staleMinutes(1_000, 61_000)).toBeNull();
    expect(staleMinutes(1_000, 241_000)).toBe(4);
    expect(staleMinutes(null, 241_000)).toBeNull();
  });
});
