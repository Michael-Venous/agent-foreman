import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type ChatImageAttachment } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { readLocalStorageValue, useLocalStorage } from "~/hooks/useLocalStorage";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpIcon,
  CheckIcon,
  CircleCheckIcon,
  EyeIcon,
  MessageCircleIcon,
  OctagonAlertIcon,
  TriangleAlertIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CpuIcon,
  CircleIcon,
  ExternalLinkIcon,
  ImagePlusIcon,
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
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

import ChatMarkdown from "../ChatMarkdown";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  extractClipboardImages,
  extractImageFiles,
  forwardAttachmentsToThread,
  uploadCheckImage,
  type PendingCheckImage,
} from "./checkAttachments";
import {
  COMPACT_DEVIATION_COUNT,
  isLongCheckText,
  isLongDeviationList,
  parseDeviationMessage,
} from "./checkFormat";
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
  type GoalProof,
  type GoalTask,
} from "./goalsStore";
import {
  canPause,
  checkType,
  goalDevices,
  goalNow,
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
  proofOf,
  requirementLines,
  taskHardware,
  taskTone,
  taskDevice,
  toCheck,
  unmatchedProof,
  type GoalTone,
  type OwnerNeed,
} from "./goalStatus";
import { isTasksPopoutWindow, openTasksPopout, openThreadInOwnerWindow } from "./nodesPopoutBridge";
import { taskQueue, type QueueEntry } from "./taskQueue";
import { hasFailedSchedule } from "./schedules.logic";
import { SchedulesPanel } from "./SchedulesPanel";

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

/** Reports are written for chat, where backticks mark code. */
const plain = (text: string) => text.replaceAll("`", "");

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs a change, keeps its button busy meanwhile and shows why it failed. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const run = async (work: () => Promise<unknown>) => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, error, run, act: (body: Record<string, unknown>) => run(() => goalAction(body)) };
}

const Failure = ({ text }: { text: string | null }) =>
  text ? (
    <p role="alert" className="text-xs text-destructive">
      {text}
    </p>
  ) : null;

function useSessions() {
  const shells = useVisibleThreadShells();
  const environmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  return {
    sessions: shells.filter((s) => s.environmentId === environmentId && s.archivedAt === null),
    title: (id: string) => shells.find((s) => s.id === id)?.title ?? "Session",
    open: (threadId: string) => {
      if (!environmentId || openThreadInOwnerWindow(environmentId, threadId)) return;
      if (window.innerWidth < 1024) setGoalsOpen(false);
      void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
    },
  };
}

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

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      {children}
    </div>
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

function SessionLink({ threadId, children }: { threadId: string; children?: ReactNode }) {
  const { title, open } = useSessions();
  return (
    <button
      type="button"
      onClick={() => open(threadId)}
      title={`Open ${title(threadId)}`}
      className="inline-flex max-w-full min-w-0 items-center gap-1 text-left text-xs text-primary hover:underline"
    >
      <span className="truncate">{children ?? title(threadId)}</span>
      <ExternalLinkIcon className="size-3 shrink-0" />
    </button>
  );
}

const MEDIA = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i;

/** Stills and videos show in place; other files open from a link. The chat's viewer wants a session. */
function Files({ files, threadId }: { files: readonly string[]; threadId: string | null }) {
  const environmentId = usePrimaryEnvironmentId();
  if (files.length === 0 || !environmentId) return null;
  const text = files
    .map((path) => `${MEDIA.test(path) ? "!" : ""}[${path.split("/").at(-1)}](<${path}>)`)
    .join("\n\n");
  return (
    <ChatMarkdown
      text={text}
      cwd={undefined}
      threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId ?? "goals"))}
      className="text-xs"
    />
  );
}

