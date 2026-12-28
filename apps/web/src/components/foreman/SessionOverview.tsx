import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronRightIcon,
  CpuIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useDelegatedUnderParent, useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { deviceNames as names } from "./deviceNames";
import { SessionHardware, type HardwarePolicy } from "./HardwarePolicy";
import { pollJson, requestJson } from "./nodeGraphApi";
import { activity, groups, listedSessions, type Group } from "./sessionActivity";

type Brief = {
  id: string;
  objective: string;
  milestone?: string;
  milestoneAt?: number;
  latest: string;
  updated: string | null;
  request: string;
  handoff: boolean;
  blocking: boolean;
  question: string;
  mode: "personal" | "lean" | "bare";
  started: boolean;
  home: string;
  hardware: HardwarePolicy;
  steps: { text: string; status: string }[];
  notes: string[];
};
type Job = {
  lease?: string | null;
  contact: string;
  session: string;
  task: string;
  eta: number | null;
  borrowed: boolean;
  priority?: number;
  profile?: boolean;
  position?: number;
  duration?: number;
  waitSeconds?: number | null;
  queued?: number;
  root?: string;
  job?: string;
  autoHold?: boolean;
  holdSource?: string | null;
  clearsAt?: number | null;
};
export type Device = {
  notebook?: {
    state: "active" | "signed-in" | "closed" | "blocked" | "unconfirmed";
    at: number;
    gpu?: string | null;
    rate?: number | null;
  } | null;
  personal?: number | null;
  stopDelivery?: string | null;
  /** The goal task it belongs to. Every other session's jobs are refused. */
  given?: string | null;
  temperature?: number | null;
  id: string;
  holder: Job | null;
  waiting: Job[];
  used?: number;
  total?: number;
  utilization?: number | null;
  busy?: boolean;
};
export type Coverage = {
  minutes: number;
  percent: number;
  gap: number;
  estimates: number;
  count: number;
};
type Resources = {
  coverage?: Record<string, Coverage> | null;
  devices: Device[] | null;
  remote: Device | null;
  at?: number | null;
  refreshing?: boolean;
};
// Reopening within moments paints straight away instead of starting blank.
let lastResources: { value: Resources; seen: number } | undefined;
const colors: Record<Group, string> = {
  "Needs you": "text-amber-400",
  Review: "text-sky-400",
  Working: "text-violet-400",
  Waiting: "text-orange-400",
  Idle: "text-muted-foreground",
};
export function saveBrief(
  id: string,
  patch: { mode?: string; objective?: string; home?: string; hardware?: HardwarePolicy },
) {
  return requestJson("/api/foreman/brief", {
    method: "POST",
    body: JSON.stringify({ id, ...patch }),
  });
}
function seenAt(key: string) {
  try {
    return Number(localStorage.getItem("t3:brief:" + key)) || 0;
  } catch {
    return 0;
  }
}
function elapsed(ms: number) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  return m < 1
    ? "now"
    : m < 60
      ? m + "m"
      : m < 1440
        ? Math.floor(m / 60) + "h"
        : Math.floor(m / 1440) + "d";
}

export function useResources(enabled = true, version = 0, interval = 10000) {
  const [data, set] = useState<Resources | undefined>(() =>
    lastResources && Date.now() - lastResources.seen < 30_000 ? lastResources.value : undefined,
  );
  useEffect(() => {
    if (!enabled) return;
    return pollJson<Resources>(
      "/api/foreman/resources",
      interval,
      (value) => {
        if (value.devices) lastResources = { value, seen: Date.now() };
        set((prev) =>
          value.devices !== null || !prev?.devices
            ? value
            : { ...value, devices: prev.devices, at: prev.at ?? null },
        );
      },
      () => set((prev) => (prev?.devices ? prev : { devices: null, remote: null })),
    );
  }, [enabled, version, interval]);
  return data;
}
export function devicesOf(data?: Resources) {
  const devices = data?.devices ?? [];
  const includeRemote =
    data?.remote !== null &&
    data?.remote !== undefined &&
    !devices.some((d) => d.id === data.remote!.id);
  return includeRemote ? [...devices, data.remote!] : devices;
}

