// @effect-diagnostics nodeBuiltinImport:off - local best-effort receipts outside the Effect scheduler.
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as DateTime from "effect/DateTime";
import { devices } from "./HardwarePolicy.ts";
import { deviceLimit, type GoalDevice } from "./GoalHardware.ts";
import type { GoalTask } from "./GoalStore.ts";

declare const __T3_GOAL_BASE__: string;
const rev = typeof __T3_GOAL_BASE__ === "string" ? __T3_GOAL_BASE__ || "dev" : "dev";
const mask = (list: readonly GoalDevice[] | null) =>
  (list ?? []).reduce((bits, d) => bits | (1 << devices.indexOf(d)), 0);
const day = (ts: number) => DateTime.formatIsoDate(DateTime.makeUnsafe(ts));
const opaque = (id: string) => /^[it]-[a-f0-9]{8}$/.test(id);
type Decision = "schedule" | "give" | "batch_request" | "release" | "drop";
type Reason =
  | "ready"
  | "hardware"
  | "hold"
  | "dependency"
  | "agreement"
  | "memory"
  | "session"
  | "paused"
  | "review"
  | "busy"
  | "assigned"
  | "returned"
  | "stopped"
  | "unavailable"
  | "observed"
  | "extras";

/** Only installed boards write to the fleet trace. Tests can inject an isolated directory. */
export function boardAudit(stateDir: string) {
  return stateDir === join(homedir(), ".local/state/agent-foreman/userdata")
    ? new GoalAudit(join(homedir(), ".cache/gpu-queue-work"))
    : undefined;
}

export class GoalAudit {
  private readonly boot = randomUUID();
  private seq = 0;
  private lost = 0;
  private pending = 0;
  private date = "";
  private readonly last = new Map<string, string>();
  private tail = Promise.resolve();

  private readonly directory: string;
  private readonly clock: () => number;
  constructor(directory: string, clock = Date.now) {
    this.directory = directory;
    this.clock = clock;
  }
  flush() {
    return this.tail;
  }

  // One ordered writer. Never wait for disk in a board action or build an unbounded backlog.
  private emit(data: object, changeKey?: string, state?: number) {
    const ts = this.clock();
    if (changeKey) {
      const signature = state === undefined ? JSON.stringify(data) : String(state);
      if (this.last.get(changeKey) === signature) return;
      if (this.last.size >= 4096) this.last.delete(this.last.keys().next().value!);
      this.last.set(changeKey, signature);
    }
    const date = day(ts);
    const seq = ++this.seq;
    if (this.pending >= 512) {
      this.lost++;
      this.last.clear();
      return;
    }
    this.pending++;
    this.tail = this.tail
      .then(async () => {
        if (this.date !== date) {
          await mkdir(this.directory, { recursive: true, mode: 0o700 });
          const cutoff = day(ts - 13 * 86400000);
          for (const name of await readdir(this.directory)) {
            const match = /^board-audit-(\d{4}-\d\d-\d\d)\.jsonl$/.exec(name);
            if (match && match[1]! < cutoff)
              await unlink(join(this.directory, name)).catch(() => {});
          }
          this.date = date;
        }
        const lost = this.lost;
        const row = { v: 1, ts, boot: this.boot, rev, seq, lost, ...data };
        await appendFile(
          join(this.directory, `board-audit-${date}.jsonl`),
          JSON.stringify(row) + "\n",
          { mode: 0o600 },
        );
        this.lost -= lost;
      })
      .catch(() => {
        this.lost++;
        this.last.clear();
      })
      .finally(() => {
        this.pending--;
      });
  }

  decision(
    event: Decision,
    t: GoalTask,
    reason: Reason,
    chosen = t.has,
    eligible: readonly GoalDevice[] | null = null,
    requested = t.devices,
    order?: number,
  ) {
    if (!opaque(t.id)) return;
    const data = {
      event,
      reason,
      task: t.id,
      round: t.round,
      request: t.progress.batch?.request?.at ?? null,
      requested: mask(requested),
      eligible: eligible === null ? null : mask(eligible),
      chosen: mask(chosen),
      before: event === "release" || event === "give" ? mask(t.has) : undefined,
      maxDevices: deviceLimit(t),
      allDevices: t.allDevices,
      shared: t.shared,
      heavy: t.heavy,
      order,
    };
    if (event === "drop") this.emit(data, "drop:" + t.id, data.eligible ?? 0);
    else if (event === "schedule")
      this.emit(data, (reason === "extras" ? "extra:" : "plan:") + t.id);
    else this.emit(data);
  }

  observe(t: GoalTask) {
    if (t.dropped) this.decision("drop", t, "observed", t.has, t.devices, t.dropped);
    else this.last.delete("drop:" + t.id);
  }

  wake(
    wake: number,
    about: readonly string[],
    reason: "added" | "settled" | "missing" | "delivered" | "cleared",
    generation = wake,
    notice?: string,
  ) {
    const category = notice?.split(":", 1)[0];
    const code =
      category && /^(disk|memory|paused|queue|idle|portable|triage|outside|hung)$/.test(category)
        ? category
        : about.some((id) => id.startsWith("i-"))
          ? "item"
          : about.some((id) => id.startsWith("t-"))
            ? "task"
            : "board";
    this.emit({
      event: reason === "added" ? "wake_add" : "wake_clear",
      reason: reason === "added" ? code : reason,
      wake,
      about: about.filter(opaque).slice(0, 32),
      key: `goal-wake:${generation}`,
    });
  }

  ask(task: string, source: string, item: string, reason: "question" | "review" | "agreement") {
    if (![task, source, item].every(opaque)) return;
    this.emit({ event: "ask_owner", task, source, item, reason, key: `ask:${item}` });
  }
}
