import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CpuIcon, ExternalLinkIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import { gpuName } from "./deviceNames";
import {
  deviceReading,
  deviceState,
  machines,
  type DeviceState,
  type Metrics,
  type Reading,
} from "./deviceState";
import { pollJson, requestJson } from "./nodeGraphApi";
import { isSystemsPopoutWindow, openSystemsPopout } from "./nodesPopoutBridge";
import { useResources, type Coverage, type Device } from "./SessionOverview";

type Snapshot = {
  metrics: Metrics;
  canManage: boolean;
  refreshing?: boolean;
};
let lastSnapshot: { value: Snapshot; seen: number } | undefined;
const gb = (mib: number) => (mib / 1024).toFixed(1);

function badgeTone(device: Device, state: DeviceState): { pill: string; dot: string | null } {
  if (device.personal) {
    return {
      pill: "bg-sky-500/12 text-sky-600 ring-1 ring-inset ring-sky-500/25 dark:text-sky-400",
      dot: "bg-sky-500",
    };
  }
  if (device.holder) {
    return device.holder.autoHold
      ? {
          pill: "bg-amber-500/12 text-amber-600 ring-1 ring-inset ring-amber-500/25 dark:text-amber-400",
          dot: "bg-amber-500",
        }
      : {
          pill: "bg-violet-500/12 text-violet-600 ring-1 ring-inset ring-violet-500/25 dark:text-violet-400",
          dot: "bg-violet-500",
        };
  }
  if (state.label === "In use") {
    return {
      pill: "bg-emerald-500/12 text-emerald-600 ring-1 ring-inset ring-emerald-500/25 dark:text-emerald-400",
      dot: "bg-emerald-500",
    };
  }
  if (device.given) {
    return {
      pill: "bg-sky-500/8 text-sky-600 ring-1 ring-inset ring-sky-500/20 dark:text-sky-400",
      dot: "bg-sky-500/60",
    };
  }
  return {
    pill: "bg-muted/60 text-muted-foreground",
    dot: null,
  };
}

