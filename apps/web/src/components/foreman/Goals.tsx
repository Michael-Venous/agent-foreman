import * as Schema from "effect/Schema";
import { readLocalStorageValue, useLocalStorage } from "~/hooks/useLocalStorage";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CpuIcon,
  CircleIcon,
  ExternalLinkIcon,
  FolderTreeIcon,
  TargetIcon,
  ListOrderedIcon,
  ListTodoIcon,
  LoaderIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  firstWords,
  nextStep,
  outcomeOf,
  plain,
  recommendedAnswer,
  scoreText,
} from "./checkSummary";
import { goalPhases, type GoalPhase } from "./goalPhases";
import { folderText, waitsElsewhere, type GoalFolder } from "./goalFolders";
import {
  goalAction,
  pickGoal,
  setGoalsOpen,
  setTasksTab,
  toggleFolder,
  useGoals,
  useLiveGoals,
  type Goal,
  type GoalBoard,
  type GoalItem,
  type GoalTask,
} from "./goalsStore";
import {
  canPause,
  goalDevices,
  goalProgress,
  goalsBefore,
  goalStatus,
  heldSteps,
  liveTasks,
  looseEnds,
  ownerNeeds,
  pauseText,
  pausedTasks,
  pausedToCheck,
  metCount,
  requirementLines,
  taskHardware,
  taskTone,
  taskDevice,
  toCheck,
  type GoalTone,
  type OwnerNeed,
} from "./goalStatus";
import { isTasksPopoutWindow, openTasksPopout } from "./nodesPopoutBridge";
import { taskQueue, type QueueEntry } from "./taskQueue";
import { hasFailedSchedule } from "./schedules.logic";
import { SchedulesPanel } from "./SchedulesPanel";
import {
  Check,
  DoneWhen,
  Failure,
  Field,
  Files,
  More,
  Reply,
  SessionLink,
  message,
  useAction,
  useSessions,
} from "./GoalCheck";

export const TONES: Record<GoalTone, { readonly text: string; readonly dot: string }> = {
  attention: { text: "text-amber-500", dot: "bg-amber-500" },
  problem: { text: "text-red-500", dot: "bg-red-500" },
  working: { text: "text-violet-500", dot: "bg-violet-500 motion-safe:animate-pulse" },
  waiting: { text: "text-sky-400", dot: "bg-sky-400" },
  paused: {
    text: "text-muted-foreground",
    dot: "border border-muted-foreground bg-muted-foreground/30",
  },
  draft: { text: "text-muted-foreground", dot: "border border-muted-foreground" },
  done: { text: "text-emerald-500", dot: "bg-emerald-500" },
};

function useHasFailedSchedule(): boolean {
  const environment = usePrimaryEnvironment();
  const connected =
    environment !== null &&
    environment.connection.phase === "connected" &&
    environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected
      ? serverEnvironment.scheduledTasksLive({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
    useMessages(),
  );
  return hasFailedSchedule(tasksQuery.data?.tasks ?? []);
}

export function GoalsButton({ className }: { className?: string }) {
  const { open, board } = useGoals();
  const needs = toCheck(board?.goals ?? []).length;
  const failedSchedule = useHasFailedSchedule();
  const parts = [
    "Tasks",
    needs > 0 ? `${needs} to check` : null,
    failedSchedule ? "scheduled task failed" : null,
  ].filter(Boolean);
  const label = parts.join(", ");
  return (
    <button
      type="button"
      aria-pressed={open}
      aria-label={label}
      title={label}
      onClick={() => setGoalsOpen(!open)}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors sm:h-8 sm:text-xs [-webkit-app-region:no-drag]",
        open
          ? "border-primary/40 bg-primary/15 text-foreground"
          : "border-border/70 bg-background/80 text-foreground/90 hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      <ListTodoIcon className="size-3.5 shrink-0" />
      <span className="hidden lg:inline">Tasks</span>
      {needs > 0 ? (
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-semibold text-foreground">
          {needs}
        </span>
      ) : null}
      {failedSchedule ? (
        <span
          aria-hidden
          data-schedule-failed-dot
          className="size-1.5 shrink-0 rounded-full bg-red-500"
        />
      ) : null}
    </button>
  );
}

function DetailSection({
  label,
  count,
  children,
}: {
  label: string;
  count?: string | number;
  children: ReactNode;
}) {
  return (
    <details className="group/detail border-t border-border/60 pt-2">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-sm py-0.5 text-xs font-medium hover:text-primary">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open/detail:rotate-90"
        />
        <span>{label}</span>
        {count != null ? (
          <span className="ml-auto text-2xs font-normal text-muted-foreground tabular-nums">
            {count}
          </span>
        ) : null}
      </summary>
      <div className="mt-2 [overflow-wrap:anywhere]">{children}</div>
    </details>
  );
}

/** One tap for every card whose session recommends a plain answer. The others stay. */
function AcceptRecommended({ needs }: { needs: readonly OwnerNeed[] }) {
  const { busy, error, run } = useAction();
  const [sent, setSent] = useState<string | null>(null);
  const ready = needs.flatMap((need) => {
    const answer = recommendedAnswer(need);
    return answer ? [{ answer, title: need.task?.title ?? need.goal.title }] : [];
  });
  const rest = needs.length - ready.length;
  const accept = () => {
    setSent(null);
    // The cards on screen at the tap, not one that arrives while they are sent.
    const chosen = ready;
    void run(async () => {
      const failed: string[] = [];
      for (const { answer, title } of chosen)
        try {
          await goalAction(answer);
        } catch (cause) {
          failed.push(`${title}: ${message(cause)}`);
        }
      const done = chosen.length - failed.length;
      if (done > 0) setSent(`${done} ${done === 1 ? "answer" : "answers"} sent.`);
      if (failed.length > 0) throw new Error(`Not sent. ${failed.join(" ")}`);
    });
  };
  if (ready.length < 2 && !busy && !sent && !error) return null;
  return (
    <div className="space-y-1.5 rounded-xl border border-border bg-muted/20 p-3">
      {ready.length >= 2 || busy ? (
        <>
          <Button size="sm" className="w-full" disabled={busy} onClick={accept}>
            <CheckIcon />
            {busy ? "Sending…" : `Yes to all ${ready.length} recommended`}
          </Button>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {ready.map(({ title }) => title).join(" · ")}
          </p>
          {rest > 0 ? (
            <p className="text-xs text-muted-foreground">
              {rest} other {rest === 1 ? "card needs its" : "cards need their"} own answer.
            </p>
          ) : null}
        </>
      ) : null}
      {sent ? (
        <p role="status" className="text-xs text-muted-foreground">
          {sent}
        </p>
      ) : null}
      <Failure text={error} />
    </div>
  );
}

/** Pauses one task or lets it go on. The session's card and the board use the same button. */
export function TaskPause({
  goal,
  task,
  onCard = false,
}: {
  goal: Goal;
  task: GoalTask;
  onCard?: boolean;
}) {
  const { busy, error, act } = useAction();
  if (!canPause(goal, task)) return null;
  // The list already has a goal-level button. Never add a second pause to its tasks.
  const parentPaused = goal.status === "paused";
  if (parentPaused && !onCard) return null;
  const paused = parentPaused || !!task.pause;
  const Icon = paused ? PlayIcon : PauseIcon;
  const name = parentPaused
    ? `Resume goal “${goal.title}”`
    : `${task.pause ? "Continue" : "Pause"} “${task.title}”`;
  const title =
    error ??
    (parentPaused
      ? `${name}. Individually paused tasks stay paused.`
      : task.pause
        ? `${name}. ${pauseText(task)}`
        : `${name}. The goal's other tasks go on.`);
  const change = () =>
    void act(
      parentPaused
        ? { action: "resume", goalId: goal.id }
        : { action: task.pause ? "resume" : "pause", taskId: task.id },
    );
  if (!onCard)
    return (
      <>
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={busy}
          aria-label={name}
          title={title}
          onClick={change}
        >
          <Icon />
        </Button>
        <Failure text={error} />
      </>
    );
  return (
    <button
      type="button"
      data-graph-ui
      disabled={busy}
      aria-label={name}
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        change();
      }}
      className={cn(
        "rounded border p-[2px] disabled:opacity-50",
        error
          ? "border-red-500/60 bg-red-500/15 text-red-300"
          : paused
            ? "border-amber-500/50 bg-amber-500/15 text-amber-300 hover:bg-amber-500/30"
            : "border-slate-600 text-slate-400 hover:bg-slate-700 hover:text-slate-200",
      )}
    >
      <Icon className="size-3" />
    </button>
  );
}

