import * as Effect from "effect/Effect";

interface Lineage {
  readonly parentThreadId: string | null;
  readonly relationshipToParent: string | null;
  readonly sideChat?: boolean | undefined;
}

/**
 * The session whose devices this one uses, as `identity` in ~/Assistant/scripts/gpu_queue.py finds
 * it: helpers and side chats use their parent's, forks are on their own.
 */
export const deviceSession = <E, R>(
  threadId: string,
  lineageOf: (threadId: string) => Effect.Effect<Lineage | null, E, R>,
): Effect.Effect<string, E, R> =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    let id = threadId;
    while (!seen.has(id)) {
      seen.add(id);
      const lineage = yield* lineageOf(id);
      if (!lineage?.parentThreadId) return id;
      if (lineage.relationshipToParent !== "subagent" && !lineage.sideChat) return id;
      id = lineage.parentThreadId;
    }
    // `gpu` refuses a lineage that goes in circles, so nobody's devices are shown.
    return threadId;
  });
