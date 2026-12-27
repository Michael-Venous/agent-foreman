import { reservationDevices, type ReservationDevice } from "@t3tools/shared/reservationDevices";
import { useState } from "react";

export const deviceNames: Record<string, string> = {
  "4060": "4060 Ti",
  "3090": "3090 Ti",
  "3080": "3080 Ti",
  "7600": "RX 7600",
  mac: "Mac mini",
  laptop: "Laptop",
  colab: "Google Colab",
} satisfies Record<ReservationDevice, string>;
const devices: string[] = [...reservationDevices];
export type HardwarePolicy = {
  allowed?: string[];
  priority?: Record<string, number>;
  profile?: boolean;
};

type Draft = { hardware: HardwarePolicy; home: string };

function summary({ hardware, home }: Draft) {
  const allowed = hardware.allowed ?? devices;
  const ranks = Object.entries(hardware.priority ?? {}).map(
    ([id, n]) => deviceNames[id] + " P" + n,
  );
  return (
    [
      allowed.length === 0
        ? "No device"
        : allowed.length === 1
          ? deviceNames[allowed[0]!] + " only"
          : allowed.length < devices.length
            ? allowed.length + " allowed"
            : "",
      ...ranks,
      home && !ranks.length ? deviceNames[home] + " first" : "",
      hardware.profile ? "Profiling" : "",
    ]
      .filter(Boolean)
      .join(" · ") || "Shared"
  );
}

export function SessionHardware({
  value,
  save,
}: {
  value: Draft;
  save: (patch: Draft) => Promise<void>;
}) {
  const [draft, edit] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const { hardware, home } = draft ?? value;
  const allowed = hardware.allowed ?? devices;
  const priorities = hardware.priority ?? {};
  function setDevice(id: string, level: string) {
    const next =
      level === "off"
        ? allowed.filter((n) => n !== id)
        : devices.filter((n) => allowed.includes(n) || n === id);
    const priority = { ...priorities };
    if (Number(level) > 0) priority[id] = Number(level);
    else delete priority[id];
    edit({
      home: next.includes(home) ? home : "",
      hardware: { ...hardware, allowed: next, priority },
    });
  }
  async function apply() {
    if (!draft || busy) return;
    setBusy(true);
    setFailure("");
    try {
      await save(draft);
      edit(null);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "Unable to save hardware policy");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="text-xs">
      <summary className="cursor-pointer py-1 font-medium">Hardware · {summary(value)}</summary>
      <fieldset disabled={busy} className="mt-2 space-y-2">
        <p className="text-muted-foreground">
          Applies to this session and its workers, and to queued jobs too. A goal task uses the
          devices planned on the board instead. P3 puts this session's jobs on that device first.
        </p>
        {devices.map((id) => (
          <div key={id} className="flex items-center gap-2">
            <label htmlFor={"device-" + id} className="flex-1">
              {deviceNames[id]}
            </label>
            <button
              type="button"
              aria-label={"Pin only " + deviceNames[id]}
              className="rounded px-2 py-1.5 text-muted-foreground hover:bg-accent"
              onClick={() =>
                edit({
                  home: id,
                  hardware: {
                    ...hardware,
                    allowed: [id],
                    priority: priorities[id] ? { [id]: priorities[id] } : {},
                  },
                })
              }
            >
              Only
            </button>
            <select
              id={"device-" + id}
              className="h-8 w-28 rounded border border-border bg-background px-2"
              value={allowed.includes(id) ? String(priorities[id] ?? 0) : "off"}
              onChange={(e) => setDevice(id, e.target.value)}
            >
              <option value="0">{id === "colab" ? "On request" : "Shared"}</option>
              <option value="1">P1</option>
              <option value="2">P2</option>
              <option value="3">P3 · First</option>
              <option value="off">Excluded</option>
            </select>
          </div>
        ))}
        {allowed.length > 1 && (
          <label className="flex items-center justify-between">
            First choice
            <select
              className="h-8 rounded border border-border bg-background px-2"
              value={home}
              onChange={(e) => edit({ hardware, home: e.target.value })}
            >
              <option value="">Automatic</option>
              {allowed.map((id) => (
                <option key={id} value={id}>
                  {deviceNames[id]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex cursor-pointer items-center gap-2 py-1">
          <input
            type="checkbox"
            checked={!!hardware.profile}
            onChange={(e) => edit({ home, hardware: { ...hardware, profile: e.target.checked } })}
          />
          Profiling · short batches, limited queue
        </label>
        {failure && (
          <p role="alert" className="text-rose-400">
            {failure}
          </p>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            className="mr-auto rounded px-2 py-1.5 hover:bg-accent"
            onClick={() => edit({ home: "", hardware: {} })}
          >
            Reset
          </button>
          {draft && (
            <button
              type="button"
              className="rounded px-2 py-1.5 hover:bg-accent"
              onClick={() => {
                edit(null);
                setFailure("");
              }}
            >
              Cancel
            </button>
          )}
          <button
            type="button"
            className="rounded bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-40"
            disabled={!draft}
            onClick={() => void apply()}
          >
            {busy ? "Saving…" : "Apply"}
          </button>
        </div>
      </fieldset>
    </details>
  );
}