function TaskRow({ goal, task, grouped }: { goal: Goal; task: GoalTask; grouped?: boolean }) {
  const { busy, error, act } = useAction();
  const working = task.status === "working" || task.status === "preparing";
  const paused = taskTone(goal, task) === "paused";
  const hardware = paused ? null : taskHardware(task);
  const state = paused ? pauseText(task) || "Goal paused" : task.wait;
  const longState = !!state && firstWords(state) !== state;
  const score = scoreText(task);
  const summary = task.status === "done" && task.summary ? plain(task.summary) : null;
  return (
    <li className="flex items-start gap-2">
      {task.status === "done" ? (
        <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-emerald-500" aria-label="Done" />
      ) : paused ? (
        <PauseIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" aria-label="Paused" />
      ) : working ? (
        <LoaderIcon
          className="mt-0.5 size-3.5 shrink-0 text-violet-500 motion-safe:animate-spin motion-safe:[animation-duration:3s]"
          aria-label="Working"
        />
      ) : task.status === "stuck" || task.status === "gate" ? (
        <CircleIcon
          className={cn(
            "mt-0.5 size-3.5 shrink-0 fill-current",
            task.status === "gate" ? "text-amber-500" : "text-red-500",
          )}
          aria-label={task.status === "gate" ? "Needs your OK" : "Stuck"}
        />
      ) : (
        <CircleDashedIcon
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          aria-label="Waiting"
        />
      )}
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-sm leading-tight [overflow-wrap:anywhere]">{task.title}</div>
        {state ? <div className="text-xs text-muted-foreground">{firstWords(state)}</div> : null}
        {heldSteps(task).map((word) => (
          <div key={word.at + word.words} className="text-xs text-amber-500">
            Waits for you: “{word.words}”
          </div>
        ))}
        {/* A task that waits for a device already names it. */}
        {hardware && !task.wait?.startsWith("Waiting for the") ? (
          <div className="text-xs text-muted-foreground first-letter:uppercase">{hardware}</div>
        ) : null}
        {longState || score || summary ? (
          <More label="Details">
            {longState ? <p>{state}</p> : null}
            {score ? (
              <p>
                {task.judge ? `${task.judge.measure}: ` : ""}
                {score}
              </p>
            ) : null}
            {summary ? <p className="whitespace-pre-wrap">{summary}</p> : null}
          </More>
        ) : null}
        {grouped ? null : task.threadId ? (
          <SessionLink threadId={task.threadId} />
        ) : (
          <div className="text-xs text-muted-foreground">New session</div>
        )}
        <Failure text={error} />
      </div>
      <TaskPause goal={goal} task={task} />
      {task.status === "waiting" && goal.status !== "done" ? (
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={busy}
          aria-label={`Remove ${task.title}`}
          title="Remove"
          onClick={() => void act({ action: "remove", taskId: task.id })}
        >
          <XIcon />
        </Button>
      ) : null}
    </li>
  );
}

const TaskRows = ({ goal, tasks }: { goal: Goal; tasks: readonly GoalTask[] }) => (
  <ul className="space-y-2">
    {tasks.map((task) => (
      <TaskRow key={task.id} goal={goal} task={task} />
    ))}
  </ul>
);

export interface SessionMap {
  readonly name: (threadId: string) => string;
  readonly highlight: (threadId: string | null) => void;
}

