import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2Command,
  type RunId,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import type { GoalStore, GoalTask } from "./GoalStore.ts";

/**
 * Keeps the board's own messages true while they wait in a session's queue. A busy session can get
 * one an hour after it was sent, so what changed since is corrected in it or taken back.
 */

export interface QueuedMessage {
  readonly key: string;
  readonly text: string;
}

export interface GoalMail {
  /** The board's messages with these keys that wait in a session's queue. */
  readonly queued: (
    threadId: string,
    ours: (key: string) => boolean,
  ) => Effect.Effect<readonly QueuedMessage[], Error>;
  /** Gives one a new text, or takes it back with null. False when it has left the queue. */
  readonly revise: (threadId: string, key: string, text: string | null) => Effect.Effect<boolean>;
}

/**
 * What only says how a task stands: its start, hardware, changes and reminders to go on. Answers,
 * reviews and ended jobs stay true, and everything else in the queue isn't the board's.
 */
export const aboutTask =
  (taskId: string) =>
  (key: string): boolean =>
    ["goal", "goal-device", "goal-change", "goal-resumed"].some((kind) =>
      key.startsWith(`${kind}:${taskId}:`),
    );

export function makeMail(
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords" | "getMessagesById" | "dispatch">,
): GoalMail {
  const waiting = Effect.fnUntraced(function* (threadId: string, ours: (key: string) => boolean) {
    const thread = ThreadId.make(threadId);
    const { runs } = yield* threads.getThreadRecords(thread, ["runs"], {
      runStatuses: ["queued"],
    });
    // One the owner is editing is theirs now.
    const mine = runs.filter(
      (r) => r.status === "queued" && r.editHeld !== true && ours(r.userMessageId),
    );
    if (mine.length === 0) return [];
    const messages = yield* threads.getMessagesById(
      thread,
      mine.map((r) => r.userMessageId),
    );
    return mine.flatMap((run) => {
      const message = messages.get(MessageId.make(run.userMessageId));
      return message?.createdBy === "agent" && message.creationSource === "server"
        ? [{ key: String(message.id), text: message.text, runId: run.id }]
        : [];
    });
  });
  const change = (threadId: string, runId: RunId, text: string | null): OrchestrationV2Command => {
    const to = {
      commandId: CommandId.make(`goal-revise:${NodeCrypto.randomUUID()}`),
      threadId: ThreadId.make(threadId),
      runId,
    };
    return text === null
      ? { type: "queued-run.cancel", ...to }
      : { type: "queued-run.edit", ...to, text };
  };
  return {
    queued: (threadId, ours) =>
      waiting(threadId, ours).pipe(
        Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))),
      ),
    revise: (threadId, key, text) =>
      waiting(threadId, (k) => k === key).pipe(
        Effect.flatMap(([found]) =>
          found
            ? threads.dispatch(change(threadId, found.runId, text)).pipe(Effect.as(true))
            : Effect.succeed(false),
        ),
        Effect.catch(() => Effect.succeed(false)),
      ),
  };
}

/** The parts of a message that can stop being true, word for word as its session got them. */
export interface Told {
  readonly hardware?: string;
  readonly part?: string;
  readonly goal?: string;
  /** What it says once, so taking it back must not lose it. */
  readonly news?: readonly string[];
}
type Entry = Told & { readonly threadId: string };

const TOLD_KEY = "told-texts";

export function makeKeeper(store: GoalStore, mail: GoalMail) {
  const load = () => JSON.parse(store.getMeta(TOLD_KEY) || "{}") as Record<string, Entry>;
  const save = (all: Record<string, Entry>) => store.setMeta(TOLD_KEY, JSON.stringify(all));

  /** Notes what a message to a task's session says. */
  const remember = (task: GoalTask, said: Told = {}): void => {
    const all = load();
    save({ ...all, [task.id]: { ...told(task), ...said, threadId: task.threadId! } });
  };

  /** What a task's session was told last. */
  const told = (task: GoalTask): Told | undefined => {
    const entry = load()[task.id];
    return entry?.threadId === task.threadId ? entry : undefined;
  };

  /**
   * Puts the new text where a queued message still has the old one. True when one now carries it, so
   * it needs no message of its own.
   */
  const correct = Effect.fnUntraced(function* (
    task: GoalTask,
    what: "hardware" | "part" | "goal",
    next: string,
  ) {
    const threadId = task.threadId!;
    const known = told(task)?.[what];
    const queued = yield* mail
      .queued(threadId, aboutTask(task.id))
      .pipe(Effect.catch(() => Effect.succeed([])));
    let carried = false;
    for (const { key, text } of queued) {
      // A device message is nothing but its line.
      const old =
        what === "hardware" && key.startsWith("goal-device:")
          ? text.replace(/^\[Goals\] /, "")
          : known;
      if (!old || !text.includes(old)) continue;
      // Two of them would only say the same twice.
      const now = carried && key.startsWith("goal-device:") ? null : text.replace(old, () => next);
      if (now === text || (yield* mail.revise(threadId, key, now))) carried = true;
    }
    if (carried) remember(task, { [what]: next });
    return carried;
  });

  /** Takes back what waits for tasks that `over` names, and says what it said. */
  const recall = Effect.fnUntraced(function* (over: (task: GoalTask) => boolean) {
    const back: Array<{ task: GoalTask; told: Told; keys: readonly string[] }> = [];
    for (const [id, entry] of Object.entries(load())) {
      const task = store.getTask(id);
      if (task && task.threadId === entry.threadId && !over(task)) continue;
      const queued = yield* mail
        .queued(entry.threadId, aboutTask(id))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (queued === null) continue;
      const taken: QueuedMessage[] = [];
      for (const message of queued)
        if (yield* mail.revise(entry.threadId, message.key, null)) taken.push(message);
      const { [id]: _, ...rest } = load();
      save(rest);
      if (!task || taken.length === 0) continue;
      const said = (part: string | undefined) =>
        !!part && taken.some(({ text }) => text.includes(part));
      back.push({
        task,
        told: {
          ...(said(entry.goal) ? { goal: entry.goal! } : {}),
          news: (entry.news ?? []).filter(said),
        },
        keys: taken.map(({ key }) => key),
      });
    }
    return back;
  });

  return { told, remember, correct, recall };
}
