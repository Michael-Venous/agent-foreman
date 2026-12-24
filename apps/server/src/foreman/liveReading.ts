export type Reading<T> = {
  /** The latest good value, or undefined when there is none recent enough to show. */
  readonly value: T | undefined;
  readonly at: number | null;
  readonly refreshing: boolean;
};

/**
 * A slow reading that never holds up whoever looks at it. `peek` answers with the last value and
 * refreshes in the background, so a busy GPU driver or an offline machine only delays the refresh.
 */
export function liveReading<T>(
  load: () => Promise<T>,
  options: { readonly ttl: number; readonly maxAge: number; readonly now: () => number },
) {
  const { ttl, maxAge, now } = options;
  let latest: { readonly value: T; readonly at: number } | undefined;
  // Counted from the end of a read, so slow reads do not run back to back.
  let attempted = -Infinity;
  let pending: Promise<void> | undefined;

  function start() {
    const run = load().then(
      (value) => {
        // A read that began before a change must not bring back the state from before it.
        if (pending === run) latest = { value, at: now() };
      },
      () => undefined,
    );
    pending = run;
    void run.then(() => {
      if (pending !== run) return;
      pending = undefined;
      attempted = now();
    });
    return run;
  }
  const recent = () => (latest && now() - latest.at <= maxAge ? latest : undefined);

  function peek(): Reading<T> {
    if (!pending && now() - attempted >= ttl) void start();
    const shown = recent();
    return { value: shown?.value, at: shown?.at ?? null, refreshing: pending !== undefined };
  }
  return {
    peek,
    /** Like `peek`, but gives the very first reading a moment to arrive. */
    async soon(ms: number): Promise<Reading<T>> {
      const first = peek();
      if (first.value !== undefined || !pending) return first;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
      return peek();
    },
    /** Waits for a refresh when one is due. */
    async current(): Promise<T | undefined> {
      if (pending) await pending;
      else if (now() - attempted >= ttl) await start();
      return recent()?.value;
    },
    /** Reads again after a change, ignoring any read already under way. */
    renew: () => start(),
    /** Forgets the value when a change has made it wrong. */
    drop() {
      latest = undefined;
      attempted = -Infinity;
      pending = undefined;
    },
  };
}
