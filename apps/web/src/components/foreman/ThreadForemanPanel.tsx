import { useCallback, useEffect, useState } from "react";
import type { ThreadId } from "@t3tools/contracts";
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  PlusIcon,
  SnowflakeIcon,
  StickyNoteIcon,
  Trash2Icon,
} from "lucide-react";

import { nodeGraphApi, type ScheduledSend, type ScratchlistItem } from "./nodeGraphApi";

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ms);
  }
}

export interface ThreadForemanPanelProps {
  readonly threadId: ThreadId;
  readonly cwd?: string | null | undefined;
  readonly isWorktree?: boolean | undefined;
}

/**
 * Per-thread Foreman controls inside the top Thread Details popover:
 * working directory (copyable), Freeze toggle, Scratchlist notes, and delayed Scheduled Sends.
 * Live context window, provider usage limits, and token/turn metrics live in the bottom
 * composer pill (`ComposerUsageStatsControl`).
 */
export function ThreadForemanPanel({
  threadId,
  cwd,
  isWorktree = false,
}: ThreadForemanPanelProps) {
  const [frozen, setFrozen] = useState(false);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [scratchItems, setScratchItems] = useState<readonly ScratchlistItem[]>([]);
  const [newScratch, setNewScratch] = useState("");
  const [scheduled, setScheduled] = useState<readonly ScheduledSend[]>([]);
  const [schedText, setSchedText] = useState("");
  const [schedDelayMin, setSchedDelayMin] = useState<number>(30);
  const [schedCustom, setSchedCustom] = useState("");
  const [openSection, setOpenSection] = useState<"none" | "scratch" | "schedule">("none");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const [graph, scratch, sched] = await Promise.all([
        nodeGraphApi.get(),
        nodeGraphApi.listScratchlist(threadId),
        nodeGraphApi.listScheduledSends(threadId),
      ]);
      setFrozen(Boolean(graph.frozen[threadId]));
      setScratchItems(scratch.items);
      setScheduled(
        sched.items.filter(
          (item) => item.status === "pending" || item.status === "blocked_frozen",
        ),
      );
    } catch {
      // Non-critical panel; ignore transient errors.
    }
  }, [threadId]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleFreeze = async () => {
    setFreezeBusy(true);
    try {
      const next = !frozen;
      await nodeGraphApi.setFrozen(threadId, next, next ? "Frozen from thread details" : null);
      setFrozen(next);
    } finally {
      setFreezeBusy(false);
    }
  };

  const addScratch = async () => {
    const trimmed = newScratch.trim();
    if (!trimmed) return;
    const { item } = await nodeGraphApi.upsertScratchItem(threadId, trimmed);
    setScratchItems((prev) => [item, ...prev]);
    setNewScratch("");
  };

  const deleteScratch = async (id: string) => {
    await nodeGraphApi.deleteScratchItem(id);
    setScratchItems((prev) => prev.filter((item) => item.id !== id));
  };

  const copyScratch = (item: ScratchlistItem) => copyText(`scratch:${item.id}`, item.text);

  const addScheduled = async () => {
    const trimmed = schedText.trim();
    if (!trimmed) return;
    const targetMs = schedCustom
      ? new Date(schedCustom).getTime()
      : Date.now() + schedDelayMin * 60_000;
    if (!Number.isFinite(targetMs) || targetMs <= Date.now()) return;
    const { item } = await nodeGraphApi.createScheduledSend(threadId, trimmed, targetMs);
    setScheduled((prev) => [...prev, item].sort((a, b) => a.scheduledAt - b.scheduledAt));
    setSchedText("");
    setSchedCustom("");
  };

  const cancelScheduled = async (id: string) => {
    await nodeGraphApi.cancelScheduledSend(id);
    setScheduled((prev) => prev.filter((item) => item.id !== id));
  };

  return (
    <div className="space-y-2 border-t border-border/60 px-2 py-2 text-xs">
      {/* Session Working Directory (always visible + one-click copy) */}
      {cwd ? (
        <div className="flex items-center justify-between gap-1.5 rounded-md border border-border/50 bg-muted/30 px-2 py-1">
          <div className="flex min-w-0 items-center gap-1.5" title={cwd}>
            <FolderIcon className="size-3 shrink-0 text-muted-foreground" />
            <span className="truncate font-mono text-[11px] text-foreground/85" dir="rtl">
              {cwd}
            </span>
            {isWorktree ? (
              <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 text-[9px] font-medium text-primary">
                worktree
              </span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => void copyText("cwd", cwd)}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            title={copiedKey === "cwd" ? "Copied directory" : "Copy directory path"}
          >
            {copiedKey === "cwd" ? (
              <CheckIcon className="size-3 text-emerald-400" />
            ) : (
              <CopyIcon className="size-3" />
            )}
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-1">
        <button
          type="button"
          disabled={freezeBusy}
          onClick={() => void toggleFreeze()}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
            frozen
              ? "border-slate-300/50 bg-slate-200/10 text-slate-100"
              : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground"
          }`}
          title="Freeze blocks peer and scheduled wakes until unfrozen"
        >
          <SnowflakeIcon className="size-3" />
          <span>{frozen ? "Frozen" : "Freeze"}</span>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setOpenSection((cur) => (cur === "scratch" ? "none" : "scratch"))}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              openSection === "scratch" || scratchItems.length > 0
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <StickyNoteIcon className="size-3" />
            <span>Notes{scratchItems.length > 0 ? ` (${scratchItems.length})` : ""}</span>
          </button>

          <button
            type="button"
            onClick={() => setOpenSection((cur) => (cur === "schedule" ? "none" : "schedule"))}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              openSection === "schedule" || scheduled.length > 0
                ? "border-amber-500/40 bg-amber-500/10 text-foreground"
                : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <ClockIcon className="size-3" />
            <span>Schedule{scheduled.length > 0 ? ` (${scheduled.length})` : ""}</span>
          </button>
        </div>
      </div>

      {openSection === "scratch" && (
        <div className="space-y-1.5 rounded-md border border-border/60 bg-background/50 p-2">
          <div className="flex gap-1">
            <input
              type="text"
              value={newScratch}
              onChange={(e) => setNewScratch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void addScratch();
              }}
              placeholder="Save a scratch note for this thread..."
              className="flex-1 rounded border border-border/70 bg-background px-2 py-1 text-xs outline-none focus:border-primary"
            />
            <button
              type="button"
              onClick={() => void addScratch()}
              className="inline-flex items-center rounded border border-border/70 bg-muted/60 px-2 py-1 hover:bg-muted"
              title="Add note"
            >
              <PlusIcon className="size-3.5" />
            </button>
          </div>
          {scratchItems.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">No saved notes for this thread.</p>
          ) : (
            <ul className="max-h-40 space-y-1 overflow-y-auto">
              {scratchItems.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-1.5 rounded border border-border/50 bg-card/60 px-2 py-1"
                >
                  <span className="break-words whitespace-pre-wrap text-[11px] text-foreground/90">
                    {item.text}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => void copyScratch(item)}
                      className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                      title={copiedKey === `scratch:${item.id}` ? "Copied" : "Copy note"}
                    >
                      <CopyIcon className="size-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteScratch(item.id)}
                      className="rounded p-0.5 text-muted-foreground hover:text-destructive"
                      title="Delete note"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {openSection === "schedule" && (
        <div className="space-y-1.5 rounded-md border border-border/60 bg-background/50 p-2">
          <textarea
            rows={2}
            value={schedText}
            onChange={(e) => setSchedText(e.target.value)}
            placeholder="Message to send when timer matures..."
            className="w-full resize-none rounded border border-border/70 bg-background px-2 py-1 text-xs outline-none focus:border-primary"
          />
          <div className="flex flex-wrap items-center gap-1">
            {[15, 30, 60, 180].map((mins) => (
              <button
                key={mins}
                type="button"
                onClick={() => {
                  setSchedDelayMin(mins);
                  setSchedCustom("");
                }}
                className={`rounded border px-1.5 py-0.5 text-[10px] ${
                  !schedCustom && schedDelayMin === mins
                    ? "border-primary bg-primary/15 text-foreground"
                    : "border-border/70 text-muted-foreground"
                }`}
              >
                +{mins >= 60 ? `${mins / 60}h` : `${mins}m`}
              </button>
            ))}
            <input
              type="datetime-local"
              value={schedCustom}
              onChange={(e) => setSchedCustom(e.target.value)}
              className="rounded border border-border/70 bg-background px-1.5 py-0.5 text-[10px]"
            />
            <button
              type="button"
              onClick={() => void addScheduled()}
              className="ml-auto rounded border border-primary/50 bg-primary/15 px-2 py-0.5 text-[11px] font-medium hover:bg-primary/25"
            >
              Schedule
            </button>
          </div>
          {scheduled.length > 0 && (
            <ul className="max-h-36 space-y-1 overflow-y-auto">
              {scheduled.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-1.5 rounded border border-border/50 bg-card/60 px-2 py-1"
                >
                  <div className="min-w-0">
                    <div className="text-[10px] text-muted-foreground">
                      {formatTime(item.scheduledAt)} · {item.status}
                    </div>
                    <div className="truncate text-[11px]">{item.text}</div>
                  </div>
                  {item.status === "pending" && (
                    <button
                      type="button"
                      onClick={() => void cancelScheduled(item.id)}
                      className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive"
                      title="Cancel scheduled send"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
