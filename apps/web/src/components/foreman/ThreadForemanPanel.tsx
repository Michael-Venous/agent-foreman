import { useCallback, useEffect, useMemo, useState } from "react";
import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  ActivityIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  PlusIcon,
  SnowflakeIcon,
  StickyNoteIcon,
  Trash2Icon,
} from "lucide-react";

import { useThreadProjection } from "~/state/entities";
import { nodeGraphApi, type ScheduledSend, type ScratchlistItem } from "./nodeGraphApi";

function formatCompactTokens(tokens: number | null | undefined): string {
  if (tokens == null || !Number.isFinite(tokens)) return "—";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return tokens.toLocaleString();
}

function formatDurationMs(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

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
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId: ThreadId;
  readonly cwd?: string | null | undefined;
  readonly isWorktree?: boolean | undefined;
  readonly contextWindow?: ContextWindowSnapshot | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly model?: string | null | undefined;
}

export function ThreadForemanPanel({
  environmentId,
  threadId,
  cwd,
  isWorktree = false,
  contextWindow = null,
  providerInstanceId = null,
  model = null,
}: ThreadForemanPanelProps) {
  const threadProjection = useThreadProjection(
    environmentId ? scopeThreadRef(environmentId, threadId) : null,
  );
  const [frozen, setFrozen] = useState(false);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [scratchItems, setScratchItems] = useState<readonly ScratchlistItem[]>([]);
  const [newScratch, setNewScratch] = useState("");
  const [scheduled, setScheduled] = useState<readonly ScheduledSend[]>([]);
  const [schedText, setSchedText] = useState("");
  const [schedDelayMin, setSchedDelayMin] = useState<number>(30);
  const [schedCustom, setSchedCustom] = useState("");
  const [openSection, setOpenSection] = useState<"none" | "stats" | "scratch" | "schedule">("none");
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

  const sessionMetrics = useMemo(() => {
    const proj = threadProjection?.projection;
    const providerTurns = proj?.providerTurns ?? [];
    const runs = proj?.runs ?? [];
    const turnItems = proj?.turnItems ?? [];

    let sumInput = 0;
    let sumOutput = 0;
    let sumCached = 0;
    let sumReasoning = 0;
    let turnsWithUsage = 0;
    let latestTurnUsage = null as (typeof providerTurns)[number]["tokenUsage"] | null;

    for (const turn of providerTurns) {
      const u = turn.tokenUsage;
      if (!u) continue;
      turnsWithUsage += 1;
      sumInput += u.inputTokens ?? 0;
      sumOutput += u.outputTokens ?? 0;
      sumCached += u.cachedInputTokens ?? 0;
      sumReasoning += u.reasoningOutputTokens ?? 0;
      if (
        latestTurnUsage === null ||
        Date.parse(u.updatedAt) >= Date.parse(latestTurnUsage.updatedAt)
      ) {
        latestTurnUsage = u;
      }
    }

    const userMessages = turnItems.filter((item) => item.type === "user_message").length;
    const toolCalls =
      contextWindow?.toolUses ??
      turnItems.filter(
        (item) =>
          item.type === "command_execution" ||
          item.type === "file_change" ||
          item.type === "file_search" ||
          item.type === "web_search" ||
          item.type === "dynamic_tool" ||
          item.type === "subagent",
      ).length;

    const activeProviderThread = proj?.providerThreads.find(
      (pt) => pt.id === proj.thread.activeProviderThreadId,
    );
    const nativeSessionId =
      activeProviderThread?.nativeThreadRef?.id ??
      activeProviderThread?.providerSessionId ??
      null;

    const usedTokens = contextWindow?.usedTokens ?? latestTurnUsage?.usedTokens ?? null;
    const maxTokens = contextWindow?.maxTokens ?? latestTurnUsage?.maxTokens ?? null;
    const remainingTokens =
      contextWindow?.remainingTokens ??
      (usedTokens !== null && maxTokens !== null && maxTokens > 0
        ? Math.max(0, maxTokens - usedTokens)
        : null);
    const usedPct =
      contextWindow?.usedPercentage ??
      (usedTokens !== null && maxTokens !== null && maxTokens > 0
        ? Math.min(100, Math.max(0, (usedTokens / maxTokens) * 100))
        : null);
    const remainingPct =
      contextWindow?.remainingPercentage ??
      (usedPct !== null ? Math.max(0, 100 - usedPct) : null);

    const inputTokens =
      contextWindow?.inputTokens ??
      (turnsWithUsage > 0 ? sumInput : null) ??
      latestTurnUsage?.inputTokens ??
      null;
    const outputTokens =
      contextWindow?.outputTokens ??
      (turnsWithUsage > 0 ? sumOutput : null) ??
      latestTurnUsage?.outputTokens ??
      null;
    const cachedTokens =
      contextWindow?.cachedInputTokens ??
      (turnsWithUsage > 0 ? sumCached : null) ??
      latestTurnUsage?.cachedInputTokens ??
      null;
    const reasoningTokens =
      contextWindow?.reasoningOutputTokens ??
      (turnsWithUsage > 0 && sumReasoning > 0 ? sumReasoning : null) ??
      latestTurnUsage?.reasoningOutputTokens ??
      null;
    const totalProcessed =
      contextWindow?.totalProcessedTokens ??
      (turnsWithUsage > 0 && sumInput + sumOutput > 0 ? sumInput + sumOutput : null);
    const cacheHitPct =
      inputTokens !== null && inputTokens > 0 && cachedTokens !== null && cachedTokens > 0
        ? Math.min(100, Math.round((cachedTokens / inputTokens) * 100))
        : null;

    return {
      usedTokens,
      maxTokens,
      remainingTokens,
      usedPct,
      remainingPct,
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheHitPct,
      reasoningTokens,
      totalProcessed,
      autoCompactThreshold:
        contextWindow?.autoCompactThreshold ?? latestTurnUsage?.autoCompactThreshold ?? null,
      cost: contextWindow?.cost ?? null,
      durationLabel: formatDurationMs(contextWindow?.durationMs),
      runCount: runs.length,
      turnCount: providerTurns.length,
      userMessages,
      toolCalls,
      nativeSessionId,
      resolvedModel: model ?? proj?.thread.modelSelection.model ?? null,
      resolvedProvider: providerInstanceId ?? proj?.thread.modelSelection.instanceId ?? null,
    };
  }, [contextWindow, model, providerInstanceId, threadProjection]);

  const load = useCallback(async () => {
    try {
      const [graph, scratch, sched] = await Promise.all([
        nodeGraphApi.get(),
        nodeGraphApi.listScratchlist(threadId),
        nodeGraphApi.listScheduledSends(threadId),
      ]);
      setFrozen(Boolean(graph.frozen[threadId]));
      setScratchItems(scratch.items);
      setScheduled(sched.items.filter((item) => item.status === "pending" || item.status === "blocked_frozen"));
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
    <div className="border-t border-border/60 px-2 py-2 space-y-2 text-xs">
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
            onClick={() => setOpenSection((cur) => (cur === "stats" ? "none" : "stats"))}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              openSection === "stats"
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground"
            }`}
            title="Session token usage, context remaining, and metrics"
          >
            <ActivityIcon className="size-3" />
            <span>
              Stats
              {sessionMetrics.remainingPct !== null
                ? ` (${Math.round(sessionMetrics.remainingPct)}% left)`
                : sessionMetrics.usedTokens !== null
                  ? ` (${formatCompactTokens(sessionMetrics.usedTokens)})`
                  : ""}
            </span>
          </button>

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

      {openSection === "stats" && (
        <div className="space-y-2 rounded-md border border-border/60 bg-background/50 p-2">
          {/* Context window progress bar */}
          {sessionMetrics.usedTokens !== null ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-foreground/90">Context Window</span>
                <span className="tabular-nums text-muted-foreground">
                  {formatCompactTokens(sessionMetrics.usedTokens)}
                  {sessionMetrics.maxTokens !== null
                    ? ` / ${formatCompactTokens(sessionMetrics.maxTokens)}`
                    : " used"}
                </span>
              </div>
              {sessionMetrics.usedPct !== null ? (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full transition-all ${
                      sessionMetrics.usedPct >= 90
                        ? "bg-rose-500"
                        : sessionMetrics.usedPct >= 75
                          ? "bg-amber-400"
                          : "bg-primary"
                    }`}
                    style={{ width: `${Math.max(2, Math.round(sessionMetrics.usedPct))}%` }}
                  />
                </div>
              ) : null}
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span>
                  {sessionMetrics.remainingTokens !== null
                    ? `${formatCompactTokens(sessionMetrics.remainingTokens)} left${
                        sessionMetrics.remainingPct !== null
                          ? ` (${Math.round(sessionMetrics.remainingPct)}%)`
                          : ""
                      }`
                    : "Window size unavailable"}
                </span>
                {sessionMetrics.autoCompactThreshold !== null ? (
                  <span>Auto-compact @ {formatCompactTokens(sessionMetrics.autoCompactThreshold)}</span>
                ) : null}
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              No token telemetry reported by this provider yet.
            </p>
          )}

          {/* Metrics Grid */}
          <div className="grid grid-cols-2 gap-1.5 text-[11px]">
            <div className="rounded border border-border/50 bg-card/50 px-2 py-1">
              <div className="text-[10px] text-muted-foreground">Input tokens</div>
              <div className="font-mono font-medium tabular-nums">
                {formatCompactTokens(sessionMetrics.inputTokens)}
              </div>
            </div>
            <div className="rounded border border-border/50 bg-card/50 px-2 py-1">
              <div className="text-[10px] text-muted-foreground">Output tokens</div>
              <div className="font-mono font-medium tabular-nums">
                {formatCompactTokens(sessionMetrics.outputTokens)}
                {sessionMetrics.reasoningTokens !== null && sessionMetrics.reasoningTokens > 0 ? (
                  <span className="ml-1 text-[10px] text-muted-foreground">
                    ({formatCompactTokens(sessionMetrics.reasoningTokens)} think)
                  </span>
                ) : null}
              </div>
            </div>
            <div className="rounded border border-border/50 bg-card/50 px-2 py-1">
              <div className="text-[10px] text-muted-foreground">Cached input</div>
              <div className="font-mono font-medium tabular-nums">
                {formatCompactTokens(sessionMetrics.cachedTokens)}
                {sessionMetrics.cacheHitPct !== null ? (
                  <span className="ml-1 text-[10px] text-muted-foreground">
                    ({sessionMetrics.cacheHitPct}%)
                  </span>
                ) : null}
              </div>
            </div>
            <div className="rounded border border-border/50 bg-card/50 px-2 py-1">
              <div className="text-[10px] text-muted-foreground">Total processed</div>
              <div className="font-mono font-medium tabular-nums">
                {formatCompactTokens(sessionMetrics.totalProcessed)}
              </div>
            </div>
            <div className="rounded border border-border/50 bg-card/50 px-2 py-1">
              <div className="text-[10px] text-muted-foreground">Turns / Msgs</div>
              <div className="font-mono font-medium tabular-nums">
                {sessionMetrics.turnCount || sessionMetrics.runCount} / {sessionMetrics.userMessages}
              </div>
            </div>
            <div className="rounded border border-border/50 bg-card/50 px-2 py-1">
              <div className="text-[10px] text-muted-foreground">Tool calls</div>
              <div className="font-mono font-medium tabular-nums">
                {sessionMetrics.toolCalls.toLocaleString()}
                {sessionMetrics.durationLabel ? (
                  <span className="ml-1 text-[10px] text-muted-foreground">
                    · {sessionMetrics.durationLabel}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          {sessionMetrics.cost ? (
            <div className="flex items-center justify-between rounded border border-border/50 bg-card/50 px-2 py-1 text-[11px]">
              <span className="text-muted-foreground">Session cost</span>
              <span className="font-mono font-medium tabular-nums">
                {sessionMetrics.cost.currency === "USD" ? "$" : `${sessionMetrics.cost.currency} `}
                {sessionMetrics.cost.amount.toFixed(4)}
              </span>
            </div>
          ) : null}

          {(sessionMetrics.resolvedModel || sessionMetrics.nativeSessionId) ? (
            <div className="space-y-0.5 border-t border-border/50 pt-1.5 text-[10px] text-muted-foreground">
              {sessionMetrics.resolvedModel ? (
                <div className="truncate font-mono">
                  {sessionMetrics.resolvedProvider ? `${sessionMetrics.resolvedProvider} · ` : ""}
                  {sessionMetrics.resolvedModel}
                </div>
              ) : null}
              {sessionMetrics.nativeSessionId ? (
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate font-mono">ID: {sessionMetrics.nativeSessionId}</span>
                  <button
                    type="button"
                    onClick={() => void copyText("nativeId", sessionMetrics.nativeSessionId!)}
                    className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground"
                    title={copiedKey === "nativeId" ? "Copied ID" : "Copy native session ID"}
                  >
                    {copiedKey === "nativeId" ? (
                      <CheckIcon className="size-3 text-emerald-400" />
                    ) : (
                      <CopyIcon className="size-3" />
                    )}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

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
            <ul className="space-y-1 max-h-40 overflow-y-auto">
              {scratchItems.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-1.5 rounded border border-border/50 bg-card/60 px-2 py-1"
                >
                  <span className="whitespace-pre-wrap break-words text-[11px] text-foreground/90">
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
            <ul className="space-y-1 max-h-36 overflow-y-auto">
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