/** Text plus a button (with optional pasted/dropped/picked image attachments), used for answers and change requests. */
function Reply(props: {
  readonly placeholder: string;
  readonly send: string;
  readonly onSend: (text: string, images: readonly PendingCheckImage[]) => Promise<boolean>;
  readonly onCancel?: () => void;
  readonly busy: boolean;
  readonly allowImages?: boolean;
}) {
  const [text, setText] = useState("");
  const [images, setImages] = useState<readonly PendingCheckImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  useEffect(
    () => () => {
      for (const img of imagesRef.current) URL.revokeObjectURL(img.previewUrl);
    },
    [],
  );

  const addFiles = (files: readonly File[]) => {
    if (props.busy || !props.allowImages || files.length === 0) return;
    const next: PendingCheckImage[] = files.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      name: file.name || `pasted-image-${idx + 1}.png`,
      mimeType: file.type || "image/png",
      sizeBytes: file.size,
    }));
    setImages((prev) => [...prev, ...next]);
  };

  const removeImage = (id: string) => {
    setImages((prev) => {
      const target = prev.find((img) => img.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((img) => img.id !== id);
    });
  };

  const canSubmit = text.trim().length > 0 || (props.allowImages === true && images.length > 0);
  const submit = async () => {
    if (!canSubmit) return;
    const current = images;
    if (await props.onSend(text.trim(), current)) {
      setText("");
      for (const img of current) URL.revokeObjectURL(img.previewUrl);
      setImages([]);
    }
  };
  return (
    <div
      className={cn(
        "space-y-1.5 rounded-lg transition-colors",
        dragging && "ring-2 ring-primary/60 bg-primary/5 p-1 -m-1",
      )}
      onDragOver={(event) => {
        if (!props.allowImages) return;
        event.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!props.allowImages) return;
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        if (!props.allowImages) return;
        event.preventDefault();
        setDragging(false);
        addFiles(extractImageFiles(event.dataTransfer?.files));
      }}
    >
      <Textarea
        size="sm"
        rows={2}
        autoFocus={props.onCancel !== undefined}
        value={text}
        readOnly={props.busy}
        aria-label={props.placeholder}
        placeholder={
          props.allowImages ? `${props.placeholder} (paste or drop images)` : props.placeholder
        }
        onChange={(event) => setText(event.target.value)}
        onPaste={(event) => {
          if (!props.allowImages) return;
          const pasted = extractClipboardImages(event.clipboardData);
          if (pasted.length > 0) {
            event.preventDefault();
            addFiles(pasted);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (!event.repeat && !props.busy) void submit();
          }
        }}
      />
      {images.length > 0 ? (
        <ul aria-label="Attached images" className="flex flex-wrap gap-1.5">
          {images.map((img) => (
            <li
              key={img.id}
              className="group/thumb relative size-12 overflow-hidden rounded-md border border-border bg-muted/40"
              title={img.name}
            >
              <img src={img.previewUrl} alt={img.name} className="size-full object-cover" />
              <button
                type="button"
                aria-label={`Remove ${img.name}`}
                disabled={props.busy}
                onClick={() => removeImage(img.id)}
                className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full bg-background/90 text-foreground shadow-xs hover:bg-destructive hover:text-destructive-foreground"
              >
                <XIcon className="size-2.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-1.5">
        <Button size="xs" disabled={props.busy || !canSubmit} onClick={() => void submit()}>
          {props.send}
        </Button>
        {props.allowImages ? (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              aria-label="Attach image"
              onChange={(event) => {
                addFiles(extractImageFiles(event.target.files));
                event.target.value = "";
              }}
            />
            <Button
              size="xs"
              variant="ghost"
              type="button"
              disabled={props.busy}
              aria-label="Attach image"
              title="Attach image (or paste / drop)"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlusIcon className="size-3.5" />
            </Button>
          </>
        ) : null}
        {props.onCancel ? (
          <Button size="xs" variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const CHECK_STYLES = {
  ready: {
    label: "Ready for review",
    icon: CircleCheckIcon,
    card: "border-emerald-500/40 bg-emerald-500/5",
    badge: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300",
  },
  partial: {
    label: "Partial result",
    icon: TriangleAlertIcon,
    card: "border-amber-500/40 bg-amber-500/5",
    badge: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  },
  blocked: {
    label: "Blocked",
    icon: OctagonAlertIcon,
    card: "border-red-500/40 bg-red-500/5",
    badge: "bg-red-500/15 text-red-800 dark:text-red-300",
  },
  decision: {
    label: "Decision needed",
    icon: MessageCircleIcon,
    card: "border-violet-500/40 bg-violet-500/5",
    badge: "bg-violet-500/15 text-violet-800 dark:text-violet-300",
  },
  preview: {
    label: "Preview",
    icon: EyeIcon,
    card: "border-sky-500/40 bg-sky-500/5",
    badge: "bg-sky-500/15 text-sky-800 dark:text-sky-300",
  },
};
const MAX_COMPACT_JUDGED = 3;
const clock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** What was asked, beside what the work reached. */
function Judged({ task }: { task: GoalTask }) {
  const { judge } = task;
  if (!judge) return null;
  const rows = [
    ["Judged on", judge.measure],
    ["Customers have now", judge.now],
    ["Target", judge.target],
    ["Minimum", judge.minimum],
    ["Reached", task.standing],
  ].filter((row): row is [string, string] => !!row[1]);
  return (
    <div className="space-y-1 rounded-lg border border-border/60 bg-background/50 p-2 text-foreground">
      <div className="text-xs font-medium">{task.title}</div>
      <table className="w-full text-xs">
        <tbody>
          {rows.map(([name, value]) => (
            <tr key={name} className="border-t border-border/60 align-top first:border-t-0">
              <th
                scope="row"
                className="w-28 py-1 pr-2 text-left font-normal text-muted-foreground"
              >
                {name}
              </th>
              <td className={cn("py-1", name === "Reached" && "font-medium")}>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Proof({ goal, proof, note }: { goal: Goal; proof: GoalProof; note?: string | null }) {
  const task = goal.tasks.find((t) => t.id === proof.taskId);
  const path = proof.proof?.startsWith("/") ? proof.proof : null;
  const from = [task?.title, note, path ? null : proof.proof && `Proof: ${plain(proof.proof)}`];
  return (
    <div className="text-xs text-muted-foreground">
      <p className="line-clamp-2" title={proof.text}>
        {plain(proof.text)}
      </p>
      {from.some(Boolean) ? (
        <p className="text-[11px] opacity-80">{from.filter(Boolean).join(" · ")}</p>
      ) : null}
      {path ? <Files files={[path]} threadId={task?.threadId ?? goal.managerId} /> : null}
    </div>
  );
}

function More({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">{label}</summary>
      <div className="mt-1 space-y-1.5 border-l border-border pl-2">{children}</div>
    </details>
  );
}

/** Keep large galleries and video players unloaded until requested. */
function Gallery({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1.5 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 py-0.5 text-primary hover:underline"
      >
        <ChevronRightIcon className={cn("size-3.5", open && "rotate-90")} />
        {label}
      </button>
      {open ? children : null}
    </div>
  );
}

function CheckFiles({ need, threadId }: { need: OwnerNeed; threadId: string | null }) {
  const { reference, previews } = need;
  const files = [...new Set(need.files)].filter((file) => file !== reference);
  const lead = files.find((file) => MEDIA.test(file)) ?? files[0];
  const rest = files.filter((file) => file !== lead);
  const compare = reference && lead && MEDIA.test(lead) && MEDIA.test(reference);
  if (reference && !compare) rest.push(reference);
  return (
    <>
      {compare ? (
        <div className="grid grid-cols-2 gap-2">
          <Field label="This one">
            <Files files={[lead]} threadId={threadId} />
          </Field>
          <Field label="Reference">
            <Files files={[reference]} threadId={threadId} />
          </Field>
        </div>
      ) : lead ? (
        <Files files={[lead]} threadId={threadId} />
      ) : null}
      {rest.length > 0 ? (
        <Gallery label={`More files (${rest.length})`}>
          <Files files={rest} threadId={threadId} />
        </Gallery>
      ) : null}
      {previews?.length ? (
        <Gallery label={`Earlier previews (${previews.length})`}>
          {previews
            .toSorted((a, b) => b.createdAt - a.createdAt)
            .map((preview) => (
              <div key={preview.id} className="space-y-1 border-l pl-2">
                <p className="whitespace-pre-wrap">{plain(preview.text)}</p>
                {preview.build ? <p className="text-muted-foreground">{preview.build}</p> : null}
                <Files
                  files={[
                    ...new Set([
                      ...preview.files,
                      ...(preview.reference ? [preview.reference] : []),
                    ]),
                  ]}
                  threadId={threadId}
                />
              </div>
            ))}
        </Gallery>
      ) : null}
    </>
  );
}

function DoneWhen({ goal }: { goal: Goal }) {
  const finished = goal.status === "review" || goal.status === "done";
  const loose = unmatchedProof(goal);
  return (
    <ul className="space-y-1.5">
      {goal.doneWhen.map((line) => {
        const [first, ...more] = proofOf(goal, line).map((proof) => (
          <Proof
            key={proof.id}
            goal={goal}
            proof={proof}
            note={proof.wording === line.text ? null : "for an earlier wording"}
          />
        ));
        return (
          <li key={line.id} className="flex items-start gap-2 text-sm">
            {line.met ? (
              <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-emerald-500" aria-label="Met" />
            ) : (
              <CircleIcon
                className={cn(
                  "mt-0.5 size-3.5 shrink-0",
                  finished ? "text-amber-500" : "text-muted-foreground",
                )}
                aria-label="Open"
              />
            )}
            <div className="min-w-0 space-y-0.5">
              <p>{line.text}</p>
              {finished && !line.met ? (
                <p className="text-xs text-amber-500">Still open: not proven yet</p>
              ) : null}
              {first}
              {more.length > 0 ? <More label={`${more.length} more`}>{more}</More> : null}
            </div>
          </li>
        );
      })}
      {loose.length > 0 ? (
        <li>
          <More label={`Other proof, not matched to a requirement (${loose.length})`}>
            {loose.map((proof) => (
              <Proof
                key={proof.id}
                goal={goal}
                proof={proof}
                note={proof.wording ? `was under “${proof.wording}”` : null}
              />
            ))}
          </More>
        </li>
      ) : null}
    </ul>
  );
}

/** One claim with its proof, the build it is about, and the owner's answer. */
function Check({ need, named }: { need: OwnerNeed; named: boolean }) {
  const { busy, error, run, act } = useAction();
  const environmentId = usePrimaryEnvironmentId();
  const [expanded, setExpanded] = useState(true);
  const [showFullText, setShowFullText] = useState(false);
  const [replying, setReplying] = useState(false);
  const [sentNotice, setSentNotice] = useState<string | null>(null);
  const { goal, item, kind } = need;
  const partsCount = item?.parts?.length ?? 0;
  const initialPartsRef = useRef(partsCount);
  const prevPartsRef = useRef(partsCount);
  useEffect(() => {
    if (partsCount > initialPartsRef.current) initialPartsRef.current = partsCount;
    if (prevPartsRef.current > partsCount && partsCount > 0) {
      const settled = initialPartsRef.current - partsCount;
      setSentNotice(
        `${settled} of ${initialPartsRef.current} answered · ${partsCount} ${partsCount === 1 ? "part" : "parts"} remaining.`,
      );
    }
    prevPartsRef.current = partsCount;
  }, [partsCount]);
  const task = need.task ? { taskId: need.task.id } : {};
  const threadId = need.task?.threadId ?? goal.managerId;
  const finished = kind === "review" || kind === "result";
  const goalLevel = finished && !need.task;
  const judged = (need.task ? [need.task] : finished ? liveTasks(goal) : []).filter(
    (t) => !!t.judge,
  );
  const progress = goalLevel ? goalProgress(goal) : null;
  const totalCriteria = goalLevel ? goal.doneWhen.length : 0;
  const metCriteria = goalLevel ? goal.doneWhen.filter((line) => line.met).length : 0;
  const openCriteria = totalCriteria - metCriteria;
  const leadText = goalLevel ? plain(goal.result || need.text) : plain(need.text);
  const parsedDeviations =
    kind === "question" ? parseDeviationMessage(leadText, item?.parts) : null;
  const targets = goal.doneWhen.filter((line) => item?.parts?.includes(line.id));
  const canToggleText = parsedDeviations
    ? isLongDeviationList(parsedDeviations)
    : isLongCheckText(leadText);
  const latestNote =
    goalLevel && goal.summary && goal.summary.trim() !== goal.result.trim()
      ? plain(goal.summary)
      : null;
  const visibleJudged = goalLevel ? judged.slice(0, MAX_COMPACT_JUDGED) : [];
  const hiddenJudged = goalLevel ? judged.length - visibleJudged.length : 0;
  const singleReached =
    !parsedDeviations && !goalLevel && judged.length === 1 ? (judged[0]?.standing ?? null) : null;
  const detailParts = [
    judged.length > 0 ? `${judged.length} ${judged.length === 1 ? "check" : "checks"}` : null,
    totalCriteria > 0 ? `${totalCriteria} ${totalCriteria === 1 ? "criterion" : "criteria"}` : null,
  ].filter(Boolean);
  const hasDetails = judged.length > 0 || totalCriteria > 0 || !!latestNote || targets.length > 0;
  const detailsLabel = detailParts.length > 0 ? `Details · ${detailParts.join(" · ")}` : "Details";
  const type = checkType(need);
  const { label, icon: TypeIcon, card, badge } = CHECK_STYLES[type];
  const kindLabel =
    type === "ready" && kind === "result"
      ? "Completed"
      : type === "ready" && kind === "gate"
        ? "Step ready"
        : label;
  const heading = need.task ? need.task.title : named ? goal.title : null;
  const showGoalContext = named && !!need.task && heading !== goal.title;
  const accept = item
    ? { action: "answer", itemId: item.id, accepted: true }
    : kind === "gate"
      ? { action: "accept", ...task }
      : { action: kind === "review" ? "finish" : "seen", goalId: goal.id };
  const canPauseGoal = goal.status === "active";
  const canDismiss = !!item && (kind === "look" || (kind === "question" && !item.parts));
  const dismiss = () =>
    void run(async () => {
      try {
        await goalAction({ action: "dismiss", itemId: item!.id });
      } catch (cause) {
        const text = message(cause);
        if (/dismiss/i.test(text) && /expected|action|literal/i.test(text))
          throw new Error("Dismiss will be active after the waiting server restart.");
        throw cause;
      }
    });
  const sendWithImages = (payload: Record<string, unknown>, images: readonly PendingCheckImage[]) =>
    run(async () => {
      let uploaded: ChatImageAttachment[] = [];
      if (images.length > 0) {
        if (!environmentId) throw new Error("No active environment to upload images.");
        uploaded = [];
        for (const img of images) uploaded.push(await uploadCheckImage(environmentId, img.file));
      }
      if (uploaded.length === 0) {
        await goalAction(payload);
        return;
      }
      try {
        await goalAction({ ...payload, attachments: uploaded });
      } catch (cause) {
        const text = message(cause);
        if (/attachments/i.test(text) && /unexpected|excess|expected|schema/i.test(text)) {
          await goalAction(payload);
          if (environmentId && threadId)
            await forwardAttachmentsToThread(environmentId, threadId, uploaded);
          return;
        }
        throw cause;
      }
    });
  return (
    <li
      className={cn("rounded-xl border", card, expanded ? "space-y-2 p-3" : "space-y-1 px-3 py-2")}
    >
      <div className="flex items-start gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="-m-1 flex min-w-0 flex-1 items-start gap-1.5 rounded-lg p-1 text-left hover:bg-accent/40"
        >
          <ChevronRightIcon
            className={cn(
              "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
          <span className="min-w-0 flex-1 space-y-1">
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]">
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold",
                  badge,
                )}
              >
                <TypeIcon aria-hidden="true" className="size-3.5" />
                {kindLabel}
              </span>
              {item?.parts && item.parts.length > 1 ? (
                <span className="shrink-0 font-medium text-muted-foreground tabular-nums">
                  {item.parts.length} parts
                </span>
              ) : null}
              {showGoalContext ? (
                <span className="min-w-0 flex-1 truncate text-muted-foreground" title={goal.title}>
                  {goal.title}
                </span>
              ) : null}
              {progress && progress.total > 0 ? (
                <span className="text-muted-foreground tabular-nums">
                  {progress.done === progress.total
                    ? `${progress.total} ${progress.total === 1 ? "task" : "tasks"} done`
                    : `${progress.done} of ${progress.total} tasks done`}
                </span>
              ) : null}
              {totalCriteria > 0 ? (
                <span
                  className={cn(
                    "tabular-nums",
                    openCriteria > 0 ? "font-medium text-amber-500" : "text-muted-foreground",
                  )}
                >
                  {progress && progress.total > 0 ? "· " : null}
                  {metCriteria}/{totalCriteria} met
                  {openCriteria > 0 ? ` (${openCriteria} open)` : null}
                </span>
              ) : null}
            </span>
            {heading ? (
              <span
                className={cn("block text-sm leading-snug font-semibold", !expanded && "truncate")}
              >
                {heading}
              </span>
            ) : !expanded ? (
              <span className="block truncate text-xs text-foreground/90">{leadText}</span>
            ) : null}
          </span>
        </button>
        {!expanded && kind !== "question" && type !== "partial" ? (
          <div className="shrink-0 pt-0.5">
            {kind === "session" ? (
              <SessionLink threadId={need.task!.threadId!}>Open</SessionLink>
            ) : (
              <Button size="xs" disabled={busy} onClick={() => void act(accept)}>
                <CheckIcon />
                Accept
              </Button>
            )}
          </div>
        ) : null}
        {canPauseGoal ? (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={busy}
            aria-label="Pause goal"
            title="Pause this goal"
            onClick={() => void act({ action: "pause", goalId: goal.id })}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <PauseIcon />
          </Button>
        ) : null}
        {canDismiss ? (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={busy}
            aria-label="Dismiss"
            title="Dismiss without sending"
            onClick={dismiss}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <XIcon />
          </Button>
        ) : null}
      </div>
      {expanded ? (
        <>
          {parsedDeviations ? (
            <div className="space-y-1.5 text-xs">
              <div className="font-medium text-foreground/90">{parsedDeviations.intro}</div>
              <ul className="space-y-1 rounded-lg border border-border/60 bg-background/50 px-2.5 py-2">
                {(showFullText
                  ? parsedDeviations.items
                  : parsedDeviations.items.slice(0, COMPACT_DEVIATION_COUNT)
                ).map((entry, idx) => (
                  <li key={`${entry.label ?? "item"}-${idx}`} className="flex gap-1.5 leading-snug">
                    <span className="mt-1 size-1 shrink-0 rounded-full bg-amber-500/80" />
                    <span
                      className={cn(
                        "min-w-0 flex-1 text-foreground/90",
                        !showFullText && canToggleText && "line-clamp-4",
                      )}
                    >
                      {entry.label ? (
                        <strong className="block font-semibold text-foreground">
                          {/^r-[a-f0-9]+$/i.test(entry.label)
                            ? `Requirement ${goal.doneWhen.findIndex((line) => line.id === entry.label) + 1 || idx + 1}`
                            : entry.label}
                        </strong>
                      ) : null}
                      {entry.detail}
                    </span>
                  </li>
                ))}
              </ul>
              {canToggleText ? (
                <button
                  type="button"
                  onClick={() => setShowFullText((v) => !v)}
                  className="text-[11px] font-medium text-primary hover:underline"
                >
                  {showFullText
                    ? "Show less"
                    : parsedDeviations.items.length > COMPACT_DEVIATION_COUNT
                      ? `Show more (+${parsedDeviations.items.length - COMPACT_DEVIATION_COUNT} more)`
                      : "Show more"}
                </button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-1">
              <p
                className={cn(
                  "text-xs leading-relaxed whitespace-pre-wrap text-foreground/90",
                  !showFullText && canToggleText && "line-clamp-4",
                )}
              >
                {leadText}
              </p>
              {canToggleText ? (
                <button
                  type="button"
                  onClick={() => setShowFullText((v) => !v)}
                  className="text-[11px] font-medium text-primary hover:underline"
                >
                  {showFullText ? "Show less" : "Show more"}
                </button>
              ) : null}
            </div>
          )}
          {singleReached ? (
            <div className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-background/50 px-2 py-0.5 text-[11px]">
              <span className="text-muted-foreground">Reached:</span>
              <span className="truncate font-medium text-foreground tabular-nums">
                {singleReached}
              </span>
            </div>
          ) : null}
          {visibleJudged.length > 0 ? (
            <ul className="space-y-1 rounded-lg border border-border/60 bg-background/50 px-2.5 py-1.5 text-xs">
              {visibleJudged.map((t) => {
                const outcome =
                  t.standing ??
                  (t.judge?.target ? `Target: ${t.judge.target}` : "Not measured yet");
                return (
                  <li
                    key={t.id}
                    className="flex items-baseline justify-between gap-2"
                    title={`${t.title} — ${outcome}`}
                  >
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{t.title}</span>
                    <span
                      className={cn(
                        "max-w-[52%] shrink-0 truncate tabular-nums",
                        t.standing ? "font-medium text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {outcome}
                    </span>
                  </li>
                );
              })}
              {hiddenJudged > 0 ? (
                <li className="text-[11px] text-muted-foreground">
                  +{hiddenJudged} more in details
                </li>
              ) : null}
            </ul>
          ) : null}
          <CheckFiles need={need} threadId={threadId} />
          {need.build ? <p className="text-xs text-muted-foreground">Build: {need.build}</p> : null}
          {item?.holdUntil ? (
            <p className="text-xs text-amber-500">
              The next task waits for you until {clock(item.holdUntil)}
            </p>
          ) : null}
          {hasDetails ? (
            <More label={detailsLabel}>
              {targets.map((line) => (
                <p key={line.id} className="text-foreground">
                  <strong>Requirement {goal.doneWhen.indexOf(line) + 1}</strong> {line.text}
                </p>
              ))}
              {latestNote ? (
                <div className="space-y-0.5 text-foreground">
                  <div className="text-[11px] font-medium text-muted-foreground">Latest note</div>
                  <p className="text-xs whitespace-pre-wrap">{latestNote}</p>
                </div>
              ) : null}
              {judged.map((t) => (
                <Judged key={t.id} task={t} />
              ))}
              {totalCriteria > 0 ? (
                <div className="text-foreground">
                  <DoneWhen goal={goal} />
                </div>
              ) : null}
            </More>
          ) : null}
          {kind === "session" ? (
            <SessionLink threadId={need.task!.threadId!}>Open the session</SessionLink>
          ) : kind === "question" ? (
            <>
              {partsCount > 1 ? (
                <p className="text-xs text-muted-foreground">
                  Your reply applies to all {partsCount} parts.
                </p>
              ) : null}
              {!parsedDeviations && item?.parts?.length ? (
                <p className="text-xs text-muted-foreground">
                  {item.parts
                    .map((part) => {
                      const target = targets.find((line) => line.id === part);
                      return target ? `Requirement ${goal.doneWhen.indexOf(target) + 1}` : part;
                    })
                    .join(" · ")}
                </p>
              ) : null}
              {!parsedDeviations || replying || !item?.parts ? (
                <Reply
                  {...(parsedDeviations && item?.parts
                    ? { onCancel: () => setReplying(false) }
                    : {})}
                  placeholder={item?.parts ? "What should happen instead?" : "Your answer"}
                  send={
                    item?.parts && item.parts.length > 1
                      ? `Answer all ${item.parts.length}`
                      : "Answer"
                  }
                  busy={busy}
                  allowImages
                  onSend={async (text, images) => {
                    const ok = await sendWithImages(
                      {
                        action: "answer",
                        itemId: item!.id,
                        text: text || "See attached image(s).",
                        ...(item?.parts ? { allParts: true } : {}),
                      },
                      images,
                    );
                    if (ok) {
                      setSentNotice(
                        item?.parts && item.parts.length > 1
                          ? `Answer sent for all ${item.parts.length} parts.`
                          : "Answer sent.",
                      );
                    }
                    return ok;
                  }}
                />
              ) : null}
              {item?.parts && (!parsedDeviations || !replying) ? (
                <div className="flex flex-wrap gap-1.5">
                  {[
                    [
                      parsedDeviations ? "Keep requirements" : "Keep current plan",
                      "Keep all of it as we agreed.",
                    ],
                    [
                      parsedDeviations ? "Accept as shown" : "Approve change",
                      "Yes to all of it, do this instead.",
                    ],
                  ].map(([label, text]) => (
                    <Button
                      key={label}
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void act({ action: "answer", itemId: item.id, text, allParts: true }).then(
                          (ok) => {
                            if (ok) setSentNotice("Answer sent.");
                          },
                        )
                      }
                    >
                      {label}
                    </Button>
                  ))}
                  {parsedDeviations && !replying ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setReplying(true)}
                    >
                      Give feedback
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : replying ? (
            <Reply
              placeholder="What is missing?"
              send="Send back"
              busy={busy}
              allowImages
              onCancel={() => setReplying(false)}
              onSend={(text, images) =>
                sendWithImages(
                  item
                    ? {
                        action: "answer",
                        itemId: item.id,
                        accepted: false,
                        text: text || "See attached image(s).",
                      }
                    : {
                        action: "redo",
                        goalId: goal.id,
                        ...task,
                        text: text || "See attached image(s).",
                      },
                  images,
                )
              }
            />
          ) : (
            <div className="flex flex-wrap gap-1.5">
              <Button size="xs" disabled={busy} onClick={() => void act(accept)}>
                <CheckIcon />
                Accept
              </Button>
              <Button size="xs" variant="outline" onClick={() => setReplying(true)}>
                Not yet
              </Button>
              {canPauseGoal ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void act({ action: "pause", goalId: goal.id })}
                >
                  <PauseIcon />
                  Pause
                </Button>
              ) : null}
            </div>
          )}
        </>
      ) : null}
      {sentNotice && !error ? (
        <p role="status" className="text-xs text-emerald-500">
          {sentNotice}
        </p>
      ) : null}
      <Failure text={error} />
    </li>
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

function TaskRow({ goal, task }: { goal: Goal; task: GoalTask }) {
  const { busy, error, act } = useAction();
  const working = task.status === "working" || task.status === "preparing";
  const paused = taskTone(goal, task) === "paused";
  const hardware = paused ? null : taskHardware(task);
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
        <div className="text-sm leading-tight">{task.title}</div>
        {paused ? (
          <div className="text-xs text-muted-foreground">{pauseText(task) || "Goal paused"}</div>
        ) : task.wait ? (
          <div className="text-xs text-muted-foreground">{task.wait}</div>
        ) : null}
        {heldSteps(task).map((word) => (
          <div key={word.at + word.words} className="text-xs text-amber-500">
            Waits for you: “{word.words}”
          </div>
        ))}
        {task.standing ? (
          <div className="text-xs text-muted-foreground" title={task.judge?.measure}>
            {task.judge ? `${task.judge.measure}: ` : ""}
            {task.standing}
          </div>
        ) : null}
        {/* A task that waits for a device already names it. */}
        {hardware && !task.wait?.startsWith("Waiting for the") ? (
          <div className="text-xs text-muted-foreground first-letter:uppercase">{hardware}</div>
        ) : null}
        {task.status === "done" && task.summary ? (
          <p className="line-clamp-3 text-xs text-muted-foreground" title={task.summary}>
            {plain(task.summary)}
          </p>
        ) : null}
        {task.threadId ? (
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
      {loose.length + settled.length > 0 ? (
        <DetailSection
          label={gt`Loose ends`}
          count={`${loose.length} open · ${settled.length} resolved`}
        >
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
        </DetailSection>
      ) : null}
      {extras.length > 0 ? (
        <DetailSection label={gt`Also improved`} count={extras.length}>
          <ul className="list-disc space-y-0.5 pl-4 text-xs">
            {extras.map((item) => (
              <li key={item.id}>{plain(item.text)}</li>
            ))}
          </ul>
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
            <span className={cn("size-2 shrink-0 rounded-full", TONES[goalStatus(g).tone].dot)} />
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
}: {
  goal: Goal;
  goals: readonly Goal[];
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
  const needs = ownerNeeds(goal);
  const peers = goals.filter((g) => g.status === goal.status).toSorted((a, b) => a.rank - b.rank);
  const index = peers.findIndex((g) => g.id === goal.id);
  const above = peers[index - 1];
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
      <Field label="Result">
        <p className="text-sm whitespace-pre-wrap">{goal.result}</p>
      </Field>
      {goal.doneWhen.length > 0 ? (
        <DetailSection
          label={gt`Done when`}
          count={`${goal.doneWhen.filter((line) => line.met).length} of ${goal.doneWhen.length} met`}
        >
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
      {tasks.length > 0 ? (
        <DetailSection
          label={gt`Tasks and sessions`}
          count={[tasks.length, pausedTasks(goal)].filter(Boolean).join(" · ")}
        >
          <ul className="space-y-2">
            {tasks.map((task) => (
              <TaskRow key={task.id} goal={goal} task={task} />
            ))}
          </ul>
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

export function GoalProgressBar({ goal, label }: { goal: Goal; label: string }) {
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
        {paused && label !== paused ? ` · ${paused}` : ""}
      </span>
    </span>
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
  const { tone, label } = goalStatus(goal);
  const { picked, tree } = useGoals();
  const open = picked === goal.id;
  const card = useRef<HTMLElement>(null);
  // It may have been picked on the graph.
  useEffect(() => {
    if (open) card.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const now = plain(goalNow(goal, first));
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
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm leading-tight font-medium [overflow-wrap:anywhere]">
                {goal.title}
              </span>
              {devices.map((label) => (
                <DeviceBadge key={label} label={label} />
              ))}
            </span>
            <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", TONES[tone].text)}>
              <span className={cn("size-2 rounded-full", TONES[tone].dot)} />
              {label}
            </span>
          </span>
          {open ? null : <span className="line-clamp-2 text-xs text-muted-foreground">{now}</span>}
          {!open && waits.length > 0 ? (
            <span className="block truncate text-xs text-muted-foreground">
              {waits.length === 1 ? waits[0] : gt`Waiting on ${waits.length} other goals`}
            </span>
          ) : null}
          <GoalProgressBar goal={goal} label={label} />
        </span>
      </button>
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
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{folder.name}</span>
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
    ["waiting", gt`Waiting`],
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
    const tone = goal.status === "paused" ? "paused" : goalStatus(goal).tone;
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
                    <span className="truncate" title={goal.title}>
                      {goal.title}
                    </span>
                    {device && goal.status !== "paused" ? <DeviceBadge label={device} /> : null}
                  </span>
                  {why ? (
                    <span
                      title={why}
                      className="mt-0.5 block truncate text-xs text-muted-foreground group-open/entry:whitespace-normal group-open/entry:[overflow-wrap:anywhere]"
                    >
                      {why}
                    </span>
                  ) : null}
                </summary>
                <div className="mt-2 space-y-2 text-xs [overflow-wrap:anywhere]">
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
