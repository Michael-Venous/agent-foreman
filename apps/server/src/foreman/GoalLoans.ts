import type { GoalDevice } from "./GoalHardware.ts";
import { deviceName } from "./GoalHardware.ts";
import type { GoalStore, GoalTask } from "./GoalStore.ts";

/**
 * A task that waits for the owner can lend its device to one that could work now. `gpu lend` makes
 * the change under the queue's own lock. What is lent is kept here, so a restart changes nothing.
 */
export interface Loan {
  readonly device: GoalDevice;
  /** The task it was lent to. It is never stopped for it. */
  readonly borrower: string;
  /** The open question or look that the lender waits for. */
  readonly item: string;
  readonly at: number;
  /** Whether the lender's session heard of it. */
  readonly told: boolean;
}

const LOANS = "loans";
const LOG = "loan-log";
const LOG_LINES = 100;

const read = <A>(store: GoalStore, key: string, empty: A): A => {
  try {
    return JSON.parse(store.getMeta(key) || "null") ?? empty;
  } catch {
    return empty;
  }
};

/** Loans under way, by the ID of the task that lends. */
export const loansOf = (store: GoalStore) => read<Readonly<Record<string, Loan>>>(store, LOANS, {});

export function setLoan(store: GoalStore, lender: string, loan: Loan | null) {
  const { [lender]: _, ...rest } = loansOf(store);
  store.setMeta(LOANS, JSON.stringify(loan ? { ...rest, [lender]: loan } : rest));
}

/** `gpu lending off` sets it. Loans under way still end as usual. */
export const mayLend = (store: GoalStore) => store.getMeta("lending") !== "off";

/** Every loan, refusal and return, newest last. */
export const loanLog = (store: GoalStore) =>
  read<ReadonlyArray<{ readonly at: number; readonly text: string }>>(store, LOG, []);

export const logLoan = (store: GoalStore, at: number, text: string) =>
  store.setMeta(LOG, JSON.stringify([...loanLog(store), { at, text }].slice(-LOG_LINES)));

/** Only plain work on one local device. Everything else keeps the manager's own decision. */
export const lendable = (task: GoalTask) =>
  task.devices?.length === 1 &&
  task.devices[0] !== "colab" &&
  !task.allDevices &&
  !task.shared &&
  !task.heavy &&
  task.pause === null &&
  !task.progress.batch;

/** Whether its device is out: the task still runs, and nobody planned its hardware again since. */
export const isLent = (task: GoalTask | null) =>
  task !== null &&
  (task.status === "working" || task.status === "preparing") &&
  task.devices?.length === 0 &&
  task.dropped !== null;

export const loanLine = (store: GoalStore, { device, borrower }: Loan) =>
  `Hardware: the ${deviceName(device)} is lent to “${store.getTask(borrower)?.title ?? "another task"}” while you wait for the owner's answer. Run no \`gpu\` jobs until you get a message that it is yours: after the answer you are in its queue again. Nothing to do now, so end your turn.`;
