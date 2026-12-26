import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useLocale, useMessages } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon, PencilIcon, PlayIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

import { useScheduledTaskActions } from "../settings/useScheduledTaskActions";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { setGoalsOpen, type GoalBoard, type ScheduleCheckRecord } from "./goalsStore";
import { cadenceLine, groupScheduledTasks, lastResultLine } from "./schedules.logic";
import { SessionCleanupCard } from "./SessionCleanupCard";

const STATUS_DOT: Record<ScheduledTask["lastRunStatus"], string> = {
  never: "bg-muted-foreground/40",
  running: "bg-sky-500 motion-safe:animate-pulse",
  succeeded: "bg-emerald-500",
  failed: "bg-red-500",
};

function ScheduleRow({
  environmentId,
  task,
  timeZone,
  timestampFormat,
  nowMs,
  check,
  canOperate,
  busy,
  onToggle,
  onRunNow,
  onDelete,
  onEdit,
  onOpenSession,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly nowMs: number;
  readonly check: ScheduleCheckRecord | undefined;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onToggle: () => Promise<boolean>;
  readonly onRunNow: () => Promise<boolean>;
  readonly onDelete: () => Promise<boolean>;
  readonly onEdit: () => void;
  readonly onOpenSession: (threadId: string) => void;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const shells = useVisibleThreadShells();
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const boundThreadTitle = task.threadId
    ? (shells.find((s) => s.environmentId === environmentId && s.id === task.threadId)?.title ??
      "Target session")
    : null;

  const cadence = cadenceLine(task, timestampFormat, timeZone, nowMs, messages, locale);
  const result = lastResultLine(task, check, nowMs, timestampFormat, messages);

  return (
    <li className="rounded-xl border border-border bg-card text-card-foreground">
      <div className="flex items-start gap-2 p-2.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((prev) => !prev);
            setConfirmDelete(false);
          }}
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
        >
          <ChevronRightIcon
            className={cn(
              "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
          <span
            className={cn("mt-1.5 size-2 shrink-0 rounded-full", STATUS_DOT[task.lastRunStatus])}
            aria-hidden
          />
          <span className="min-w-0 flex-1 space-y-0.5">
            <span className="block truncate text-sm leading-tight font-medium">{task.title}</span>
            <span className="block truncate text-xs text-muted-foreground">{cadence}</span>
            <span
              className={cn(
                "block truncate text-[11px]",
                task.lastRunStatus === "failed" ? "text-red-500" : "text-muted-foreground",
              )}
              title={result}
            >
              {result}
            </span>
          </span>
        </button>
        <div className="shrink-0 pt-0.5">
          <Switch
            checked={task.enabled}
            disabled={!canOperate || busy}
            aria-label={task.enabled ? `Pause ${task.title}` : `Resume ${task.title}`}
            onCheckedChange={() => void onToggle()}
          />
        </div>
      </div>

      {expanded ? (
        <div className="space-y-2 border-t border-border px-3 py-2.5 text-xs">
          <p className="line-clamp-4 whitespace-pre-wrap text-foreground/90">{task.prompt}</p>
          {task.threadId ? (
            <button
              type="button"
              onClick={() => onOpenSession(task.threadId!)}
              className="inline-flex max-w-full min-w-0 items-center gap-1 text-left text-xs text-primary hover:underline"
            >
              <span className="truncate">{boundThreadTitle}</span>
              <ExternalLinkIcon className="size-3 shrink-0" />
            </button>
          ) : null}
          {confirmDelete ? (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/5 p-2">
              <span className="flex-1 text-foreground">Delete “{task.title}”?</span>
              <Button
                size="xs"
                variant="destructive"
                disabled={!canOperate || busy}
                onClick={() =>
                  void onDelete().then((ok) => {
                    if (ok) setConfirmDelete(false);
                  })
                }
              >
                Confirm delete
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {isWebhook ? null : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canOperate || busy || task.lastRunStatus === "running"}
                  onClick={() => void onRunNow()}
                >
                  <PlayIcon className="size-3" />
                  Run now
                </Button>
              )}
              <Button size="xs" variant="outline" onClick={onEdit}>
                <PencilIcon className="size-3" />
                Edit
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canOperate || busy}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2Icon className="size-3" />
                Delete
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </li>
  );
}

function SchedulesSkeleton() {
  return (
    <div role="status" aria-label="Loading scheduled tasks…" className="space-y-2">
      {[0, 1].map((index) => (
        <div
          key={index}
          aria-hidden
          className="flex items-center justify-between gap-3 rounded-xl border border-border p-3"
        >
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton shape="pill" className="h-4 w-36" />
            <Skeleton shape="pill" className="h-3 w-48" />
          </div>
          <Skeleton shape="pill" className="h-5 w-9 shrink-0" />
        </div>
      ))}
    </div>
  );
}

export function SchedulesPanel({
  board,
  onOpenSession,
}: {
  readonly board: GoalBoard | null;
  readonly onOpenSession: (threadId: string) => void;
}) {
  const navigate = useNavigate();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const environment = usePrimaryEnvironment();
  const connected =
    environment !== null &&
    environment.connection.phase === "connected" &&
    environment.serverConfig !== null;
  const environmentId = environment?.environmentId ?? null;
  const tasksQuery = useEnvironmentQuery(
    connected && environmentId
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
    messages,
  );
  const { busyTaskId, canOperate, toggle, runNow, remove } = useScheduledTaskActions(
    connected ? environmentId : null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const openEditor = (task: ScheduledTask) => {
    if (!environmentId) return;
    if (window.innerWidth < 1024) setGoalsOpen(false);
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId, taskId: task.id },
    });
  };

  const tasks = connected && tasksQuery.error === null ? tasksQuery.data?.tasks : undefined;
  const timeZone = tasksQuery.data?.timeZone;
  const checks = board?.scheduleChecks ?? {};
  const groups = tasks ? groupScheduledTasks(tasks) : null;

  const renderGroup = (title: string, items: readonly ScheduledTask[], toneClass?: string) =>
    items.length > 0 && environmentId ? (
      <section className="space-y-2">
        <h3
          className={cn(
            "px-1 text-[11px] font-semibold tracking-wider uppercase",
            toneClass ?? "text-muted-foreground",
          )}
        >
          {title} · {items.length}
        </h3>
        <ul className="space-y-2">
          {items.map((task) => (
            <ScheduleRow
              key={task.id}
              environmentId={environmentId}
              task={task}
              timeZone={timeZone}
              timestampFormat={timestampFormat}
              nowMs={nowMs}
              check={checks[task.id]}
              canOperate={canOperate}
              busy={busyTaskId !== null}
              onToggle={() => toggle(task)}
              onRunNow={() => runNow(task)}
              onDelete={() => remove(task, { confirm: false })}
              onEdit={() => openEditor(task)}
              onOpenSession={onOpenSession}
            />
          ))}
        </ul>
      </section>
    ) : null;

  return (
    <div className="space-y-4">
      {!connected ? (
        <p className="px-1 text-sm text-muted-foreground">
          Environment offline. Reconnect to view scheduled tasks.
        </p>
      ) : tasksQuery.error ? (
        <p role="alert" className="px-1 text-sm text-destructive">
          Could not load scheduled tasks: {tasksQuery.error}
        </p>
      ) : !groups ? (
        <SchedulesSkeleton />
      ) : tasks && tasks.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">
          Nothing scheduled. Ask the manager, or add one.
        </p>
      ) : (
        <>
          {renderGroup("NEEDS ATTENTION", groups.attention, "text-red-500")}
          {renderGroup("REPEATING", groups.repeating)}
          {renderGroup("ONE-TIME", groups.oneTime)}
          {groups.paused.length > 0 && environmentId ? (
            <details className="space-y-2">
              <summary className="cursor-pointer px-1 text-xs font-medium text-muted-foreground">
                Paused · {groups.paused.length}
              </summary>
              <ul className="mt-2 space-y-2">
                {groups.paused.map((task) => (
                  <ScheduleRow
                    key={task.id}
                    environmentId={environmentId}
                    task={task}
                    timeZone={timeZone}
                    timestampFormat={timestampFormat}
                    nowMs={nowMs}
                    check={checks[task.id]}
                    canOperate={canOperate}
                    busy={busyTaskId !== null}
                    onToggle={() => toggle(task)}
                    onRunNow={() => runNow(task)}
                    onDelete={() => remove(task, { confirm: false })}
                    onEdit={() => openEditor(task)}
                    onOpenSession={onOpenSession}
                  />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}

      {board ? (
        <section className="space-y-2">
          <h3 className="px-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            BUILT IN
          </h3>
          <SessionCleanupCard board={board} />
        </section>
      ) : null}
    </div>
  );
}
