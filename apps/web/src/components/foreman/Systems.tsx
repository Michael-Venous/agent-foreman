import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CpuIcon, ExternalLinkIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import { gpuName } from "./deviceNames";
import { pollJson, requestJson } from "./nodeGraphApi";
import { isSystemsPopoutWindow, openSystemsPopout } from "./nodesPopoutBridge";
import { useResources, type Coverage, type Device } from "./SessionOverview";

type Reading = {
  utilization?: number | null;
  temperature?: number | null;
  used?: number;
  total?: number;
};
type Machine = {
  cpu?: number;
  ram?: number;
  capacity?: number;
  gpu?: number;
  cards?: Record<string, Reading>;
};
type Snapshot = {
  metrics: Record<string, Machine | null>;
  canManage: boolean;
  refreshing?: boolean;
};
let lastSnapshot: { value: Snapshot; seen: number } | undefined;
const machines = [
  { key: "main", name: "Main PC", ids: ["3090", "4060"] },
  { key: "render", name: "Render PC", ids: ["3080", "7600"] },
  { key: "mac", name: "Mac mini", ids: ["mac"] },
  { key: "laptop", name: "Laptop", ids: ["laptop"] },
  { key: "colab", name: "Google Colab", ids: ["colab"] },
];
const gb = (mib: number) => (mib / 1024).toFixed(1);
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
  const busy = device.busy || (metric?.utilization ?? 0) > 5;
  const isAutoHold = holder?.autoHold === true;
  const state = mine
    ? holder
      ? "Waiting for handoff"
      : busy
        ? "Yours · In use"
        : "Yours"
    : holder
      ? isAutoHold
        ? "Auto-hold"
        : "Reserved"
      : busy
        ? "In use"
        : device.given
          ? "Assigned · no job"
          : "Unreserved";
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
    <div className="space-y-2 border-t border-border/60 py-3 first:border-t-0">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-semibold">{name}</span>
        <span
          className={
            mine
              ? "text-sky-500"
              : holder
                ? isAutoHold
                  ? "text-amber-400"
                  : "text-violet-400"
                : device.given
                  ? "text-sky-500"
                  : "text-muted-foreground"
          }
        >
          {state}
        </span>
      </div>
      {coverage && (
        <div className="text-2xs text-muted-foreground tabular-nums">
          6h · {coverage.percent}% reserved · {coverage.count} jobs · longest gap {coverage.gap}m
          {coverage.estimates ? " · estimated" : ""}
        </div>
      )}
      {device.id === "colab" ? (
        <div className="text-[11px] text-muted-foreground">
          <NotebookReading status={device.notebook} />
        </div>
      ) : metric && metric.utilization != null ? (
        <div>
          <div className="flex flex-wrap justify-between gap-1 text-[11px] tabular-nums text-muted-foreground">
            <span>
              {Math.round(metric.utilization)}% GPU
              {metric.temperature != null ? " · " + Math.round(metric.temperature) + "°C" : ""}
            </span>
            {!!metric.total && (
              <span>
                {gb(metric.used ?? 0)} / {gb(metric.total)} GB VRAM
              </span>
            )}
          </div>
          <div className="mt-1.5 h-1 rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-sky-500 transition-[width]"
              style={{ width: Math.min(100, Math.max(0, metric.utilization)) + "%" }}
            />
          </div>
        </div>
      ) : (
        <div
          className={"text-[11px] " + (checking ? "text-muted-foreground" : "text-amber-500/90")}
        >
          {checking ? "Checking GPU…" : "GPU telemetry unavailable"}
        </div>
      )}
      {holder && (
        <div className="break-words leading-5">
          <span className="font-medium">{linked?.title || holder.session || "Unlinked job"}</span>
          {holder.task && " · " + holder.task}
          {holder.eta && (
            <div className="text-xs text-muted-foreground">
              {holder.eta < Date.now()
                ? "Over ETA"
                : "ETA " +
                  new Date(holder.eta).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
            </div>
          )}
          {holder.autoHold && holder.clearsAt && (
            <div className="text-xs text-muted-foreground">
              {holder.clearsAt <= Date.now()
                ? "Clearing soon"
                : "Clears ~" +
                  new Date(holder.clearsAt).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
            </div>
          )}
        </div>
      )}
      {device.given && (
        <div className="break-words text-xs text-muted-foreground">Belongs to {device.given}</div>
      )}
      {device.waiting.length > 0 && (
        <details className="text-muted-foreground">
          <summary className="cursor-pointer">
            {device.waiting.length} queued{mine ? " · paused here" : ""}
          </summary>
          {device.waiting.map((j, i) => (
            <div className="mt-1 break-words" key={i}>
              {i + 1}. {j.session || "Agent"} · {j.task}
              {j.priority ? " · P" + j.priority : ""}
            </div>
          ))}
        </details>
      )}
      {manage && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-label={(mine ? "Release " : "Reserve ") + name}
            disabled={!!pending}
            onClick={() => void request(mine ? "release" : "reserve")}
            className="min-h-9 flex-1 rounded-lg border border-border px-3 font-medium hover:bg-accent disabled:opacity-60"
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
              className="min-h-9 flex-1 rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 font-medium text-rose-500 hover:bg-rose-500/10 disabled:opacity-70"
            >
              {sent || (pending === "stop" ? "Sending…" : choose ? "Send request" : "Stop")}
            </button>
          )}
        </div>
      )}
      {choose && (
        <select
          aria-label="Session to notify"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
          className="h-9 w-full rounded-md border border-border bg-background px-2"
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
        <p role="alert" className="text-rose-500">
          {error}
        </p>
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-4 py-3">
        <h2 className="flex-1 text-base font-semibold">Systems</h2>
        <span className="text-xs tabular-nums text-muted-foreground">
          {resources?.at ? new Date(resources.at).toLocaleTimeString() : "Checking…"}
        </span>
        <button
          type="button"
          title="Refresh systems"
          aria-label="Refresh systems"
          className="rounded-lg p-2 hover:bg-muted"
          onClick={() => bump((n) => n + 1)}
        >
          <RefreshCwIcon className="size-4" />
        </button>
        {onPopout ? (
          <button
            type="button"
            title="Open Systems in new window"
            aria-label="Pop out Systems"
            className="rounded-lg p-2 hover:bg-muted"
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
          className="rounded-lg p-2 hover:bg-muted"
          onClick={onClose}
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-3 text-xs">
        <p className="mb-3 px-1 leading-5 text-muted-foreground">
          Reserve blocks new agent jobs until you release. Stop asks the current holder to finish
          safely.
        </p>
        {(failure || (resources?.devices === null && !resources.refreshing)) && (
          <p role="alert" className="mb-3 text-amber-500">
            Some readings are unavailable. Refresh to retry.
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {machines.map((m) => {
            const host = snapshot?.metrics?.[m.key];
            const cloud = m.key === "colab";
            if (cloud && !resources?.devices?.some((d) => d.id === m.key)) return null;
            return (
              <section
                key={m.key}
                className="rounded-xl border border-border bg-background/60 px-3"
              >
                <div className="py-3">
                  <h3 className="flex items-center gap-2 text-sm font-semibold">
                    <span
                      className={
                        "size-2 rounded-full " +
                        (host && !failure ? "bg-emerald-500" : "bg-muted-foreground")
                      }
                    />
                    {m.name}
                  </h3>
                  <div className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                    {cloud
                      ? "Reservations measure controller time. Billing starts in Colab."
                      : failure
                        ? "Last reading unavailable"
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
                                .join(" · ")}
                  </div>
                </div>
                {m.ids.map((id) => {
                  const device = resources?.devices?.find((d) => d.id === id);
                  if (!device) return null;
                  const metric =
                    m.key === "main"
                      ? device
                      : (host?.cards?.[id] ??
                        (host?.gpu != null ? { utilization: host.gpu } : undefined));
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
              </section>
            );
          })}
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
      className="fixed inset-0 m-auto max-h-[94dvh] w-[min(44rem,calc(100vw-1rem))] max-w-none rounded-2xl border border-border bg-popover p-0 text-popover-foreground shadow-2xl backdrop:bg-black/50"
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