function Hardware({
  resources,
  onInspect,
}: {
  resources: Resources | undefined;
  onInspect: (id: string) => void;
}) {
  const devices = devicesOf(resources);
  const job = (j: Job) =>
    [
      j.session,
      j.task,
      j.priority ? "P" + j.priority : "",
      j.profile ? "profiling" : "",
      j.borrowed ? "borrowed" : "",
      j.waitSeconds != null
        ? j.waitSeconds < 60
          ? "under 1m est."
          : "~" + Math.ceil(j.waitSeconds / 60) + "m wait"
        : j.queued
          ? "waiting " + elapsed(Date.now() - j.queued)
          : "",
      j.queued && j.duration ? Math.ceil(j.duration / 60) + "m job" : "",
      j.eta ? (j.eta < Date.now() ? "over ETA" : "~" + elapsed(j.eta - Date.now()) + " left") : "",
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <details className="border-b border-border px-4 py-3">
      <summary className="cursor-pointer text-xs font-medium">
        <CpuIcon className="mr-2 inline size-4" />
        Resources{" "}
        <span className="ml-2 text-muted-foreground">
          {!resources
            ? "Checking…"
            : devices.length
              ? devices.filter((d) => d.holder || d.busy || d.personal).length + " busy"
              : "Unavailable"}
        </span>
      </summary>
      {devices.map((d) => (
        <div key={d.id} className="mt-3 text-xs">
          <div className="flex items-center justify-between gap-3">
            <b>{names[d.id]}</b>
            <span className="text-muted-foreground">
              {d.total ? `${((d.used ?? 0) / 1024).toFixed(1)} GB · ${d.utilization}% · ` : ""}
              {d.personal
                ? d.holder
                  ? "Handoff pending"
                  : "Yours"
                : d.holder
                  ? d.holder.autoHold
                    ? "Auto-hold"
                    : "Reserved"
                  : d.busy
                    ? "In use"
                    : d.given
                      ? "Assigned · no job"
                      : "Free"}
            </span>
          </div>
          {d.given && <div className="text-xs text-muted-foreground">Belongs to {d.given}</div>}
          {[...(d.holder ? [d.holder] : []), ...d.waiting].map((j, i) => (
            <button
              type="button"
              key={i}
              disabled={!j.contact}
              onClick={() => onInspect(j.contact)}
              className="mt-1 block break-words text-left text-muted-foreground enabled:hover:text-primary"
            >
              {j === d.holder ? "" : j.position ? "#" + j.position + " · " : "Queued · "}
              {job(j)}
            </button>
          ))}
        </div>
      ))}
      {resources && !resources.remote ? (
        <p className="mt-2 text-xs text-muted-foreground">Render PC status unavailable</p>
      ) : null}
      {resources && !resources.devices ? (
        <p className="mt-2 text-xs text-muted-foreground">Local locks unavailable</p>
      ) : null}
    </details>
  );
}

