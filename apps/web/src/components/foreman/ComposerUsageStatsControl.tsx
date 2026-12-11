import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { ActivityIcon, CheckIcon, CopyIcon, FolderIcon, XIcon } from "lucide-react";

import { useThreadProjection } from "~/state/entities";
import { cn } from "~/lib/utils";
import {
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "../chat/ThreadDetailsUsage";
import { resolveThreadDetailsLimits } from "../chat/ThreadDetailsUsage.logic";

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

export interface ComposerUsageStatsControlProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly isServerThread: boolean;
  readonly cwd?: string | null | undefined;
  readonly isWorktree?: boolean | undefined;
  readonly usage: ThreadDetailsUsageInput;
  readonly compact?: boolean | undefined;
}

export const ComposerUsageStatsControl = memo(function ComposerUsageStatsControl({
  environmentId,
  threadId,
  isServerThread,
  cwd,
  isWorktree = false,
  usage,
  compact = false,
}: ComposerUsageStatsControlProps) {
  const [open, setOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const threadProjection = useThreadProjection(
    isServerThread && threadId ? scopeThreadRef(environmentId, threadId) : null,
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }, []);

  const contextWindow = usage.contextWindow;

  const metrics = useMemo(() => {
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
      resolvedModel: usage.model ?? proj?.thread.modelSelection.model ?? null,
      resolvedProvider: usage.providerInstanceId ?? proj?.thread.modelSelection.instanceId ?? null,
    };
  }, [contextWindow, threadProjection, usage.model, usage.providerInstanceId]);

  const primaryLimitSummary = useMemo(() => {
    const resolved = resolveThreadDetailsLimits(
      usage.providerInstanceId,
      usage.model,
      usage.providers,
      usage.sources,
      Date.now(),
    );
    if (!resolved) return null;
    if (resolved.kind === "instance") {
      const first = resolved.limits.windows[0];
      if (!first) return null;
      const left = Math.round(remainingPercent(first));
      return { left, label: first.label };
    }
    const firstPool = resolved.windows[0];
    if (!firstPool) return null;
    const left = Math.round(Math.max(0, Math.min(100, firstPool.remainingPercent)));
    return { left, label: firstPool.label };
  }, [usage.model, usage.providerInstanceId, usage.providers, usage.sources]);

  const pct = metrics.usedPct;
  const ringColor =
    pct === null
      ? "text-muted-foreground"
      : pct >= 90
        ? "text-rose-400"
        : pct >= 75
          ? "text-amber-400"
          : "text-emerald-400";
  const ringCircumference = 2 * Math.PI * 5;
  const ringDashOffset =
    pct === null ? ringCircumference : ringCircumference * (1 - Math.min(100, Math.max(0, pct)) / 100);

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-label="Session usage and stats"
        title="Session stats, context window, and provider usage limits"
        className={cn(
          "inline-flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-[11px] font-medium tabular-nums transition-colors",
          open
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
      >
        {pct !== null ? (
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            className={cn("shrink-0 -rotate-90", ringColor)}
            aria-hidden="true"
          >
            <circle
              cx="7"
              cy="7"
              r="5"
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="1.75"
            />
            <circle
              cx="7"
              cy="7"
              r="5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeDasharray={ringCircumference}
              strokeDashoffset={ringDashOffset}
            />
          </svg>
        ) : (
          <ActivityIcon className="size-3.5 shrink-0" />
        )}

        {metrics.usedTokens !== null ? (
          <span className="whitespace-nowrap">
            {compact ? (
              metrics.remainingPct !== null ? (
                `${Math.round(metrics.remainingPct)}%`
              ) : (
                formatCompactTokens(metrics.usedTokens)
              )
            ) : (
              <>
                <span className="hidden sm:inline">
                  {formatCompactTokens(metrics.usedTokens)}
                  {metrics.maxTokens !== null ? ` / ${formatCompactTokens(metrics.maxTokens)}` : ""}
                </span>
                <span className="sm:hidden">
                  {metrics.remainingPct !== null
                    ? `${Math.round(metrics.remainingPct)}%`
                    : formatCompactTokens(metrics.usedTokens)}
                </span>
              </>
            )}
          </span>
        ) : primaryLimitSummary ? (
          <span className="whitespace-nowrap">{primaryLimitSummary.left}%</span>
        ) : !compact ? (
          <span className="hidden whitespace-nowrap sm:inline">Stats</span>
        ) : null}

        {!compact && primaryLimitSummary && metrics.usedTokens !== null ? (
          <span className="hidden items-center gap-1 whitespace-nowrap text-muted-foreground/80 md:inline-flex">
            <span>·</span>
            <span
              className={cn(
                primaryLimitSummary.left <= 10
                  ? "text-rose-400"
                  : primaryLimitSummary.left <= 20
                    ? "text-amber-400"
                    : null,
              )}
            >
              {primaryLimitSummary.left}% quota
            </span>
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute bottom-full left-0 z-50 mb-2 w-80 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-xl border border-border bg-popover text-xs text-popover-foreground shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-border/70 px-3 py-2">
            <span className="font-semibold text-foreground">Usage & Session Stats</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Close stats"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>

          <div className="max-h-[min(70vh,460px)] space-y-2.5 overflow-y-auto p-3">
            {/* Context Window */}
            {metrics.usedTokens !== null ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-foreground/90">Context Window</span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {formatCompactTokens(metrics.usedTokens)}
                    {metrics.maxTokens !== null
                      ? ` / ${formatCompactTokens(metrics.maxTokens)}`
                      : " used"}
                  </span>
                </div>
                {metrics.usedPct !== null ? (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-all",
                        metrics.usedPct >= 90
                          ? "bg-rose-500"
                          : metrics.usedPct >= 75
                            ? "bg-amber-400"
                            : "bg-primary",
                      )}
                      style={{ width: `${Math.max(2, Math.round(metrics.usedPct))}%` }}
                    />
                  </div>
                ) : null}
                <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                  <span>
                    {metrics.remainingTokens !== null
                      ? `${formatCompactTokens(metrics.remainingTokens)} left${
                          metrics.remainingPct !== null
                            ? ` (${Math.round(metrics.remainingPct)}%)`
                            : ""
                        }`
                      : "Window size unavailable"}
                  </span>
                  {metrics.autoCompactThreshold !== null ? (
                    <span>Auto-compact @ {formatCompactTokens(metrics.autoCompactThreshold)}</span>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                No session token metrics reported yet.
              </p>
            )}

            {/* Token & Turn Metrics Grid */}
            <div className="grid grid-cols-2 gap-1.5 text-[11px]">
              <div className="rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">Input tokens</div>
                <div className="font-mono font-medium tabular-nums">
                  {formatCompactTokens(metrics.inputTokens)}
                </div>
              </div>
              <div className="rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">Output tokens</div>
                <div className="font-mono font-medium tabular-nums">
                  {formatCompactTokens(metrics.outputTokens)}
                  {metrics.reasoningTokens !== null && metrics.reasoningTokens > 0 ? (
                    <span className="ml-1 text-[10px] text-muted-foreground">
                      ({formatCompactTokens(metrics.reasoningTokens)} think)
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">Cached input</div>
                <div className="font-mono font-medium tabular-nums">
                  {formatCompactTokens(metrics.cachedTokens)}
                  {metrics.cacheHitPct !== null ? (
                    <span className="ml-1 text-[10px] text-muted-foreground">
                      ({metrics.cacheHitPct}%)
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">Total processed</div>
                <div className="font-mono font-medium tabular-nums">
                  {formatCompactTokens(metrics.totalProcessed)}
                </div>
              </div>
              <div className="rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">Turns / Msgs</div>
                <div className="font-mono font-medium tabular-nums">
                  {metrics.turnCount || metrics.runCount} / {metrics.userMessages}
                </div>
              </div>
              <div className="rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">Tool calls</div>
                <div className="font-mono font-medium tabular-nums">
                  {metrics.toolCalls.toLocaleString()}
                  {metrics.durationLabel ? (
                    <span className="ml-1 text-[10px] text-muted-foreground">
                      · {metrics.durationLabel}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            {metrics.cost ? (
              <div className="flex items-center justify-between rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5 text-[11px]">
                <span className="text-muted-foreground">Session cost</span>
                <span className="font-mono font-medium tabular-nums">
                  {metrics.cost.currency === "USD" ? "$" : `${metrics.cost.currency} `}
                  {metrics.cost.amount.toFixed(4)}
                </span>
              </div>
            ) : null}

            {/* Provider Usage Quotas / Rate Limits */}
            <div className="rounded-lg border border-border/60 bg-muted/20">
              <ThreadDetailsUsage {...usage} environmentId={environmentId} showResetInline />
            </div>

            {/* Session Directory & Metadata */}
            {(cwd || metrics.resolvedModel || metrics.nativeSessionId) ? (
              <div className="space-y-1 border-t border-border/60 pt-2 text-[10.5px] text-muted-foreground">
                {cwd ? (
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5" title={cwd}>
                      <FolderIcon className="size-3 shrink-0" />
                      <span className="truncate font-mono text-foreground/85" dir="rtl">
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
                      className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground"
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
                {metrics.resolvedModel ? (
                  <div className="truncate font-mono">
                    {metrics.resolvedProvider ? `${metrics.resolvedProvider} · ` : ""}
                    {metrics.resolvedModel}
                  </div>
                ) : null}
                {metrics.nativeSessionId ? (
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate font-mono">ID: {metrics.nativeSessionId}</span>
                    <button
                      type="button"
                      onClick={() => void copyText("nativeId", metrics.nativeSessionId!)}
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
        </div>
      ) : null}
    </div>
  );
});
