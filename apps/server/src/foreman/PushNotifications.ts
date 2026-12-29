import { createHash } from "node:crypto";
import { blocks, openNeeds, type NeedGoal } from "@t3tools/shared/goalNeeds";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { getGoalStoreForStateDir } from "./GoalStore.ts";
import type { PushStore, PushSubscriber } from "./PushStore.ts";
import { post, readTarget, showsEveryPush, vapidKeys, type PushTarget } from "./webPush.ts";

/** A question withdrawn or answered within this time never reaches a phone. */
export const GRACE_MS = 60_000;
const EVERY = "10 seconds";
const LONGEST_RETRY_MS = 3_600_000;
const KEEP_MS = 30 * 24 * 3_600_000;
/** The finished goals the board shows too: a question on one still waits for the owner. */
const FINISHED = 30;

/** All a push says. `check` is the card's id; the words are the browser's own. */
export type PushMessage =
  | { readonly type: "ask"; readonly check: string }
  | { readonly type: "close"; readonly check: string };

type Send = (target: PushTarget, message: PushMessage) => Promise<number>;

/** Everything that holds work up now, by the id its notifications are kept under. */
export function asks(goals: readonly NeedGoal[]): ReadonlyMap<string, string> {
  return new Map(
    goals
      .flatMap((goal) => openNeeds(goal))
      .filter(blocks)
      // A task can ask in its chat and later show a result, and those are two questions.
      .map((need) => [need.item ? need.key : `${need.kind}:${need.key}`, need.key]),
  );
}

export interface Push {
  readonly publicKey: string;
  readonly has: (endpoint: string) => boolean;
  /** False when it is not a subscription this server can use. */
  readonly subscribe: (subscription: unknown) => boolean;
  readonly unsubscribe: (endpoint: string) => void;
  /** Sends what is due, and gives a line for each send that failed. */
  readonly check: () => Promise<readonly string[]>;
}

const idOf = (endpoint: string) => createHash("sha256").update(endpoint).digest("hex").slice(0, 16);

export function makePush(input: {
  readonly publicKey: string;
  readonly store: PushStore;
  readonly goals: () => readonly NeedGoal[];
  readonly send: Send;
  readonly now: () => number;
}): Push {
  const { store } = input;
  const since = new Map<string, number>();
  const failing = new Map<string, { readonly times: number; readonly until: number }>();

  /** Whether it arrived. A browser that is gone is forgotten. */
  const deliver = async (to: PushSubscriber, message: PushMessage, problems: string[]) => {
    const status = await input.send(to, message).catch(() => 0);
    if (status >= 200 && status < 300) {
      failing.delete(to.id);
      return true;
    }
    if (status === 404 || status === 410) {
      store.remove(to.id);
      failing.delete(to.id);
      return false;
    }
    const times = (failing.get(to.id)?.times ?? 0) + 1;
    const wait = Math.min(LONGEST_RETRY_MS, 30_000 * 2 ** Math.min(times, 10));
    failing.set(to.id, { times, until: input.now() + wait });
    problems.push(`${to.id} answered ${status || "nothing"}`);
    return false;
  };

  return {
    publicKey: input.publicKey,
    has: (endpoint) => store.list().some((s) => s.endpoint === endpoint),
    subscribe: (subscription) => {
      const target = readTarget(subscription);
      if (!target) return false;
      const known = [...asks(input.goals()).keys()];
      store.add({ id: idOf(target.endpoint), ...target }, known, input.now());
      return true;
    },
    unsubscribe: (endpoint) => store.remove(idOf(endpoint)),
    check: async () => {
      const subscribers = store.list();
      if (subscribers.length === 0) {
        since.clear();
        return [];
      }
      const now = input.now();
      const waiting = asks(input.goals());
      for (const id of since.keys()) if (!waiting.has(id)) since.delete(id);
      for (const id of waiting.keys()) if (!since.has(id)) since.set(id, now);
      store.forget(now - KEEP_MS);
      const sent = store.sent();
      const problems: string[] = [];
      await Promise.all(
        subscribers.map(async (to) => {
          const mine = new Map(
            sent.filter((s) => s.subscriptionId === to.id).map((s) => [s.itemId, s]),
          );
          const quiet = (failing.get(to.id)?.until ?? 0) > now;
          for (const row of mine.values()) {
            if (row.closedAt !== null || waiting.has(row.itemId)) continue;
            // One try is enough: an old notification still opens to “Already settled”.
            store.markClosed(row.itemId, to.id, now);
            if (row.sentAt === 0 || quiet || showsEveryPush(to.endpoint)) continue;
            const check = row.itemId.slice(row.itemId.indexOf(":") + 1);
            if (!(await deliver(to, { type: "close", check }, problems))) return;
          }
          if (quiet) return;
          for (const [itemId, check] of waiting) {
            const row = mine.get(itemId);
            // An item is one question for good. A task or goal that asks again has a new one.
            if (row && (row.closedAt === null || itemId === check)) continue;
            if (now - (since.get(itemId) ?? now) < GRACE_MS) continue;
            if (!(await deliver(to, { type: "ask", check }, problems))) return;
            store.markSent(itemId, to.id, now);
          }
        }),
      );
      return problems;
    },
  };
}

let primary: Push | null = null;
/** Routes reach the running service here, as they do the goal board. */
export const getPrimaryPush = (): Push | null => primary;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const keys = vapidKeys(yield* secrets.getOrCreateRandom("web-push-vapid", 32));
    const store = getGoalStoreForStateDir(config.stateDir);
    const push = makePush({
      publicKey: keys.publicKey,
      store: store.push,
      goals: () => store.listGoals({ finished: FINISHED }),
      send: (target, message) => post(keys, target, message, message.check),
      now: Date.now,
    });
    primary = push;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (primary === push) primary = null;
      }),
    );
    yield* Effect.forever(
      Effect.promise(() => push.check()).pipe(
        Effect.tap((problems) =>
          problems.length > 0
            ? Effect.logWarning("foreman.push.sendFailed", { problems })
            : Effect.void,
        ),
        Effect.catchCause((cause) => Effect.logWarning("foreman.push.failed", { cause })),
        Effect.andThen(Effect.sleep(EVERY)),
      ),
      { disableYield: true },
    ).pipe(Effect.forkScoped);
  }).pipe(
    // The board works without notifications.
    Effect.catchCause((cause) => Effect.logWarning("foreman.push.unavailable", { cause })),
  ),
);