export function SessionOverview({
  initial,
  onClose,
  onOpen,
}: {
  initial: string;
  onClose: () => void;
  onOpen: (environmentId: EnvironmentId, id: ThreadId) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const primary = usePrimaryEnvironmentId();
  const all = useVisibleThreadShells();
  const delegated = useDelegatedUnderParent();
  const sessions = useMemo(() => listedSessions(all, delegated), [all, delegated]);
  const [expanded, setExpanded] = useState<string | undefined>(initial);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [version, refresh] = useState(0);
  const [briefs, setBriefs] = useState<Record<string, Brief>>({});
  const [idle, showIdle] = useState(false);
  const [now, setNow] = useState(Date.now);
  const resources = useResources();
  const devices = devicesOf(resources);
  const localIds = JSON.stringify(
    sessions
      .filter((s) => s.environmentId === primary)
      .map((s) => s.id)
      .sort(),
  );
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const ids = JSON.parse(localIds) as string[];
    let stop = false;
    let pending = false;
    async function load() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const next: Record<string, Brief> = {};
        for (let i = 0; i < ids.length; i += 100) {
          const response = await requestJson<{ rows: Brief[] }>("/api/foreman/briefs", {
            method: "POST",
            body: JSON.stringify({ ids: ids.slice(i, i + 100) }),
          });
          if (stop) return;
          for (const b of response.rows) next[b.id] = b;
        }
        if (!stop) {
          setBriefs(next);
          setError("");
          setNow(Date.now());
        }
      } catch {
        if (!stop) setError("Briefs unavailable. Showing live session states.");
      } finally {
        pending = false;
      }
    }
    void load();
    const timer = window.setInterval(load, 12000);
    document.addEventListener("visibilitychange", load);
    return () => {
      stop = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [localIds, version]);
  const rows = sessions
    .map((s) => {
      const b = s.environmentId === primary ? briefs[s.id] : undefined;
      const key = s.environmentId + ":" + s.id;
      const seen = Math.max(seenAt(key), Date.parse(s.lastVisitedAt ?? "") || 0);
      const { group, label } = activity(s, seen);
      const owns = (j: Job | null) =>
        j?.root === s.id ||
        j?.contact === s.id ||
        (!!j?.contact && all.some((c) => c.id === j.contact && c.lineage.rootThreadId === s.id));
      const held = devices.filter((d) => owns(d.holder));
      const waiting = devices.find((d) => d.waiting.some(owns));
      const state = waiting && !held.length && group === "Working" ? "Waiting" : group;
      const messageTime = Date.parse(b?.updated ?? "") || 0;
      const at = Math.max(b?.milestoneAt ?? 0, messageTime);
      const summary = b?.milestone && (b.milestoneAt ?? 0) >= messageTime ? b.milestone : b?.latest;
      return { s, b, key, seen, group: state, label, held, waiting, at, summary };
    })
    .filter(({ s, b }) =>
      [s.title, b?.objective, b?.request]
        .join(" ")
        .toLowerCase()
        .includes(search.toLowerCase().trim()),
    )
    .sort((a, b) => b.s.updatedAt.localeCompare(a.s.updatedAt));
  const selected = rows.find((r) => r.s.id === expanded);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded) return;
    scroll.current?.scrollTo(0, 0);
    if (selected)
      try {
        localStorage.setItem("t3:brief:" + selected.key, String(Date.now()));
      } catch {}
  }, [expanded, selected?.key]);
  const inspect = (id: string) => {
    const match = all.find((s) => s.id === id);
    setSearch("");
    setExpanded(match?.lineage.rootThreadId ?? id);
    showIdle(true);
  };
  const save = async (id: string, patch: Parameters<typeof saveBrief>[1]) => {
    try {
      await saveBrief(id, patch);
      refresh((v) => v + 1);
    } catch (e) {
      setError(String(e));
    }
  };
  const renderRow = ({
    s,
    b,
    key,
    seen,
    group,
    label,
    held,
    waiting,
    at,
    summary,
  }: (typeof rows)[number]) => {
    const open = expanded === s.id;
    const objective = b?.objective || s.goal?.objective || b?.request;
    const step = b?.steps.find((t) => t.status === "running")?.text;
    const action = group === "Needs you";
    return (
      <div
        key={key}
        className={
          open
            ? "rounded-xl border border-primary/35 bg-primary/5"
            : "border-b border-border/50 last:border-0"
        }
      >
        <button
          type="button"
          className="block w-full rounded-lg px-3 py-3 text-left hover:bg-accent/50"
          aria-expanded={open}
          onClick={() => {
            setExpanded(open ? undefined : s.id);
          }}
        >
          <div className="flex items-center gap-2">
            {at > seen && !open ? (
              <span title="New update" className="size-1.5 shrink-0 rounded-full bg-sky-400" />
            ) : null}
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{s.title}</span>
            <span className="text-[11px] text-muted-foreground">
              {elapsed(now - Date.parse(s.updatedAt))}
            </span>
            <ChevronRightIcon className={open ? "size-4 rotate-90" : "size-4"} />
          </div>
          <div className={"mt-1 text-xs " + colors[group]}>
            {waiting && group === "Waiting" ? "Waiting" : label}
            {b?.blocking === false && action ? " · Can keep working" : ""}
            {held.map((d) => " · " + names[d.id])}
            {waiting ? " · Queued for " + names[waiting.id] : ""}
          </div>
          {!open && (
            <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
              {(action && b?.question) ||
                step ||
                (group === "Review" && summary) ||
                objective ||
                summary}
            </p>
          )}
        </button>
        {open && (
          <div className="space-y-3 px-3 pb-3 text-[13px] leading-5 [overflow-wrap:anywhere]">
            {action && b?.question && (
              <div className="rounded-lg bg-amber-500/10 p-2 text-amber-500">{b.question}</div>
            )}
            <div className="flex items-start gap-2">
              <div className="flex-1">
                <div className="text-xs text-muted-foreground">
                  {!b?.objective && !s.goal?.objective ? "Latest request" : "Objective"}
                </div>
                {objective || s.title}
              </div>
              {b && (
                <button
                  aria-label="Edit objective"
                  className="p-2 hover:text-primary"
                  onClick={() => {
                    const v = window.prompt("Pin an objective for this session", objective ?? "");
                    if (v !== null) void save(s.id, { objective: v });
                  }}
                >
                  <PencilIcon className="size-3.5" />
                </button>
              )}
            </div>
            {b?.steps.length ? (
              <div>
                {b.steps.map((t, i) => (
                  <div
                    key={i}
                    className={
                      "flex items-start gap-2 " +
                      (t.status === "completed" ? "text-muted-foreground" : "")
                    }
                  >
                    {t.status === "completed" ? (
                      <CheckIcon className="mt-1 size-3.5 shrink-0" />
                    ) : (
                      <span className={t.status === "running" ? "text-violet-400" : ""}>
                        {t.status === "running" ? "●" : "○"}
                      </span>
                    )}
                    {t.text}
                  </div>
                ))}
              </div>
            ) : null}
            {summary && (
              <div>
                <div className="text-xs text-muted-foreground">
                  Latest update · {elapsed(now - at)}
                </div>
                {summary}
              </div>
            )}
            {b?.notes.map((n, i) => (
              <div key={i} className="border-l-2 border-amber-400/60 pl-2 text-muted-foreground">
                {n}
              </div>
            ))}
            {all
              .filter(
                (c) =>
                  c.lineage.parentThreadId === s.id &&
                  c.lineage.relationshipToParent === "subagent" &&
                  !c.archivedAt &&
                  activity(c).group !== "Idle",
              )
              .map((c) => (
                <div key={c.id} className="text-xs text-muted-foreground">
                  ↳ {c.title} · {activity(c).label}
                </div>
              ))}
            {b && (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer capitalize">Context · {b.mode}</summary>
                <p className="my-2">
                  {b.mode === "bare"
                    ? "Only this local conversation. No hub, tools or handoff."
                    : b.mode === "lean"
                      ? "Native provider and project instructions. T3 Code tools are off."
                      : "Project and personal instructions, T3 Code tools and shared resources. Hub files are read as needed."}
                </p>
                {b.handoff && <p className="my-2">This run includes a provider handoff.</p>}
                {b.mode === "personal" && <p className="my-2">Hub entry · ~/Assistant/INDEX.md</p>}
                {!b.started && b.mode !== "bare" && (
                  <select
                    aria-label="Session context"
                    value={b.mode}
                    onChange={(e) => void save(s.id, { mode: e.target.value })}
                    className="rounded border bg-background p-1"
                  >
                    <option value="personal">Personal</option>
                    <option value="lean">Lean</option>
                  </select>
                )}
              </details>
            )}
            {b?.mode === "personal" && (
              <SessionHardware
                value={{ hardware: b.hardware ?? {}, home: b.home }}
                save={async (patch) => {
                  await saveBrief(s.id, patch);
                  setBriefs((prev) => ({ ...prev, [s.id]: { ...b, ...patch } }));
                  refresh((v) => v + 1);
                }}
              />
            )}
            <button
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary py-2 text-xs font-medium text-primary-foreground"
              onClick={() => {
                onClose();
                onOpen(s.environmentId, s.id);
              }}
            >
              {action ? "Respond in chat" : "Open chat"}
              <ArrowUpRightIcon className="size-4" />
            </button>
          </div>
        )}
      </div>
    );
  };
  return createPortal(
    <dialog
      ref={ref}
      aria-label="Session brief"
      data-graph-ui
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 m-0 mt-auto max-h-[88dvh] w-full max-w-none rounded-t-2xl border border-border bg-popover p-0 text-popover-foreground shadow-2xl backdrop:bg-black/50 sm:my-auto sm:mr-4 sm:ml-auto sm:max-h-[92dvh] sm:max-w-md sm:rounded-2xl"
    >
      <div className="flex max-h-[88dvh] flex-col pb-[env(safe-area-inset-bottom)]">
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <h2 className="text-base font-semibold">Session brief</h2>
          <button
            aria-label="Close session brief"
            autoFocus
            onClick={onClose}
            className="rounded-lg p-2 hover:bg-accent"
          >
            <XIcon className="size-4" />
          </button>
        </div>
        <div className="px-4 pb-2">
          <input
            type="search"
            value={search}
            placeholder="Find a session…"
            onChange={(e) => setSearch(e.target.value)}
            className="h-9 w-full rounded-lg border border-border bg-background px-3 text-base sm:text-sm"
          />
        </div>
        <div ref={scroll} className="min-h-0 overflow-y-auto overscroll-contain">
          {error && <p className="px-4 py-2 text-xs text-amber-500">{error}</p>}
          {selected && <div className="mx-3 my-2">{renderRow(selected)}</div>}
          <Hardware resources={resources} onInspect={inspect} />
          <div className="px-3 pb-3">
            {groups.map((g) => {
              const list = rows.filter((r) => r.group === g && r !== selected);
              if (!list.length) return null;
              const fold = g === "Idle" && !search;
              return (
                <section key={g}>
                  <h3 className={"px-3 pt-4 pb-1 text-xs font-semibold " + colors[g]}>
                    {fold ? (
                      <button className="w-full text-left" onClick={() => showIdle(!idle)}>
                        Idle · {list.length} {idle ? "−" : "+"}
                      </button>
                    ) : (
                      g + " · " + list.length
                    )}
                  </h3>
                  {(!fold || idle) && list.map(renderRow)}
                </section>
              );
            })}
            {!rows.length && (
              <p className="p-4 text-sm text-muted-foreground">No matching sessions</p>
            )}
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