function NotebookReading({ status }: { status: Device["notebook"] }) {
  if (!status) return <span>L4 preferred · No recent runtime report</span>;
  const label =
    status.state === "active"
      ? [status.gpu, status.rate != null ? status.rate + " units/h" : ""]
          .filter(Boolean)
          .join(" · ")
      : {
          "signed-in": "Signed in",
          closed: "Runtime closed",
          blocked: "Sign-in or allocation blocked",
          unconfirmed: "Check runtime shutdown",
        }[status.state];
  return (
    <span>
      Last report · {label} ·{" "}
      {new Date(status.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
    </span>
  );
}

function DeviceRow({
  coverage,
  device,
  metric,
  checking,
  manage,
  refresh,
}: {
  device: Device;
  coverage?: Coverage | undefined;
  metric?: Reading | undefined;
  checking: boolean;
  manage: boolean;
  refresh: () => void;
}) {
  const threads = useVisibleThreadShells();
  const primary = usePrimaryEnvironmentId();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [delivery, setSent] = useState("");
  const sent =
    delivery ||
    (device.stopDelivery
      ? device.stopDelivery === "queued"
        ? "Request queued"
        : "Stop requested"
      : "");
  const [choose, setChoose] = useState(false);
  const [recipient, setRecipient] = useState("");
  const holder = device.holder;
  const active = threads.filter((t) => t.environmentId === primary && !t.archivedAt);
  const linked =
    active.find((t) => t.id === holder?.contact) ?? active.find((t) => t.id === holder?.root);
  const mine = !!device.personal;
  const name = device.id === "colab" ? "Notebook GPU slot" : gpuName(device.id);
  const state = deviceState(device, metric);
  const tone = badgeTone(device, state);
  const now = Date.now();
  const etaOverdue = !!(holder?.eta && holder.eta < now);
  const etaLabel = holder?.eta
    ? etaOverdue
      ? "Over ETA"
      : "ETA " +
        new Date(holder.eta).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
        })
    : holder?.autoHold && holder.clearsAt
      ? holder.clearsAt <= now
        ? "Clearing soon"
        : "Clears ~" +
          new Date(holder.clearsAt).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          })
      : "";

  const gpuPct =
    metric?.utilization != null ? Math.min(100, Math.max(0, Math.round(metric.utilization))) : null;
  const hasVram = !!(metric?.total && metric.total > 0);
  const vramUsed = Math.max(0, metric?.used ?? 0);
  const vramPct = hasVram ? Math.min(100, Math.max(0, (vramUsed / metric!.total!) * 100)) : 0;
  const vramBarColor =
    vramPct >= 92 ? "bg-rose-500" : vramPct >= 80 ? "bg-amber-500" : "bg-violet-500/85";

  const request = async (action: "reserve" | "release" | "stop") => {
    if (action === "stop" && !linked && !recipient) {
      setChoose(true);
      return;
    }
    setPending(action);
    setError("");
    try {
      const result = await requestJson<{ delivery?: string }>("/api/foreman/resources/control", {
        method: "POST",
        body: JSON.stringify({
          action,
          device: device.id,
          lease: holder?.lease,
          recipient: recipient || undefined,
        }),
      });
      if (action === "stop") {
        setSent(result.delivery === "queued" ? "Request queued" : "Stop requested");
        setChoose(false);
      }
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      refresh();
    } finally {
      setPending("");
    }
  };

  return (
    <div className="space-y-2.5 px-3.5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold tracking-tight text-foreground">{name}</span>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none",
              tone.pill,
            )}
          >
            {tone.dot ? <span className={cn("size-1.5 rounded-full", tone.dot)} aria-hidden /> : null}
            {state.label}
          </span>
        </div>
        {manage && (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label={(mine ? "Release " : "Reserve ") + name}
              disabled={!!pending}
              onClick={() => void request(mine ? "release" : "reserve")}
              className={cn(
                "h-7 rounded-md border px-2.5 text-[11px] font-medium transition-colors disabled:opacity-60",
                mine
                  ? "border-sky-500/35 bg-sky-500/10 text-sky-600 hover:bg-sky-500/20 dark:text-sky-400"
                  : "border-border/80 bg-transparent text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground",
              )}
            >
              {pending && pending !== "stop" ? "Updating…" : mine ? "Release" : "Reserve"}
            </button>
            {holder?.lease && (
              <button
                type="button"
                title="Ask the agent to stop safely and release this device"
                aria-label={"Request stop on " + name}
                disabled={!!pending || !!sent || (choose && !recipient)}
                onClick={() => void request("stop")}
                className="h-7 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 text-[11px] font-medium text-rose-600 transition-colors hover:bg-rose-500/20 disabled:opacity-60 dark:text-rose-400"
              >
                {sent || (pending === "stop" ? "Sending…" : choose ? "Send request" : "Stop")}
              </button>
            )}
          </div>
        )}
      </div>

      {device.id === "colab" ? (
        <div className="text-[11px] text-muted-foreground">
          <NotebookReading status={device.notebook} />
        </div>
      ) : gpuPct != null ? (
        <div className={cn("grid gap-4", hasVram ? "grid-cols-2" : "grid-cols-1")}>
          <div className={cn(!hasVram && "max-w-[14rem]")}>
            <div className="flex items-baseline justify-between gap-2 text-[11px] tabular-nums">
              <span className="text-muted-foreground">GPU</span>
              <span className={gpuPct > 5 ? "font-medium text-foreground" : "text-muted-foreground"}>
                {gpuPct}%
                {metric?.temperature != null ? " · " + Math.round(metric.temperature) + "°C" : ""}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={name + " GPU utilization"}
              aria-valuenow={gpuPct}
              aria-valuemin={0}
              aria-valuemax={100}
              className="mt-1 h-1 overflow-hidden rounded-full bg-muted/70"
            >
              <div
                className="h-full rounded-full bg-sky-500 transition-[width] duration-300"
                style={{ width: (gpuPct >= 1 ? gpuPct : 0) + "%" }}
              />
            </div>
          </div>
          {hasVram && (
            <div>
              <div className="flex items-baseline justify-between gap-2 text-[11px] tabular-nums">
                <span className="text-muted-foreground">VRAM</span>
                <span
                  className={
                    vramPct >= 92
                      ? "font-medium text-rose-500"
                      : vramPct >= 80
                        ? "font-medium text-amber-500"
                        : vramUsed > 256
                          ? "text-foreground/85"
                          : "text-muted-foreground"
                  }
                >
                  {gb(vramUsed)} / {gb(metric!.total!)} GB
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={name + " VRAM usage"}
                aria-valuenow={Math.round(vramPct)}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-1 h-1 overflow-hidden rounded-full bg-muted/70"
              >
                <div
                  className={cn("h-full rounded-full transition-[width] duration-300", vramBarColor)}
                  style={{ width: (vramPct >= 1 ? vramPct.toFixed(1) : "0") + "%" }}
                />
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          className={
            "text-[11px] " +
            (checking ? "text-muted-foreground" : "text-amber-600 dark:text-amber-400/85")
          }
        >
          {checking ? "Checking GPU…" : "GPU telemetry unavailable"}
        </div>
      )}

      {holder ? (
        <div className="space-y-1 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-2">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {linked?.title || holder.session || "Unlinked job"}
            </span>
            {etaLabel && (
              <span
                className={cn(
                  "shrink-0 text-[11px] tabular-nums",
                  etaOverdue ? "font-medium text-amber-500" : "text-muted-foreground",
                )}
              >
                {etaLabel}
              </span>
            )}
          </div>
          {holder.task && (
            <p
              title={holder.task}
              className="line-clamp-2 break-words text-[11px] leading-relaxed text-muted-foreground"
            >
              {holder.task}
            </p>
          )}
          {device.given && (
            <p
              title={"Belongs to " + device.given}
              className="truncate pt-0.5 text-[11px] text-muted-foreground/80"
            >
              Belongs to {device.given}
            </p>
          )}
        </div>
      ) : device.given ? (
        <div className="rounded-lg border border-border/50 bg-muted/20 px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
          <span className="text-muted-foreground/80">Belongs to </span>
          <span className="break-words text-foreground/85">{device.given}</span>
        </div>
      ) : null}

      {device.waiting.length > 0 && (
        <details className="rounded-md bg-muted/20 px-2 py-1 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium">
            {device.waiting.length} queued{mine ? " · paused here" : ""}
          </summary>
          <div className="mt-1.5 space-y-1 border-t border-border/40 pt-1.5">
            {device.waiting.map((j, i) => (
              <div className="break-words" key={i}>
                {i + 1}. {j.session || "Agent"} · {j.task}
                {j.priority ? " · P" + j.priority : ""}
              </div>
            ))}
          </div>
        </details>
      )}

      {choose && (
        <select
          aria-label="Session to notify"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
          className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
        >
          <option value="">Choose the holding session…</option>
          {active.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      )}

      {error && (
        <p role="alert" className="text-[11px] text-rose-500">
          {error}
        </p>
      )}

      {coverage && (
        <div className="text-[11px] tabular-nums text-muted-foreground/75">
          6h · {coverage.percent}% reserved · {coverage.count}{" "}
          {coverage.count === 1 ? "job" : "jobs"} · {coverage.gap}m max gap
          {coverage.estimates ? " · est." : ""}
        </div>
      )}
    </div>
  );
}

function SystemsContent({
  onClose,
  onPopout,
  autoFocusClose = false,
}: {
  readonly onClose: () => void;
  readonly onPopout?: (() => void) | undefined;
  readonly autoFocusClose?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | undefined>(() =>
    lastSnapshot && Date.now() - lastSnapshot.seen < 60_000 ? lastSnapshot.value : undefined,
  );
  const [failure, setFailure] = useState(false);
  const [version, bump] = useState(0);
  const resources = useResources(true, version, 5000);
  useEffect(
    () =>
      pollJson<Snapshot>(
        "/api/foreman/systems",
        12000,
        (value) => {
          lastSnapshot = { value, seen: Date.now() };
          setSnapshot(value);
          setFailure(false);
        },
        () => setFailure(true),
      ),
    [version],
  );

  const visibleDevices = (resources?.devices ?? []).filter((d) =>
    machines.some((m) => m.ids.includes(d.id)),
  );
  const counts = visibleDevices.reduce(
    (acc, d) => {
      if (d.personal) acc.yours += 1;
      else if (d.holder) acc.active += 1;
      else if (d.given) acc.assigned += 1;
      else acc.free += 1;
      return acc;
    },
    { active: 0, yours: 0, assigned: 0, free: 0 },
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-border/70 px-4 py-2.5">
        <h2 className="flex-1 text-base font-semibold tracking-tight">Systems</h2>
        <span className="mr-1 text-xs tabular-nums text-muted-foreground">
          {resources?.at ? new Date(resources.at).toLocaleTimeString() : "Checking…"}
        </span>
        <button
          type="button"
          title="Refresh systems"
          aria-label="Refresh systems"
          className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          onClick={() => bump((n) => n + 1)}
        >
          <RefreshCwIcon className="size-4" />
        </button>
        {onPopout ? (
          <button
            type="button"
            title="Open Systems in new window"
            aria-label="Pop out Systems"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={onPopout}
          >
            <ExternalLinkIcon className="size-4" />
          </button>
        ) : null}
        <button
          type="button"
          autoFocus={autoFocusClose}
          title="Close systems"
          aria-label="Close systems"
          className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          onClick={onClose}
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-3.5 text-xs">
        <div className="mx-auto max-w-5xl space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-0.5 text-[11px]">
            {visibleDevices.length > 0 ? (
              <div className="flex flex-wrap items-center gap-3 tabular-nums">
                {counts.active > 0 && (
                  <span className="inline-flex items-center gap-1.5 font-medium text-violet-600 dark:text-violet-400">
                    <span className="size-1.5 rounded-full bg-violet-500" aria-hidden />
                    {counts.active} active
                  </span>
                )}
                {counts.yours > 0 && (
                  <span className="inline-flex items-center gap-1.5 font-medium text-sky-600 dark:text-sky-400">
                    <span className="size-1.5 rounded-full bg-sky-500" aria-hidden />
                    {counts.yours} yours
                  </span>
                )}
                {counts.assigned > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-sky-600/90 dark:text-sky-400/90">
                    <span className="size-1.5 rounded-full bg-sky-500/60" aria-hidden />
                    {counts.assigned} assigned
                  </span>
                )}
                {counts.free > 0 && (
                  <span className="text-muted-foreground">{counts.free} free</span>
                )}
              </div>
            ) : (
              <div />
            )}
            <p className="text-muted-foreground/80">
              Reserve pauses new jobs · Stop asks the holder to finish safely
            </p>
          </div>

          {(failure || (resources?.devices === null && !resources.refreshing)) && (
            <p
              role="alert"
              className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-amber-600 dark:text-amber-400"
            >
              Some readings are unavailable. Refresh to retry.
            </p>
          )}

          <div className="grid items-start gap-3 sm:grid-cols-2">
            {machines.map((m) => {
              const host = snapshot?.metrics?.[m.key];
              const cloud = m.key === "colab";
              if (cloud && !resources?.devices?.some((d) => d.id === m.key)) return null;
              const colabActive =
                cloud &&
                resources?.devices?.some((d) => d.id === m.key && d.notebook?.state === "active");
              const hostMeta = cloud
                ? "Controller time · Billing in Colab"
                : failure
                  ? "Reading unavailable"
                  : host === undefined
                    ? "Checking…"
                    : !host
                      ? "Unreachable"
                      : [
                          host.cpu != null ? host.cpu + "% CPU" : "",
                          host.capacity && host.ram != null
                            ? gb(host.ram) + " / " + gb(host.capacity) + " GB RAM"
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ");
              const hostUnhealthy = !cloud && (failure || host === null);
              return (
                <section
                  key={m.key}
                  className="overflow-hidden rounded-xl border border-border/70 bg-card/55"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border/60 bg-muted/20 px-3.5 py-2.5">
                    <h3 className="flex items-center gap-2 text-[13px] font-semibold tracking-tight">
                      <span
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          cloud
                            ? colabActive
                              ? "bg-emerald-500"
                              : "bg-muted-foreground/50"
                            : host && !failure
                              ? "bg-emerald-500"
                              : hostUnhealthy
                                ? "bg-amber-500/80"
                                : "bg-muted-foreground/50",
                        )}
                      />
                      {m.name}
                    </h3>
                    <div
                      className={cn(
                        "text-[11px] tabular-nums",
                        hostUnhealthy
                          ? "text-amber-600 dark:text-amber-400/85"
                          : "text-muted-foreground",
                      )}
                    >
                      {hostMeta}
                    </div>
                  </div>
                  <div className="divide-y divide-border/50">
                    {m.ids.map((id) => {
                      const device = resources?.devices?.find((d) => d.id === id);
                      if (!device) return null;
                      const metric = deviceReading(device, snapshot?.metrics);
                      return (
                        <DeviceRow
                          key={id + ":" + device.holder?.lease}
                          device={device}
                          coverage={resources?.coverage?.[id]}
                          metric={metric}
                          checking={host === undefined && !failure}
                          manage={!!snapshot?.canManage}
                          refresh={() => bump((n) => n + 1)}
                        />
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function SystemsDialog({ close }: { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      aria-label="Systems"
      data-graph-ui
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) close();
      }}
      className="fixed inset-0 m-auto max-h-[94dvh] w-[min(52rem,calc(100vw-1rem))] max-w-none rounded-2xl border border-border bg-popover p-0 text-popover-foreground shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex max-h-[93dvh] flex-col">
        <SystemsContent
          autoFocusClose
          onClose={close}
          onPopout={() => {
            const win = openSystemsPopout();
            if (win) close();
          }}
        />
      </div>
    </dialog>,
    document.body,
  );
}

export function SystemsPage() {
  const closeModal = useCloseAppModal();
  const isPopout = isSystemsPopoutWindow();

  useEffect(() => {
    const prevTitle = document.title;
    document.title = "Systems · T3 Code";
    return () => {
      document.title = prevTitle;
    };
  }, []);

  const handleClose = () => {
    if (isPopout) {
      window.close();
      if (!window.closed) closeModal();
    } else {
      closeModal();
    }
  };

  return createPortal(
    <div
      data-graph-ui
      className="fixed inset-0 z-[200] flex flex-col bg-background text-foreground"
    >
      <SystemsContent
        onClose={handleClose}
        onPopout={
          isPopout
            ? undefined
            : () => {
                const win = openSystemsPopout();
                if (win) closeModal();
              }
        }
      />
    </div>,
    document.body,
  );
}
export function SystemsButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        title="Systems and reservations"
        aria-label="Systems and reservations"
        onClick={() => setOpen(true)}
        className={cn(
          "inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-border/70 px-2 text-xs font-medium hover:bg-accent [-webkit-app-region:no-drag]",
          className,
        )}
      >
        <CpuIcon className="size-4" />
        <span className="hidden lg:inline">Systems</span>
      </button>
      {open && <SystemsDialog close={() => setOpen(false)} />}
    </>
  );
}