/** A session's tasks stay together even if they belong to different phases. */
function TasksBySession({
  goal,
  tasks,
  sessionMap,
}: {
  goal: Goal;
  tasks: readonly GoalTask[];
  sessionMap: SessionMap;
}) {
  const groups = new Map<string | null, GoalTask[]>();
  for (const task of tasks) {
    const list = groups.get(task.threadId) ?? [];
    list.push(task);
    groups.set(task.threadId, list);
  }
  return (
    <div className="space-y-2">
      {[...groups].map(([id, assigned]) => (
        <section
          key={id ?? ""}
          data-task-session={id ?? ""}
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") sessionMap.highlight(id);
          }}
          onPointerLeave={() => sessionMap.highlight(null)}
          onFocus={() => sessionMap.highlight(id)}
          onBlur={() => sessionMap.highlight(null)}
          className="rounded-lg border border-border bg-muted/20 px-2 py-1.5 hover:border-primary/60 focus-within:border-primary/60"
        >
          {id ? (
            <SessionLink threadId={id}>{sessionMap.name(id)}</SessionLink>
          ) : (
            <span className="text-xs font-medium text-muted-foreground">
              No session assigned yet
            </span>
          )}
          <ul className="mt-1 space-y-2">
            {assigned.map((task) => (
              <TaskRow key={task.id} goal={goal} task={task} grouped />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** What moves or stands still is open. What is finished or still to come is one line. */
const OPEN_PHASES: ReadonlySet<GoalTone> = new Set(["attention", "problem", "working"]);

function Phase({ goal, phase }: { goal: Goal; phase: GoalPhase }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const bodyId = useId();
  const open = chosen ?? OPEN_PHASES.has(phase.tone);
  return (
    <section aria-label={phase.name}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setChosen(!open)}
        className="flex w-full items-center gap-1.5 rounded-sm py-1 text-left text-xs font-medium hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
        <span className={cn("size-2 shrink-0 rounded-full", TONES[phase.tone].dot)} aria-hidden />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{phase.name}</span>
        <span className="shrink-0 text-2xs font-normal text-muted-foreground tabular-nums">
          {phase.done} of {phase.tasks.length} done
        </span>
      </button>
      <div id={bodyId} hidden={!open} className="pt-1 pb-2 pl-5">
        <TaskRows goal={goal} tasks={phase.tasks} />
      </div>
    </section>
  );
}

const SELECT =
  "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

function AddTask({
  goal,
  goals,
  session = "",
  onDone,
}: {
  goal: Goal;
  goals: readonly Goal[];
  session?: string;
  onDone: () => void;
}) {
  const { busy, error, act } = useAction();
  const { sessions } = useSessions();
  const [title, setTitle] = useState("");
  const [sessionId, setSession] = useState(session);
  const [after, setAfter] = useState("");
  const [ownerGate, setGate] = useState(false);
  return (
    <form
      className="space-y-1.5 rounded-lg border border-border p-2"
      onSubmit={async (event) => {
        event.preventDefault();
        const saved = await act({
          action: "save_task",
          goalId: goal.id,
          title,
          brief: "",
          ownerGate,
          ...(sessionId ? { sessionId } : {}),
          after: after ? [after] : [],
        });
        if (saved) onDone();
      }}
    >
      <Input
        size="sm"
        autoFocus
        value={title}
        aria-label="Task"
        placeholder="What should get done?"
        onChange={(event) => setTitle(event.target.value)}
      />
      <select
        className={SELECT}
        value={sessionId}
        aria-label="Session"
        onChange={(event) => setSession(event.target.value)}
      >
        <option value="">New session</option>
        {sessionId && !sessions.some((s) => s.id === sessionId) ? (
          <option value={sessionId}>The chosen session</option>
        ) : null}
        {sessions.map((s) => (
          <option key={s.id} value={s.id}>
            {s.title}
          </option>
        ))}
      </select>
      <select
        className={SELECT}
        value={after}
        aria-label="Start"
        onChange={(event) => setAfter(event.target.value)}
      >
        <option value="">Start when the session is free</option>
        {goals.flatMap((g) => [
          ...(g.id === goal.id || g.status === "done"
            ? []
            : [
                <option key={g.id} value={g.id}>
                  After goal: {g.title}
                </option>,
              ]),
          ...liveTasks(g)
            .filter((t) => t.kind === "work" && t.status !== "done")
            .map((t) => (
              <option key={t.id} value={t.id}>
                After: {t.title}
              </option>
            )),
        ])}
      </select>
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={ownerGate}
          onChange={(event) => setGate(event.target.checked)}
        />
        Show me before the next task starts
      </label>
      <div className="flex gap-1.5">
        <Button size="xs" type="submit" disabled={busy || !title.trim()}>
          Add
        </Button>
        <Button size="xs" type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
      <Failure text={error} />
    </form>
  );
}

export function GoalForm({
  goal,
  sessionId,
  onDone,
}: {
  goal: Goal | null;
  /** The session a new goal is for. */
  sessionId?: string;
  onDone: () => void;
}) {
  const { title } = useSessions();
  const { busy, error, act } = useAction();
  const [draft, setDraft] = useState({
    title: goal?.title ?? "",
    result: goal?.result ?? "",
    boundaries: goal?.boundaries ?? "",
    approach: goal?.approach ?? "",
    managerNote: goal?.managerNote ?? "",
  });
  // One box per requirement, so that a reworded one keeps its proof. The last box adds more.
  const [lines, setLines] = useState<ReadonlyArray<{ id: string | null; text: string }>>([
    ...(goal?.doneWhen.map(({ id, text }) => ({ id, text })) ?? []),
    { id: null, text: "" },
  ]);
  const [check, setCheck] = useState(goal?.check ?? false);
  const area = (
    key: Exclude<keyof typeof draft, "title">,
    label: string,
    placeholder: string,
    rows = 2,
  ) => (
    <Field label={label}>
      <Textarea
        size="sm"
        rows={rows}
        aria-label={label}
        placeholder={placeholder}
        value={draft[key]}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
      />
    </Field>
  );
  return (
    <form
      className="space-y-2.5"
      onSubmit={async (event) => {
        event.preventDefault();
        const saved = await act({
          action: "save_goal",
          ...(goal ? { goalId: goal.id } : sessionId ? { sessionId } : {}),
          ...draft,
          doneWhen: requirementLines(lines),
          check,
        });
        if (saved) onDone();
      }}
    >
      {sessionId ? (
        <p className="text-xs text-muted-foreground">
          For {title(sessionId)}. It stays a draft until you start it.
        </p>
      ) : null}
      <Field label="Name">
        <Input
          size="sm"
          autoFocus
          aria-label="Name"
          value={draft.title}
          onChange={(event) => setDraft({ ...draft, title: event.target.value })}
        />
      </Field>
      {area("result", "Result", "What is true when this is finished?")}
      <Field label="Done when">
        <div className="space-y-1">
          {lines.map((line, index) => (
            <Textarea
              key={line.id ?? "new"}
              size="sm"
              rows={line.id === null ? 3 : 2}
              aria-label={line.id === null ? "New requirements" : `Requirement ${index + 1}`}
              placeholder={line.id === null ? "One check per line" : "Empty: removed when you save"}
              value={line.text}
              onChange={(event) =>
                setLines(lines.with(index, { id: line.id, text: event.target.value }))
              }
            />
          ))}
        </div>
      </Field>
      {area("boundaries", "Boundaries", "What must not happen or change")}
      {area("approach", "Suggested approach (optional)", "Ideas the session may use or ignore")}
      {area(
        "managerNote",
        "Manager note (private)",
        "Only you and the goals manager see this — hidden from worker sessions",
      )}
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} />
        Have a fresh session check the result first
      </label>
      <div className="flex gap-1.5">
        <Button
          size="xs"
          type="submit"
          disabled={busy || !draft.title.trim() || !draft.result.trim()}
        >
          Save
        </Button>
        <Button size="xs" type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
      <Failure text={error} />
    </form>
  );
}

function Extras({ goal, goals }: { goal: Goal; goals: readonly Goal[] }) {
  const gt = useGT();
  const titleOf = (id: string) =>
    goals.flatMap((g) => g.tasks).find((t) => t.id === id)?.title ?? "a later task";
  const { busy, error, act } = useAction();
  const [replying, setReplying] = useState<string | null>(null);
  const open = (kind: GoalItem["kind"]) =>
    goal.items.filter((i) => i.kind === kind && i.status === "open");
  const extras = open("extra");
  const loose = looseEnds(goal);
  const settled = goal.items.filter((i) => i.kind === "leftover" && i.status === "closed");
  const notes = extras.length + loose.length + settled.length;
  const ideas = open("idea");
  return (
    <>
      {ideas.map((item) => (
        <div key={item.id} className="space-y-1.5 rounded-lg border border-border p-2">
          <div className="text-[11px] font-medium text-muted-foreground">Idea</div>
          <p className="text-sm whitespace-pre-wrap">{plain(item.text)}</p>
          <Files
            files={item.files}
            threadId={goal.tasks.find((t) => t.id === item.taskId)?.threadId ?? goal.managerId}
          />
          {replying === item.id ? (
            <Reply
              placeholder="What should happen with it?"
              send="Send"
              busy={busy}
              onCancel={() => setReplying(null)}
              onSend={(text) => act({ action: "answer", itemId: item.id, text })}
            />
          ) : (
            <div className="flex gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void act({ action: "answer", itemId: item.id, text: "Yes, do it." })}
              >
                Do it
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setReplying(item.id)}>
                Reply
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void act({ action: "answer", itemId: item.id })}
              >
                Dismiss
              </Button>
            </div>
          )}
        </div>
      ))}
      <Failure text={error} />
      {notes > 0 ? (
        <DetailSection label={gt`Notes`} count={notes}>
          <div className="space-y-2">
            {loose.length + settled.length > 0 ? (
              <Field label={`Loose ends: ${loose.length} open, ${settled.length} resolved`}>
                <ul className="list-disc space-y-0.5 pl-4 text-xs">
                  {[...loose, ...settled].map((item) => (
                    <li key={item.id}>
                      {plain(item.text)}
                      <span className="block text-muted-foreground">
                        {item.status === "closed"
                          ? item.answer
                          : item.fixId
                            ? `With “${titleOf(item.fixId)}”`
                            : "The manager finds an owner for it"}
                      </span>
                    </li>
                  ))}
                </ul>
              </Field>
            ) : null}
            {extras.length > 0 ? (
              <Field label="Also improved">
                <ul className="list-disc space-y-0.5 pl-4 text-xs">
                  {extras.map((item) => (
                    <li key={item.id}>{plain(item.text)}</li>
                  ))}
                </ul>
              </Field>
            ) : null}
          </div>
        </DetailSection>
      ) : null}
    </>
  );
}

/** Goals that have to finish first. Waits set on a single task are changed with that task. */
function Before({ goal, goals }: { goal: Goal; goals: readonly Goal[] }) {
  const gt = useGT();
  const { busy, error, act } = useAction();
  const { tree } = useGoals();
  const before = goalsBefore(goal, goals);
  if (before.length === 0) return null;
  const elsewhere = new Map(
    (tree ? waitsElsewhere(tree, goal, goals) : []).map((w) => [w.goal.id, w.text]),
  );
  return (
    <DetailSection label={gt`Starts after`} count={before.length}>
      <ul className="space-y-1">
        {before.map((g) => (
          <li key={g.id} className="flex items-center gap-2 text-sm">
            <span
              className={cn("size-2 shrink-0 rounded-full", TONES[goalStatus(g, goals).tone].dot)}
            />
            <span className="min-w-0 flex-1 truncate" title={elsewhere.get(g.id) ?? g.title}>
              {elsewhere.get(g.id) ?? g.title}
            </span>
            {goal.after.includes(g.id) ? (
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={busy}
                aria-label={`Don't wait for ${g.title}`}
                title="Don't wait for this"
                onClick={() =>
                  void act({
                    action: "save_goal",
                    goalId: goal.id,
                    after: goal.after.filter((id) => id !== g.id),
                  })
                }
              >
                <XIcon />
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <Failure text={error} />
    </DetailSection>
  );
}

export function GoalDetails({
  goal,
  goals,
  addFor,
  sessionMap,
}: {
  goal: Goal;
  goals: readonly Goal[];
  /** The graph uses the same names as its session cards. */
  sessionMap?: SessionMap | undefined;
  /** Opens with a new task for this session. */
  addFor?: string;
}) {
  const gt = useGT();
  const { busy, error, act } = useAction();
  const [mode, setMode] = useState<"view" | "edit" | "task" | "remove" | "reopen">(
    addFor ? "task" : "view",
  );
  if (mode === "edit") return <GoalForm goal={goal} onDone={() => setMode("view")} />;
  const open = goal.status !== "done";
  const tasks = liveTasks(goal);
  const phases = sessionMap ? null : goalPhases(goal);
  const outstanding = tasks.filter((t) => t.status !== "done");
  const completed = tasks.filter((t) => t.status === "done");
  const needs = ownerNeeds(goal);
  const peers = goals.filter((g) => g.status === goal.status).toSorted((a, b) => a.rank - b.rank);
  const index = peers.findIndex((g) => g.id === goal.id);
  const above = peers[index - 1];
  // A card above it already has the outcome.
  const outcome =
    (goal.status === "done" || goal.status === "review") &&
    !needs.some((need) => !need.task && !need.item)
      ? outcomeOf(goal)
      : null;
  return (
    <div className="space-y-3">
      {needs.length > 0 ? (
        <ul className="space-y-2">
          {needs.map((need) => (
            <Check key={need.key} need={need} named={false} />
          ))}
        </ul>
      ) : null}
      {mode === "task" && addFor ? (
        <AddTask goal={goal} goals={goals} session={addFor} onDone={() => setMode("view")} />
      ) : null}
      <GoalProgressBar goal={goal} />
      {outcome ? (
        <Field label="Outcome">
          <p className="text-sm whitespace-pre-wrap">{outcome}</p>
        </Field>
      ) : null}
      {sessionMap && tasks.length > 0 ? (
        <>
          {outstanding.length > 0 ? (
            <Field label="Tasks by session">
              <TasksBySession goal={goal} tasks={outstanding} sessionMap={sessionMap} />
            </Field>
          ) : null}
          {completed.length > 0 ? (
            <DetailSection label="Completed tasks by session" count={completed.length}>
              <TasksBySession goal={goal} tasks={completed} sessionMap={sessionMap} />
            </DetailSection>
          ) : null}
        </>
      ) : null}
      <Field label="Asked for">
        <p className="text-sm whitespace-pre-wrap">{goal.result}</p>
      </Field>
      {goal.doneWhen.length > 0 ? (
        <DetailSection label={gt`Done when`} count={metCount(goal)}>
          <DoneWhen goal={goal} />
        </DetailSection>
      ) : null}
      {goal.boundaries ? (
        <DetailSection label={gt`Boundaries`}>
          <p className="text-sm whitespace-pre-wrap">{goal.boundaries}</p>
        </DetailSection>
      ) : null}
      {goal.approach ? (
        <DetailSection label={gt`Suggested`}>
          <p className="text-sm whitespace-pre-wrap">{goal.approach}</p>
        </DetailSection>
      ) : null}
      {goal.managerNote ? (
        <DetailSection label={gt`Manager note (private)`}>
          <p className="text-sm whitespace-pre-wrap">{goal.managerNote}</p>
        </DetailSection>
      ) : null}
      {!sessionMap && tasks.length > 0 ? (
        <DetailSection
          label={gt`Tasks and sessions`}
          count={[tasks.length, pausedTasks(goal)].filter(Boolean).join(" · ")}
        >
          {phases ? (
            <div className="space-y-1">
              {phases.map((phase) => (
                <Phase key={phase.name} goal={goal} phase={phase} />
              ))}
            </div>
          ) : (
            <TaskRows goal={goal} tasks={tasks} />
          )}
        </DetailSection>
      ) : null}
      <Before goal={goal} goals={goals} />
      {mode === "task" && !addFor ? (
        <AddTask goal={goal} goals={goals} onDone={() => setMode("view")} />
      ) : null}
      <Extras goal={goal} goals={goals} />
      {mode === "remove" ? (
        <div className="space-y-1.5 rounded-lg border border-destructive/40 p-2 text-sm">
          <p>Remove this goal? Its sessions stay. Work under way is not stopped.</p>
          <div className="flex gap-1.5">
            <Button
              size="xs"
              variant="destructive"
              disabled={busy}
              onClick={() => void act({ action: "remove", goalId: goal.id })}
            >
              Remove
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setMode("view")}>
              Cancel
            </Button>
          </div>
        </div>
      ) : mode === "reopen" ? (
        <Reply
          placeholder="What should change?"
          send="Reopen"
          busy={busy}
          onCancel={() => setMode("view")}
          onSend={async (text) => {
            const sent = await act({ action: "redo", goalId: goal.id, text });
            if (sent) setMode("view");
            return sent;
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {goal.status === "draft" || (goal.status === "paused" && goal.approval === null) ? (
            <Button
              size="xs"
              disabled={busy}
              onClick={() => void act({ action: "approve", goalId: goal.id })}
            >
              Start
            </Button>
          ) : null}
          {goal.status === "active" || goal.status === "paused" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              title={
                goal.status === "active"
                  ? "Stops its sessions now. You can still chat with them."
                  : "Its sessions go on where they stopped"
              }
              onClick={() =>
                void act({
                  action: goal.status === "active" ? "pause" : "resume",
                  goalId: goal.id,
                })
              }
            >
              {goal.status === "active" ? "Pause" : "Resume"}
            </Button>
          ) : null}
          {goal.approval !== null && (goal.status === "active" || goal.status === "paused") ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              title="You are happy with it as it is. Nothing more is started or checked."
              onClick={() => void act({ action: "finish", goalId: goal.id })}
            >
              Mark done
            </Button>
          ) : null}
          {open ? (
            <>
              <Button size="xs" variant="outline" onClick={() => setMode("edit")}>
                Edit
              </Button>
              <Button size="xs" variant="outline" onClick={() => setMode("task")}>
                Add task
              </Button>
            </>
          ) : null}
          {!open && tasks.some((t) => t.kind === "work") ? (
            <Button size="xs" variant="outline" onClick={() => setMode("reopen")}>
              Reopen
            </Button>
          ) : null}
          {open && above ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              title="Runs before the goal above it when both could start"
              onClick={() =>
                void act({
                  action: "save_goal",
                  goalId: goal.id,
                  rank: (above.rank + (peers[index - 2]?.rank ?? above.rank - 2)) / 2,
                })
              }
            >
              <ArrowUpIcon />
              Move up
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={() => setMode("remove")}>
            Remove
          </Button>
        </div>
      )}
      <Failure text={error} />
    </div>
  );
}

function GoalProgressBar({ goal }: { goal: Goal }) {
  const { done, total } = goalProgress(goal);
  const paused = pausedTasks(goal);
  if (!total || goal.status === "done") return null;
  return (
    <span className="flex items-center gap-2">
      <span className="flex h-1 flex-1 gap-0.5" aria-hidden>
        {Array.from({ length: total }, (_, i) => (
          <span
            key={i}
            className={cn("flex-1 rounded-full", i < done ? "bg-emerald-500" : "bg-muted")}
          />
        ))}
      </span>
      <span className="text-[11px] text-muted-foreground tabular-nums">
        {done} of {total} done
        {paused ? ` · ${paused}` : ""}
      </span>
    </span>
  );
}

/** One link per board session. Never infer a lead from queue order or a temporary worker. */
function ProjectSessions({ goal }: { goal: Goal }) {
  const gt = useGT();
  const { sessions } = useSessions();
  // The lead can be on standby while independently scheduled workers finish.
  const named = /^(?:Project session|Durable [^\n:]+ lead):[ \t]+(\S+)/i.exec(goal.approach)?.[1];
  const lead = sessions.find((session) => session.id === named)?.id;
  const durable = new Set<string>();
  const current = new Set<string>();
  for (const task of goal.tasks) {
    if (!task.threadId || task.status === "cancelled") continue;
    if (!task.temporary && task.kind === "work" && task.status !== "done")
      durable.add(task.threadId);
    if (task.status !== "done") current.add(task.threadId);
  }
  if (!current.size && !lead) return null;
  const project = lead ?? (durable.size === 1 ? [...durable][0] : undefined);
  if (project) current.delete(project);
  const count = current.size;
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 pb-2 pl-9 text-xs">
      {project ? <SessionLink wrap threadId={project}>{gt`Project session`}</SessionLink> : null}
      {count > 0 ? (
        <details className="min-w-0 text-muted-foreground">
          <summary className="cursor-pointer hover:text-foreground">
            {project
              ? count === 1
                ? gt`1 other session`
                : gt`${count} other sessions`
              : count === 1
                ? gt`1 session`
                : gt`${count} sessions`}
          </summary>
          <div className="mt-2 grid min-w-0 gap-2">
            {[...current].map((id) => (
              <SessionLink wrap key={id} threadId={id} />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function GoalCard({
  goal,
  goals,
  flat = false,
  first,
}: {
  goal: Goal;
  goals: readonly Goal[];
  flat?: boolean;
  first?: GoalTask | undefined;
}) {
  const gt = useGT();
  const { tone, label } = goalStatus(goal, goals);
  const { picked, tree } = useGoals();
  const open = picked === goal.id;
  const card = useRef<HTMLElement>(null);
  // It may have been picked on the graph.
  useEffect(() => {
    if (open) card.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const next = nextStep(goal, first);
  const devices = goalDevices(goal, first);
  const waits = (tree ? waitsElsewhere(tree, goal, goals) : []).map((w) => w.text);
  return (
    <article
      ref={card}
      className="scroll-my-3 rounded-xl border border-border bg-card text-card-foreground"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => pickGoal(open ? null : goal.id, "tasks", !flat)}
        className="flex w-full items-start gap-2 rounded-xl p-3 text-left hover:bg-accent/40"
      >
        <ChevronRightIcon
          className={cn(
            "mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex items-start justify-between gap-2">
            <span className="min-w-0 text-sm leading-tight font-medium [overflow-wrap:anywhere]">
              {goal.title}
            </span>
            <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", TONES[tone].text)}>
              <span className={cn("size-2 rounded-full", TONES[tone].dot)} />
              {label}
            </span>
          </span>
          {open ? null : (
            <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {next}
            </span>
          )}
          {!open && waits.length > 0 && !next.includes("Waiting for “") ? (
            <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {waits.length === 1 ? waits[0] : gt`Waiting on ${waits.length} other goals`}
            </span>
          ) : null}
          {devices.length > 0 ? (
            <span className="flex flex-wrap gap-1">
              {devices.map((label) => (
                <DeviceBadge key={label} label={label} />
              ))}
            </span>
          ) : null}
        </span>
      </button>
      {flat && !open ? <ProjectSessions goal={goal} /> : null}
      {open ? (
        <div className="border-t border-border p-3">
          <GoalDetails goal={goal} goals={goals} />
        </div>
      ) : null}
    </article>
  );
}

/** One of the owner's frames, with the frames and goals in it. */
function Folder({ folder, goals }: { folder: GoalFolder; goals: readonly Goal[] }) {
  const open = !useGoals().closedFolders.has(folder.id);
  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${folder.name}, ${folderText(folder)}`}
        onClick={() => toggleFolder(folder.id)}
        className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left hover:bg-accent/40"
      >
        <ChevronRightIcon
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
        <span className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">
          {folder.name}
        </span>
        {folder.needs > 0 ? (
          <span className="rounded-full bg-muted px-1.5 text-2xs font-medium text-foreground">
            {folder.needs} to check
          </span>
        ) : null}
        {folder.working > 0 ? (
          <span className={cn("flex items-center gap-1.5 text-xs", TONES.working.text)}>
            <span className={cn("size-2 rounded-full", TONES.working.dot)} />
            {folder.working} working
          </span>
        ) : null}
        <span className="w-13 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
          {folder.count} {folder.count === 1 ? "goal" : "goals"}
        </span>
      </button>
      {open ? (
        <div className="mt-1 mb-2 ml-3 space-y-2 border-l border-border pl-3">
          {folder.folders.map((child) => (
            <Folder key={child.id} folder={child} goals={goals} />
          ))}
          {folder.goals.map((goal) => (
            <GoalCard key={goal.id} goal={goal} goals={goals} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function BoardSettings({ board }: { board: GoalBoard }) {
  const { error, act } = useAction();
  const { sessions } = useSessions();
  return (
    <details className="rounded-xl border border-border p-3 text-xs">
      <summary className="cursor-pointer text-sm font-medium">Settings</summary>
      <div className="mt-2 space-y-2">
        <Field label="Manager session">
          <select
            className={SELECT}
            aria-label="Manager session"
            value={board.managerId ?? ""}
            onChange={(e) => void act({ action: "manager", sessionId: e.target.value })}
          >
            <option value="" disabled>
              Choose a session
            </option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </Field>
        <Failure text={error} />
      </div>
    </details>
  );
}

const DRAWER_WIDTH_KEY = "t3:goals-width";
const DEFAULT_DRAWER_WIDTH = 416;
const MIN_DRAWER_WIDTH = 340;
const MAX_DRAWER_WIDTH = 900;

function clampDrawerWidth(width: number): number {
  const max =
    typeof window !== "undefined" && window.innerWidth > MIN_DRAWER_WIDTH + 48
      ? Math.min(MAX_DRAWER_WIDTH, window.innerWidth - 48)
      : MAX_DRAWER_WIDTH;
  return Math.round(Math.min(max, Math.max(MIN_DRAWER_WIDTH, width)));
}

function readDrawerWidth(): number {
  try {
    const raw = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= MIN_DRAWER_WIDTH) return clampDrawerWidth(raw);
  } catch {
    // Ignore storage errors.
  }
  return DEFAULT_DRAWER_WIDTH;
}

function writeDrawerWidth(width: number): void {
  try {
    localStorage.setItem(DRAWER_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage errors.
  }
}

const TaskLayout = Schema.Literals(["folders", "goals", "queue"]);

export function useTaskLayout() {
  const previous = readLocalStorageValue("t3:tasks-queue-view", false, Schema.Boolean);
  return useLocalStorage("t3:tasks-layout", previous ? "queue" : "folders", TaskLayout);
}

function DeviceBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 text-2xs leading-tight text-muted-foreground">
      <CpuIcon aria-hidden className="size-3 shrink-0" />
      {label}
    </span>
  );
}

function StatusHeading({ label, tone, count }: { label: string; tone: GoalTone; count: number }) {
  return (
    <h3 className="flex items-center gap-2 px-1 text-xs font-semibold">
      <span className={cn("size-2 rounded-full", TONES[tone].dot)} aria-hidden />
      {label}
      <span className="rounded-full bg-muted px-1.5 text-2xs font-medium text-muted-foreground tabular-nums">
        {count}
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </h3>
  );
}

function MainGoals({ board }: { board: GoalBoard }) {
  const gt = useGT();
  const goalGroups = [
    ["working", gt`Working`],
    ["waiting", gt`Next`],
    ["attention", gt`Needs attention`],
    ["draft", gt`Drafts`],
    ["paused", gt`Paused`],
  ] as const;

  const { active, queued } = taskQueue(board);
  // Retain the first scheduled task for both the card order and its hardware hint.
  const first = new Map<Goal, GoalTask>();
  for (const row of [...active, ...queued]) {
    if (!first.has(row.goal)) first.set(row.goal, row.task);
  }
  const groups = new Map<GoalTone, Goal[]>();
  for (const goal of new Set([...first.keys(), ...board.goals])) {
    if (goal.status === "done") continue;
    const tone = goal.status === "paused" ? "paused" : goalStatus(goal, board.goals).tone;
    const key = tone === "problem" ? "attention" : tone;
    const group = groups.get(key) ?? [];
    group.push(goal);
    groups.set(key, group);
  }
  return (
    <section aria-label={gt`Main goals`} className="space-y-5">
      {goalGroups.map(([tone, label]) => {
        const goals = groups.get(tone);
        return goals ? (
          <section key={tone} aria-label={label} className="space-y-2">
            <StatusHeading label={label} tone={tone} count={goals.length} />
            {goals.map((goal) => (
              <GoalCard
                key={goal.id}
                goal={goal}
                goals={board.goals}
                first={first.get(goal)}
                flat
              />
            ))}
          </section>
        ) : null;
      })}
    </section>
  );
}

function QueueList({
  label,
  tone,
  entries,
  openGoal,
  numbered = false,
}: {
  label: string;
  tone: GoalTone;
  entries: QueueEntry[];
  openGoal: (id: string) => void;
  numbered?: boolean;
}) {
  if (!entries.length) return null;
  return (
    <section className="space-y-2" aria-label={label}>
      <StatusHeading label={label} count={entries.length} tone={tone} />
      <ol className="divide-y divide-border/60 rounded-lg border border-border/70">
        {entries.map(({ goal, task, tone }, index) => {
          const why = pauseText(task) || task.held || (task.wait === "Working" ? null : task.wait);
          const device = taskDevice(task);
          return (
            <li key={task.id} className="flex items-start gap-2 px-2.5 py-2">
              {numbered ? (
                <span className="min-w-4 text-right text-xs leading-5 font-medium text-sky-500 tabular-nums">
                  {index + 1}
                </span>
              ) : (
                <span
                  aria-hidden
                  className={cn("mt-1.5 size-2 shrink-0 rounded-full", TONES[tone].dot)}
                />
              )}
              <details className="group/entry min-w-0 flex-1">
                <summary className="cursor-pointer list-none rounded-sm text-left hover:text-primary">
                  <span className="flex items-start gap-2">
                    <span className="min-w-0 flex-1 text-sm leading-5 font-medium [overflow-wrap:anywhere]">
                      {task.title}
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-open/entry:rotate-90"
                    />
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="[overflow-wrap:anywhere]">{goal.title}</span>
                    {device && goal.status !== "paused" ? <DeviceBadge label={device} /> : null}
                  </span>
                  {why ? (
                    <span className="mt-0.5 block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {firstWords(why)}
                    </span>
                  ) : null}
                </summary>
                <div className="mt-2 space-y-2 text-xs [overflow-wrap:anywhere]">
                  {why && firstWords(why) !== why ? <p>{why}</p> : null}
                  {task.summary ? <p>{plain(task.summary)}</p> : null}
                  {task.brief ? (
                    <p className="whitespace-pre-wrap text-muted-foreground">{plain(task.brief)}</p>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {task.threadId ? <SessionLink threadId={task.threadId} /> : null}
                    <button
                      type="button"
                      className="text-primary hover:underline"
                      onClick={() => openGoal(goal.id)}
                    >
                      View goal
                    </button>
                  </div>
                </div>
              </details>
              {goal.status !== "paused" ? <TaskPause goal={goal} task={task} /> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function TaskQueue({ board, openGoal }: { board: GoalBoard; openGoal: (id: string) => void }) {
  const gt = useGT();
  const rows = taskQueue(board);
  const [showDone, setShowDone] = useState(false);
  return (
    <div className="space-y-4" data-task-queue>
      <QueueList label={gt`Active`} tone="working" entries={rows.active} openGoal={openGoal} />
      <QueueList
        label={gt`Queued`}
        tone="waiting"
        entries={rows.queued}
        numbered
        openGoal={openGoal}
      />
      <QueueList label={gt`Waiting`} tone="waiting" entries={rows.waiting} openGoal={openGoal} />
      <QueueList
        label={gt`Needs attention`}
        tone="attention"
        entries={rows.attention}
        openGoal={openGoal}
      />
      <QueueList
        label={gt`Paused or on hold`}
        tone="paused"
        entries={rows.paused}
        openGoal={openGoal}
      />
      {rows.unplanned.map((goal) => (
        <GoalCard key={goal.id} goal={goal} goals={board.goals} />
      ))}
      {rows.done.length > 0 ? (
        <details onToggle={(event) => setShowDone(event.currentTarget.open)}>
          <summary className="cursor-pointer px-1 text-xs font-medium text-muted-foreground">
            Completed tasks · {rows.done.length}
          </summary>
          {showDone ? (
            <div className="pt-2">
              <QueueList label={gt`Done`} tone="done" entries={rows.done} openGoal={openGoal} />
            </div>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}

function TasksPanelContent({
  onClose,
  onPopout,
}: {
  readonly onClose: () => void;
  readonly onPopout?: (() => void) | undefined;
}) {
  const { tab, board, tree, error, picked } = useGoals();
  const [layout, setLayout] = useTaskLayout();
  const queue = layout === "queue";
  const list = useRef<HTMLDivElement>(null);
  const openGoal = (id: string) => {
    pickGoal(id, "tasks", false);
    setLayout("goals");
  };
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const { open: openSession } = useSessions();
  const failedSchedule = useHasFailedSchedule();
  const start = useAction();
  const [adding, setAdding] = useState(false);
  const [checksOpen, setChecksOpen] = useState(true);
  const goals = board?.goals ?? [];
  const drafts = goals.filter((g) => g.status === "draft");
  const finished = goals.filter((g) => g.status === "done");
  const checks = toCheck(goals);
  const pausedChecks = pausedToCheck(goals);
  const handleNew = () => {
    if (tab === "schedules") {
      if (window.innerWidth < 1024) setGoalsOpen(false);
      void navigate({
        to: "/settings/scheduled-tasks",
        search: environmentId ? { environmentId } : {},
      });
      return;
    }
    setAdding(true);
  };
  return (
    <>
      <header className="flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1.5 border-b border-border px-3 max-lg:pt-safe">
        <ListTodoIcon className="size-4 shrink-0" />
        <h2 className="flex-1 text-sm font-semibold">Tasks</h2>
        {board?.managerId ? <SessionLink threadId={board.managerId}>Manager</SessionLink> : null}
        <Button size="xs" variant="outline" onClick={handleNew}>
          <PlusIcon />
          New
        </Button>
        {onPopout ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Pop out Tasks"
            title="Open Tasks in new window"
            onClick={onPopout}
          >
            <ExternalLinkIcon />
          </Button>
        ) : null}
        <Button size="icon-xs" variant="ghost" aria-label="Close tasks" onClick={onClose}>
          <XIcon />
        </Button>
      </header>
      <div
        role="tablist"
        aria-label="Tasks views"
        className="grid shrink-0 grid-cols-2 gap-1 border-b border-border bg-muted/30 p-1.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "goals"}
          onClick={() => setTasksTab("goals")}
          className={cn(
            "inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors",
            tab === "goals"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span>Goals</span>
          {checks.length > 0 ? (
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-semibold text-foreground">
              {checks.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "schedules"}
          onClick={() => setTasksTab("schedules")}
          className={cn(
            "inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors",
            tab === "schedules"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span>Scheduled tasks</span>
          {failedSchedule ? (
            <span
              aria-hidden
              data-schedule-failed-dot
              className="size-1.5 shrink-0 rounded-full bg-red-500"
            />
          ) : null}
        </button>
      </div>
      {tab === "goals" ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 pt-2">
          <div
            role="group"
            aria-label="Goal layout"
            className="inline-flex gap-0.5 rounded-lg border border-border bg-muted/30 p-0.5"
          >
            {(
              [
                ["folders", "Folders", FolderTreeIcon, "Group goals by their frames in Nodes"],
                ["goals", "Goals", TargetIcon, "One card per goal, active first and paused last"],
                ["queue", "Queue", ListOrderedIcon, "Individual tasks in scheduler order"],
              ] as const
            ).map(([value, name, Icon, title]) => (
              <button
                key={name}
                type="button"
                aria-pressed={layout === value}
                title={title}
                onClick={() => {
                  setLayout(value);
                  list.current?.scrollTo(0, 0);
                }}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                  layout === value
                    ? "bg-accent text-accent-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" aria-hidden />
                {name}
              </button>
            ))}
          </div>
          {layout !== "folders" && checks.length > 0 ? (
            <button
              type="button"
              className="text-xs text-amber-500 hover:underline"
              onClick={() => {
                setChecksOpen(true);
                list.current?.querySelector("[data-checks]")?.scrollIntoView({ block: "start" });
              }}
            >
              {checks.length} to check
            </button>
          ) : null}
        </div>
      ) : null}
      <div
        ref={list}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3 pb-safe"
      >
        {tab === "schedules" ? (
          <SchedulesPanel board={board} onOpenSession={openSession} />
        ) : (
          <>
            <Failure text={error} />
            {adding ? (
              <div className="rounded-xl border border-border p-3">
                <GoalForm goal={null} onDone={() => setAdding(false)} />
              </div>
            ) : null}
            {board && goals.length === 0 && !adding ? (
              <p className="px-1 text-sm text-muted-foreground">
                No goals yet. Tell the manager what you want done, or add one here.
              </p>
            ) : null}
            {layout === "goals" && board ? <MainGoals board={board} /> : null}
            {queue && board ? <TaskQueue board={board} openGoal={openGoal} /> : null}
            {checks.length > 0 ? (
              <section data-checks aria-label="To check" className="space-y-2">
                <button
                  type="button"
                  aria-expanded={checksOpen}
                  onClick={() => setChecksOpen((v) => !v)}
                  className="flex w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left text-xs font-medium text-muted-foreground hover:bg-accent/40 hover:text-foreground"
                >
                  <ChevronRightIcon
                    className={cn(
                      "size-3.5 shrink-0 transition-transform",
                      checksOpen && "rotate-90",
                    )}
                  />
                  <span>To check</span>
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1.5 text-[10px] font-semibold text-foreground tabular-nums">
                    {checks.length}
                  </span>
                </button>
                {checksOpen ? <AcceptRecommended needs={checks} /> : null}
                {checksOpen ? (
                  <ul className="space-y-2">
                    {checks.map((need) => (
                      <Check key={need.key} need={need} named />
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
            {pausedChecks.length > 0 ? (
              <details className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5">
                <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                  Paused · {pausedChecks.length} waiting
                </summary>
                <ul className="mt-2 space-y-2">
                  {pausedChecks.map((need) => (
                    <Check key={need.key} need={need} named />
                  ))}
                </ul>
              </details>
            ) : null}
            {layout === "folders" && tree && tree.folders.length + tree.loose.length > 0 ? (
              <section aria-label="Open goals" className="space-y-1">
                {tree.folders.map((folder) => (
                  <Folder key={folder.id} folder={folder} goals={goals} />
                ))}
                <div className="space-y-2 pt-1">
                  {tree.loose.map((goal) => (
                    <GoalCard key={goal.id} goal={goal} goals={goals} />
                  ))}
                </div>
              </section>
            ) : null}
            {!queue && drafts.length > 1 ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={start.busy}
                title={drafts.map((g) => g.title).join("\n")}
                onClick={() =>
                  void start.run(async () => {
                    for (const goal of drafts)
                      await goalAction({ action: "approve", goalId: goal.id });
                  })
                }
              >
                Start all {drafts.length} drafts
              </Button>
            ) : null}
            <Failure text={start.error} />
            {!queue && finished.length > 0 ? (
              <details open={finished.some((goal) => goal.id === picked)}>
                <summary className="cursor-pointer px-1 text-xs font-medium text-muted-foreground">
                  Done · {finished.length}
                </summary>
                <div className="mt-2 space-y-2">
                  {finished.map((goal) => (
                    <GoalCard key={goal.id} goal={goal} goals={goals} />
                  ))}
                </div>
              </details>
            ) : null}
            {board ? <BoardSettings board={board} /> : null}
          </>
        )}
      </div>
    </>
  );
}

export function GoalsDrawer({ overGraph }: { overGraph: boolean }) {
  const { open } = useGoals();
  const [width, setWidth] = useState<number>(() => readDrawerWidth());
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    if (!resizing || !open) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const onMove = (event: PointerEvent) => {
      if (!dragRef.current) return;
      const next = clampDrawerWidth(
        dragRef.current.startWidth + (dragRef.current.startX - event.clientX),
      );
      widthRef.current = next;
      setWidth(next);
    };
    const onUp = () => {
      dragRef.current = null;
      setResizing(false);
      writeDrawerWidth(widthRef.current);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [resizing, open]);

  const saveWidth = (next: number) => {
    const value = clampDrawerWidth(next);
    setWidth(value);
    writeDrawerWidth(value);
  };
  if (!open) return null;
  const panel = (
    <aside
      aria-label="Tasks"
      data-graph-ui
      data-goals-drawer
      style={{ "--goals-drawer-width": `${width}px` } as CSSProperties}
      className={cn(
        "relative flex h-dvh flex-col border-l border-border bg-background text-foreground [-webkit-app-region:no-drag]",
        overGraph
          ? "fixed inset-y-0 right-0 z-[210] w-full shadow-2xl sm:w-[var(--goals-drawer-width)]"
          : // The window's own buttons stay in the top right corner, above the panel.
            "shrink-0 lg:w-[var(--goals-drawer-width)] lg:pt-[var(--workspace-topbar-height)] max-lg:fixed max-lg:inset-0 max-lg:z-[60] max-lg:w-full",
      )}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize tasks panel"
        aria-valuemin={MIN_DRAWER_WIDTH}
        aria-valuemax={clampDrawerWidth(MAX_DRAWER_WIDTH)}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag or use arrow keys to resize. Double-click or press Enter to reset."
        onKeyDown={(event) => {
          const next = new Map([
            ["ArrowLeft", width + 20],
            ["ArrowRight", width - 20],
            ["Home", MIN_DRAWER_WIDTH],
            ["End", MAX_DRAWER_WIDTH],
            ["Enter", DEFAULT_DRAWER_WIDTH],
          ]).get(event.key);
          if (next === undefined) return;
          event.preventDefault();
          saveWidth(next);
        }}
        onPointerDown={(event) => {
          event.preventDefault();
          dragRef.current = { startX: event.clientX, startWidth: widthRef.current };
          setResizing(true);
        }}
        onDoubleClick={() => saveWidth(DEFAULT_DRAWER_WIDTH)}
        className={cn(
          "group/resize focus-visible:outline-2 focus-visible:outline-ring absolute inset-y-0 -left-1.5 z-20 w-3 cursor-col-resize touch-none select-none",
          overGraph ? "hidden sm:block" : "hidden lg:block",
        )}
      >
        <div
          className={cn(
            "mx-auto h-full w-0.5 transition-colors",
            resizing ? "bg-primary" : "bg-transparent group-hover/resize:bg-primary/60",
          )}
        />
      </div>
      <TasksPanelContent
        onClose={() => setGoalsOpen(false)}
        onPopout={() => {
          const win = openTasksPopout();
          if (win) setGoalsOpen(false);
        }}
      />
    </aside>
  );
  return overGraph ? createPortal(panel, document.body) : panel;
}

export function TasksPage() {
  useLiveGoals("tasks");
  const closeModal = useCloseAppModal();
  const isPopout = isTasksPopoutWindow();

  useEffect(() => {
    const prevTitle = document.title;
    document.title = "Tasks · T3 Code";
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
      data-goals-drawer
      className="fixed inset-0 z-[200] flex flex-col bg-background text-foreground"
    >
      <TasksPanelContent
        onClose={handleClose}
        onPopout={
          isPopout
            ? undefined
            : () => {
                const win = openTasksPopout();
                if (win) closeModal();
              }
        }
      />
    </div>,
    document.body,
  );
}
