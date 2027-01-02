import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type ChatImageAttachment } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleCheckIcon,
  MessageCircleIcon,
  OctagonAlertIcon,
  ChevronRightIcon,
  CircleIcon,
  ExternalLinkIcon,
  ImagePlusIcon,
  PauseIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import {
  extractClipboardImages,
  extractImageFiles,
  forwardAttachmentsToThread,
  uploadCheckImage,
  type PendingCheckImage,
} from "./checkAttachments";
import { parseDeviationMessage } from "./checkFormat";
import {
  APPROVES_CHANGES,
  changeText,
  checkSummary,
  decisionAnswer,
  looseEndPlace,
  looseEndText,
  outcomeOf,
  partName,
  plain,
  scoreText,
  shownParts,
  withoutIds,
  type CheckLabel,
} from "./checkSummary";
import {
  goalAction,
  setGoalsOpen,
  useGoals,
  type Goal,
  type GoalProof,
  type PlatformState,
  type GoalTask,
} from "./goalsStore";
import {
  checkType,
  goalProgress,
  liveTasks,
  looseEnds,
  proofOf,
  unmatchedProof,
  type OwnerNeed,
} from "./goalStatus";
import { openThreadInOwnerWindow } from "./nodesPopoutBridge";

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs a change, keeps its button busy meanwhile and shows why it failed. */
export function useAction() {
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

export const Failure = ({ text }: { text: string | null }) =>
  text ? (
    <p role="alert" className="text-xs text-destructive">
      {text}
    </p>
  ) : null;

export function useSessions() {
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

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

export function SessionLink({
  threadId,
  children,
  wrap = false,
}: {
  threadId: string;
  children?: ReactNode;
  wrap?: boolean;
}) {
  const { title, open } = useSessions();
  return (
    <button
      type="button"
      onClick={() => open(threadId)}
      title={`Open ${title(threadId)}`}
      className="inline-flex max-w-full min-w-0 items-center gap-1 text-left text-xs text-primary hover:underline"
    >
      <span className={wrap ? "[overflow-wrap:anywhere]" : "truncate"}>
        {children ?? title(threadId)}
      </span>
      <ExternalLinkIcon className="size-3 shrink-0" />
    </button>
  );
}

const MEDIA = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i;

/** Stills and videos show in place; other files open from a link. The chat's viewer wants a session. */
export function Files({ files, threadId }: { files: readonly string[]; threadId: string | null }) {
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
export function Reply(props: {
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
        <Button
          size="xs"
          variant={canSubmit ? "default" : "outline"}
          disabled={props.busy || !canSubmit}
          onClick={() => void submit()}
        >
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

const CHECK_STYLES: Record<
  CheckLabel,
  { readonly icon: typeof CheckIcon; readonly card: string; readonly badge: string }
> = {
  Done: {
    icon: CircleCheckIcon,
    card: "border-emerald-500/40 bg-emerald-500/5",
    badge: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300",
  },
  Blocked: {
    icon: OctagonAlertIcon,
    card: "border-red-500/40 bg-red-500/5",
    badge: "bg-red-500/15 text-red-800 dark:text-red-300",
  },
  Decide: {
    icon: MessageCircleIcon,
    card: "border-violet-500/40 bg-violet-500/5",
    badge: "bg-violet-500/15 text-violet-800 dark:text-violet-300",
  },
};

const clock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** What was asked, beside what the work reached. Written for sessions, so it stays folded. */
function Judged({ task }: { task: GoalTask }) {
  const { judge } = task;
  if (!judge) return null;
  const rows = [
    ["Judged on", judge.measure],
    ["Customers have now", judge.now],
    ["Target", judge.target],
    ["Minimum", judge.minimum],
    ["Reached", scoreText(task)],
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
      <p>{plain(proof.text)}</p>
      {from.some(Boolean) ? (
        <p className="text-[11px] opacity-80">{from.filter(Boolean).join(" · ")}</p>
      ) : null}
      {path ? <Files files={[path]} threadId={task?.threadId ?? goal.managerId} /> : null}
    </div>
  );
}

export function More({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">{label}</summary>
      <div className="mt-1 space-y-1.5 border-l border-border pl-2">{children}</div>
    </details>
  );
}

/** Keep large galleries and video players unloaded until requested. */
function Gallery({
  label,
  trailing,
  children,
}: {
  label: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-1 py-0.5 text-primary hover:underline"
        >
          <ChevronRightIcon className={cn("size-3.5", open && "rotate-90")} />
          {label}
        </button>
        {trailing}
      </div>
      {open ? children : null}
    </div>
  );
}

const checkFiles = (need: OwnerNeed) =>
  [...new Set(need.files)].filter((file) => file !== need.reference);

/** The one picture or clip a card shows. */
const leadMedia = (need: OwnerNeed) => checkFiles(need).find((file) => MEDIA.test(file)) ?? null;

const CLIP = /\.(mp4|webm|mov)$/i;

const ABOUT_PICTURE =
  /\b(?:pictures?|images?|photos?|clips?|videos?|stills|screenshots?|side by side|(?:on|to) the (?:left|right)|(?:top|bottom) row)\b/i;

/** What a card says about its picture. A question whose picture nobody explained keeps it in the details. */
function leadCaption(need: OwnerNeed, lead: string | null): { show: boolean; text: string | null } {
  if (!lead) return { show: false, text: null };
  const caption = need.item?.caption?.trim();
  if (caption) return { show: true, text: plain(caption) };
  if (need.kind === "question")
    return {
      show: !parseDeviationMessage(need.text) && ABOUT_PICTURE.test(need.text),
      text: null,
    };
  // The text of a look says what it shows.
  return {
    show: true,
    text: need.kind === "look" ? null : `${CLIP.test(lead) ? "Clip" : "Picture"} from this work`,
  };
}

/** How many pictures and clips wait in the details. */
function mediaCount(files: readonly string[]): string | null {
  const media = files.filter((file) => MEDIA.test(file));
  if (media.length === 0) return null;
  const clips = media.filter((file) => CLIP.test(file)).length;
  const name = clips === 0 ? "picture" : clips === media.length ? "clip" : "file";
  return `${media.length} ${name}${media.length === 1 ? "" : "s"}`;
}

/** Everything that came with a check and isn't on the card, inside its details. */
function CheckFiles({
  need,
  lead,
  threadId,
}: {
  need: OwnerNeed;
  lead: string | null;
  threadId: string | null;
}) {
  const { reference, previews } = need;
  const rest = checkFiles(need).filter((file) => file !== lead);
  return (
    <>
      {reference ? (
        <Field label="Reference">
          <Files files={[reference]} threadId={threadId} />
        </Field>
      ) : null}
      {rest.length > 0 ? (
        <Gallery label={`${lead ? "More files" : "Files from this work"} (${rest.length})`}>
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

const PLATFORM_COLORS: Partial<Record<PlatformState["state"], string>> = {
  met: "text-emerald-500",
  "not met": "text-amber-500",
};

/** What each platform showed, and whether anyone compared them. */
function Platforms({
  states,
  met,
}: {
  states: readonly PlatformState[] | undefined;
  met: boolean;
}) {
  if (!states?.length) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {states.map(({ name, state }, index) => (
        <span key={name}>
          {index > 0 ? " · " : ""}
          {name}: <span className={PLATFORM_COLORS[state]}>{state}</span>
        </span>
      ))}
      {!met && states.every((s) => s.state === "met") ? " · not compared across platforms yet" : ""}
    </p>
  );
}

export function DoneWhen({ goal }: { goal: Goal }) {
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
            note={
              [
                proof.platform === "all" ? "All platforms" : proof.platform,
                proof.platform && proof.met === false ? "not met" : null,
                proof.wording === line.text ? null : "for an earlier wording",
              ]
                .filter(Boolean)
                .join(" · ") || null
            }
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
              <Platforms states={goal.coverage?.[line.id]} met={line.met} />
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
export function Check({ need, named }: { need: OwnerNeed; named: boolean }) {
  const { busy, error, run, act } = useAction();
  const { title: sessionTitle, open: openSession } = useSessions();
  const environmentId = usePrimaryEnvironmentId();
  const [expanded, setExpanded] = useState(true);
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
      setSentNotice(`${settled} of ${initialPartsRef.current} answered, ${partsCount} left.`);
    }
    prevPartsRef.current = partsCount;
  }, [partsCount]);
  const task = need.task ? { taskId: need.task.id } : {};
  const threadId = need.task?.threadId ?? goal.managerId;
  const finished = kind === "review" || kind === "result";
  const latestWorkThreadId =
    liveTasks(goal).findLast((t) => t.kind === "work" && !!t.threadId)?.threadId ?? null;
  const sessionThreadId =
    need.task?.threadId ??
    (finished ? (latestWorkThreadId ?? goal.managerId) : (goal.managerId ?? latestWorkThreadId));
  const goalLevel = finished && !need.task;
  const judged = (need.task ? [need.task] : finished ? liveTasks(goal) : []).filter(
    (t) => !!t.judge,
  );
  const progress = goalLevel ? goalProgress(goal) : null;
  const totalCriteria = goalLevel ? goal.doneWhen.length : 0;
  const metCriteria = goalLevel ? goal.doneWhen.filter((line) => line.met).length : 0;
  const fullText = goalLevel ? (outcomeOf(goal) ?? "No result was reported.") : plain(need.text);
  const parsedDeviations =
    kind === "question" ? parseDeviationMessage(fullText, item?.parts) : null;
  const targets = goal.doneWhen.filter((line) => item?.parts?.includes(line.id));
  const goals = useGoals().board?.goals ?? [goal];
  const loose = goalLevel ? looseEnds(goal) : [];
  const firstMedia = leadMedia(need);
  const { show: showLead, text: caption } = leadCaption(need, firstMedia);
  const lead = showLead ? firstMedia : null;
  const detailParts = [
    lead ? null : mediaCount(checkFiles(need)),
    totalCriteria > 0 ? `${totalCriteria} ${totalCriteria === 1 ? "criterion" : "criteria"}` : null,
  ].filter(Boolean);
  const detailsLabel = ["Details", ...detailParts].join(" · ");
  const type = checkType(need);
  const { label, said, points, morePoints, open, question, choices, ...summary } = checkSummary(
    need,
    goals,
  );
  const { moreQuestions, accepting, recommended, recommendation } = summary;
  const goalName = named && need.task && need.task.title !== goal.title ? goal.title : null;
  const { icon: LabelIcon, card, badge } = CHECK_STYLES[label];
  const heading = need.task ? need.task.title : named ? goal.title : null;
  const accept = item
    ? { action: "answer", itemId: item.id, accepted: true }
    : kind === "gate"
      ? { action: "accept", ...task }
      : { action: kind === "review" ? "finish" : "seen", goalId: goal.id };
  const means = (pick: "yes" | "no") =>
    withoutIds((pick === "yes" ? item?.decision?.yesMeans : item?.decision?.noMeans) ?? "", goal);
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
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold",
                badge,
              )}
            >
              <LabelIcon aria-hidden="true" className="size-3.5" />
              {label}
            </span>
            {goalName ? (
              <span className="ml-1.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                {goalName}
              </span>
            ) : null}
            {heading ? (
              <span
                className="block text-sm leading-snug font-semibold [overflow-wrap:anywhere]"
                title={goal.title}
              >
                {heading}
              </span>
            ) : !expanded ? (
              <span className="block text-xs text-foreground/90">{question ?? said}</span>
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
        {!expanded && sessionThreadId && kind !== "session" ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Open session"
            title={`Open ${sessionTitle(sessionThreadId)}`}
            onClick={() => openSession(sessionThreadId)}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <ExternalLinkIcon />
          </Button>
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
          {said ? (
            <p className="text-xs leading-relaxed text-foreground/90 [overflow-wrap:anywhere]">
              {said}
            </p>
          ) : null}
          {points.length > 0 ? (
            <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-foreground/90 [overflow-wrap:anywhere]">
              {points.map((point, idx) => (
                <li key={`${point.name ?? "point"}-${idx}`}>
                  {point.name ? <strong className="font-semibold">{point.name}: </strong> : null}
                  {point.text}
                </li>
              ))}
              {morePoints > 0 ? (
                <li className="text-amber-500">
                  {morePoints} more {morePoints === 1 ? "change" : "changes"} in Details
                </li>
              ) : null}
            </ul>
          ) : null}
          {lead ? (
            <figure className="space-y-1">
              <Files files={[lead]} threadId={threadId} />
              {caption ? (
                <figcaption className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {caption}
                </figcaption>
              ) : null}
            </figure>
          ) : null}
          {open ? <p className="text-xs text-amber-500 [overflow-wrap:anywhere]">{open}</p> : null}
          {question ? (
            <p className="text-sm leading-snug font-medium [overflow-wrap:anywhere]">{question}</p>
          ) : null}
          {choices ? (
            <p className="text-xs leading-relaxed text-foreground/90 [overflow-wrap:anywhere]">
              {choices}
            </p>
          ) : null}
          {moreQuestions > 0 ? (
            <p className="text-xs text-amber-500">
              {moreQuestions} more {moreQuestions === 1 ? "question" : "questions"} in details
            </p>
          ) : null}
          {recommended ? (
            <p className="text-xs text-foreground/90 [overflow-wrap:anywhere]">
              <span className="font-medium">Recommended:</span> {recommended}
            </p>
          ) : null}
          {accepting ? <p className="text-xs text-muted-foreground">{accepting}</p> : null}
          {item?.holdUntil ? (
            <p className="text-xs text-amber-500">
              The next task waits for you until {clock(item.holdUntil)}
            </p>
          ) : null}
          {kind === "session" ? (
            <SessionLink threadId={need.task!.threadId!}>Open the session</SessionLink>
          ) : kind === "question" ? (
            <>
              {partsCount > 1 ? (
                <p className="text-xs text-muted-foreground">
                  One answer covers {partsCount === 2 ? "both" : `all ${partsCount}`} changes.
                </p>
              ) : null}
              {recommendation && item && !item.parts ? (
                <Button
                  size="xs"
                  disabled={busy}
                  title={recommendation}
                  onClick={() =>
                    void act({
                      action: "answer",
                      itemId: item.id,
                      text: `Go with your recommendation: “${recommendation}”`,
                      ...shownParts(item),
                    }).then((ok) => {
                      if (ok) setSentNotice("Answer sent.");
                    })
                  }
                >
                  <CheckIcon />
                  Use recommendation
                </Button>
              ) : null}
              {item?.decision && !replying ? (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-1.5">
                    {(["yes", "no"] as const).map((pick) => (
                      <Button
                        key={pick}
                        size="xs"
                        variant={item.decision!.recommend === pick ? "default" : "outline"}
                        disabled={busy}
                        aria-label={pick === "yes" ? "Yes" : "No"}
                        aria-description={plain(means(pick))}
                        className="h-auto flex-col justify-start items-start gap-0 py-1.5 text-left whitespace-normal sm:h-auto"
                        onClick={() =>
                          void act(decisionAnswer(item, item.decision!, pick)).then((ok) => {
                            if (ok) setSentNotice("Answer sent.");
                          })
                        }
                      >
                        <span>{pick === "yes" ? "Yes" : "No"}</span>
                        <span className="text-[11px] font-normal opacity-80">{means(pick)}</span>
                      </Button>
                    ))}
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setReplying(true)}
                  >
                    Something else
                  </Button>
                </div>
              ) : null}
              {item?.parts && !item.decision && (!parsedDeviations || !replying) ? (
                <div className="flex flex-wrap gap-1.5">
                  {(() => {
                    const recommendsKeep = !!recommended && /^no\b/i.test(recommended.trim());
                    const acceptChangeLabel =
                      partsCount > 2
                        ? `Accept all ${partsCount} changes`
                        : partsCount === 2
                          ? "Accept both changes"
                          : "Accept";
                    const acceptOption = {
                      label:
                        recommended && !recommendsKeep
                          ? "Accept recommendation"
                          : acceptChangeLabel,
                      hint: "The work goes on as described here.",
                      text: APPROVES_CHANGES,
                      primary: !recommendsKeep,
                    };
                    const keepOption = {
                      label: recommendsKeep ? "Accept recommendation" : "Keep default",
                      hint: "Keep the original plan as agreed.",
                      text: "Keep all of it as we agreed.",
                      primary: recommendsKeep,
                    };
                    const options = recommendsKeep
                      ? [keepOption, acceptOption]
                      : [acceptOption, keepOption];
                    return options.map(({ label, hint, text, primary }) => (
                      <Button
                        key={label}
                        size="xs"
                        variant={primary ? "default" : "outline"}
                        disabled={busy}
                        aria-label={label}
                        aria-description={hint}
                        className="h-auto min-w-40 flex-1 flex-col items-start gap-0 py-1.5 text-left whitespace-normal sm:h-auto"
                        onClick={() =>
                          void act({
                            action: "answer",
                            itemId: item.id,
                            text,
                            allParts: true,
                            ...shownParts(item),
                          }).then((ok) => {
                            if (ok) setSentNotice("Answer sent.");
                          })
                        }
                      >
                        <span>{label}</span>
                        <span
                          className={cn(
                            "text-[11px] font-normal",
                            primary ? "opacity-80" : "text-muted-foreground",
                          )}
                        >
                          {hint}
                        </span>
                      </Button>
                    ));
                  })()}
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
              {replying || (!item?.decision && (!parsedDeviations || !item?.parts)) ? (
                <Reply
                  {...(item?.decision || (parsedDeviations && item?.parts)
                    ? { onCancel: () => setReplying(false) }
                    : {})}
                  placeholder={item?.parts ? "What should happen instead?" : "Your answer"}
                  send="Answer"
                  busy={busy}
                  allowImages
                  onSend={async (text, images) => {
                    const ok = await sendWithImages(
                      {
                        action: "answer",
                        itemId: item!.id,
                        text: text || "See attached image(s).",
                        ...(item?.parts ? { allParts: true } : {}),
                        ...(item ? shownParts(item) : {}),
                      },
                      images,
                    );
                    if (ok) {
                      setSentNotice("Answer sent.");
                    }
                    return ok;
                  }}
                />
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
              <Button
                size="xs"
                variant={type === "ready" ? "default" : "outline"}
                disabled={busy}
                onClick={() => void act(accept)}
              >
                <CheckIcon />
                Accept
              </Button>
              <Button size="xs" variant="outline" onClick={() => setReplying(true)}>
                Not yet
              </Button>
            </div>
          )}
          <Gallery
            label={detailsLabel}
            trailing={
              sessionThreadId && kind !== "session" ? (
                <SessionLink threadId={sessionThreadId}>Open session</SessionLink>
              ) : null
            }
          >
            <div className="space-y-2 border-l border-border pl-2 [overflow-wrap:anywhere]">
              {need.task && !goalName && heading !== goal.title ? (
                <p className="text-muted-foreground">Goal: {goal.title}</p>
              ) : null}
              {parsedDeviations ? (
                <div className="space-y-1">
                  <div className="font-medium">{parsedDeviations.intro}</div>
                  <ul className="list-disc space-y-1 pl-4">
                    {parsedDeviations.items.map((entry, idx) => (
                      <li key={`${entry.label ?? "item"}-${idx}`}>
                        {entry.label ? (
                          <strong className="block font-semibold">
                            {partName(entry.label, goal)}
                          </strong>
                        ) : null}
                        {changeText(entry.detail, goal)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="leading-relaxed whitespace-pre-wrap">
                  {kind === "question" || kind === "look" ? withoutIds(fullText, goal) : fullText}
                </p>
              )}
              {targets.map((line) => (
                <p key={line.id}>
                  <strong>Requirement {goal.doneWhen.indexOf(line) + 1}</strong> {line.text}
                </p>
              ))}
              {!parsedDeviations && item?.parts?.length ? (
                <p className="text-muted-foreground">
                  About {item.parts.map((part) => partName(part, goal)).join(" · ")}
                </p>
              ) : null}
              {loose.length > 0 ? (
                <Field label="Still open">
                  <ul className="list-disc space-y-1 pl-4">
                    {loose.map((entry) => (
                      <li key={entry.id}>
                        {looseEndText(entry)}{" "}
                        <span className="text-muted-foreground">
                          ({looseEndPlace(goal, entry, goals)})
                        </span>
                      </li>
                    ))}
                  </ul>
                </Field>
              ) : null}
              {progress && progress.total > 0 ? (
                <p className="text-muted-foreground tabular-nums">
                  {progress.done} of {progress.total} tasks done
                  {totalCriteria > 0 ? ` · ${metCriteria}/${totalCriteria} met` : ""}
                </p>
              ) : null}
              {totalCriteria > 0 ? <DoneWhen goal={goal} /> : null}
              <CheckFiles need={need} lead={lead} threadId={threadId} />
              {judged.length > 0 || need.build ? (
                <Gallery label="Technical details">
                  {judged.map((t) => (
                    <Judged key={t.id} task={t} />
                  ))}
                  {need.build ? <p className="text-muted-foreground">Build: {need.build}</p> : null}
                </Gallery>
              ) : null}
            </div>
          </Gallery>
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
