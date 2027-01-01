// @effect-diagnostics-next-line nodeBuiltinImport:off -- Standalone Node reader, also called outside the Effect runtime.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Paths passed directly to node:sqlite and execFile.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { HardwareState } from "./GoalHardware.ts";
import type { GoalTask } from "./GoalStore.ts";
import { readHardwarePolicy } from "./HardwarePolicy.ts";
import type { DeviceJob } from "./HungJobs.ts";
import { liveReading } from "./liveReading.ts";
import type { T3NodeGraphStore } from "./NodeGraphStore.ts";
import { lastOutput } from "./SubmittedJobs.ts";

type Store = Pick<T3NodeGraphStore, "getMeta" | "setMeta" | "listScratchlist">;
export type SessionMode = "personal" | "lean" | "bare";
export const bareProvider = "qwen-bare";
export function sessionMode(
  store: Pick<Store, "getMeta"> | null,
  id: string,
  provider: string,
): SessionMode {
  if (provider === bareProvider) return "bare";
  const saved = store?.getMeta("context:" + id);
  return saved === "lean" ? "lean" : "personal";
}

function excerpt(value: unknown, limit = 180) {
  if (typeof value !== "string") return "";
  return value
    .replace(/!\[[^\]]*\]\([^\n]*?\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

// Read only small indexed slices. Don't materialize transcripts or subscribe to every thread.
export function sessionBriefs(stateDir: string, store: Store, ids: string[]) {
  const db = new DatabaseSync(join(stateDir, "statev2.sqlite"), { readOnly: true });
  try {
    const thread = db.prepare(`SELECT provider_instance_id FROM orchestration_v2_projection_threads
      WHERE thread_id=? AND deleted_at IS NULL AND archived_at IS NULL`);
    const run =
      db.prepare(`SELECT run_id, requested_at, provider_instance_id, json_extract(payload_json,'$.contextHandoffId') AS handoff
      FROM orchestration_v2_projection_runs
      WHERE thread_id=? AND status NOT IN ('cancelled','rolled_back','queued') ORDER BY ordinal DESC LIMIT 1`);
    const message =
      db.prepare(`SELECT substr(json_extract(payload_json,'$.text'),1,640) AS body, updated_at,run_id
      FROM orchestration_v2_projection_messages WHERE thread_id=? AND role=?
      AND (role='assistant' OR json_extract(payload_json,'$.createdBy')='user')
      AND length(trim(json_extract(payload_json,'$.text')))>0 ORDER BY created_at DESC LIMIT 1`);
    const plan = db.prepare(`SELECT payload_json FROM orchestration_v2_projection_plans
      WHERE run_id=? AND thread_id=? AND kind='todo_list' AND status!='superseded' ORDER BY rowid DESC LIMIT 1`);
    const pending =
      db.prepare(`SELECT runtime_request_id, kind, json_extract(payload_json,'$.responseCapability.type') != 'message' AS blocking
      FROM orchestration_v2_projection_runtime_requests WHERE thread_id=? AND status='pending'
      ORDER BY coalesce(blocking,1) DESC LIMIT 1`);
    const question =
      db.prepare(`SELECT substr(json_extract(payload_json,'$.questions[0].question'),1,240) AS body
      FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND type='user_input_request'
      AND json_extract(payload_json,'$.requestId')=? ORDER BY ordinal DESC LIMIT 1`);
    return ids.flatMap((id) => {
      const t = thread.get(id);
      if (!t) return [];
      const latest = run.get(id);
      const ask = pending.get(id);
      const request = message.get(id, "user");
      const answer = message.get(id, "assistant");
      const planRow = latest && plan.get(latest.run_id!, id);
      const steps = planRow ? JSON.parse(String(planRow.payload_json)).steps : [];
      const update = JSON.parse(store.getMeta("brief:" + id) ?? "{}");
      const current = latest && update.at >= Date.parse(String(latest.requested_at));
      const provider = String(latest?.provider_instance_id ?? t.provider_instance_id);
      const mode = sessionMode(store, id, provider);
      return [
        {
          id,
          mode,
          handoff: mode !== "bare" && !!latest?.handoff,
          home: store.getMeta("home:" + id) ?? "",
          hardware: readHardwarePolicy(store.getMeta("gpu-policy:" + id)),
          started: !!latest,
          objective: store.getMeta("objective:" + id) || update.objective || "",
          request: excerpt(request?.body),
          latest: answer?.run_id === latest?.run_id ? excerpt(answer?.body) : "",
          updated: answer?.run_id === latest?.run_id ? answer?.updated_at : null,
          blocking: ask?.blocking !== 0,
          question:
            ask?.kind === "user_input"
              ? excerpt(question.get(id, ask.runtime_request_id!)?.body, 240)
              : "",
          milestone: current ? update.milestone : undefined,
          milestoneAt: current ? update.at : undefined,
          steps: steps.slice(0, 30).map((s: { text: string; status: string }) => ({
            text: excerpt(s.text, 140),
            status: s.status,
          })),
          notes: store
            .listScratchlist(id)
            .slice(0, 3)
            .map((n) => excerpt(n.text)),
        },
      ];
    });
  } finally {
    db.close();
  }
}

function quoteResourceArg(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function resourceCommand(
  id: string,
  target = "any",
  task = "GPU job",
  eta = "10m",
  profile = false,
  background = false,
) {
  return [
    "gpu",
    background ? "submit" : "run",
    target,
    ...(profile ? ["--profile"] : []),
    "--contact",
    quoteResourceArg(id),
    "-l",
    quoteResourceArg(excerpt(task, 100)),
    "--eta",
    eta,
    "--",
  ].join(" ");
}

export function updateBrief(store: Store, id: string, objective?: string, milestone?: string) {
  const key = "brief:" + id;
  const prev = JSON.parse(store.getMeta(key) ?? "{}");
  const at = wallTime();
  store.setMeta(
    key,
    JSON.stringify({
      at,
      objective: excerpt(objective ?? prev.objective, 160),
      milestone: excerpt(milestone ?? prev.milestone, 180),
    }),
  );
  return { updated: true };
}

const execute = promisify(execFile);
type Job = {
  pid?: number;
  started_at?: number;
  start_key?: string;
  label?: string;
  session?: string;
  contact?: string;
  eta_at?: number;
  borrowed?: boolean;
  root?: string;
  level?: number;
  position?: number;
  profile?: boolean;
  queued_at?: number;
  duration_s?: number;
  estimate_s?: number | null;
  job?: string;
  auto_hold?: boolean;
  hold_source?: string | null;
  clears_at?: number | null;
};
type NotebookState = {
  state: "active" | "signed-in" | "closed" | "blocked" | "unconfirmed";
  at: number;
  gpu?: string | null;
  rate?: number | null;
};
type JobCoverage = {
  minutes: number;
  percent: number;
  gap: number;
  estimates: number;
  count: number;
};
type Device = {
  notebook?: NotebookState | null;
  personal_since?: number;
  given?: { task: string; session?: string } | null;
  temperature?: string;
  holder?: Job;
  waiting: Job[];
  used_mib?: string;
  total_mib?: string;
  utilization_pct?: string;
  processes?: { process: string }[];
};
export type PublicJob = ReturnType<typeof publicJob>;
export type LocalDeviceStatus = {
  notebook?: NotebookState | null;
  id: string;
  personal: number | null;
  /** The goal task it belongs to, with its session. */
  given: string | null;
  temperature: number | null;
  holder: PublicJob | null;
  waiting: PublicJob[];
  used: number;
  total: number;
  utilization: number | null;
  busy: boolean;
};
function publicJob(job: Job) {
  return {
    lease:
      job.pid && job.started_at ? [job.pid, job.start_key ?? "", job.started_at].join("-") : null,
    task: excerpt(job.label, 100),
    session: excerpt(job.session, 80),
    contact: excerpt(job.contact, 1024),
    eta: job.eta_at ? job.eta_at * 1000 : null,
    borrowed: !!job.borrowed,
    root: excerpt(job.root, 1024),
    priority: job.level ?? 0,
    position: job.position,
    profile: job.profile,
    queued: job.queued_at ? job.queued_at * 1000 : null,
    duration: job.duration_s,
    waitSeconds: job.estimate_s,
    job: job.job,
    ...(job.auto_hold ? { autoHold: true as const } : {}),
    ...(job.hold_source ? { holdSource: job.hold_source } : {}),
    ...(job.clears_at ? { clearsAt: job.clears_at } : {}),
  };
}
async function readDevices(...options: string[]): Promise<LocalDeviceStatus[]> {
  const { stdout } = await execute(
    join(homedir(), ".local/bin/gpu"),
    ["status", "--json", ...options],
    { timeout: 4000 },
  );
  const data = JSON.parse(stdout) as Record<string, Device>;
  return Object.entries(data).map(([id, d]) => ({
    id,
    ...(id === "colab" ? { notebook: d.notebook ?? null } : {}),
    personal: d.personal_since ? d.personal_since * 1000 : null,
    given: d.given
      ? `“${excerpt(d.given.task, 80)}”${d.given.session ? ` (${excerpt(d.given.session, 80)})` : ""}`
      : null,
    temperature: Number(d.temperature) || null,
    holder: d.holder ? publicJob(d.holder) : null,
    waiting: d.waiting.map(publicJob),
    used: Number(d.used_mib) || 0,
    total: Number(d.total_mib) || 0,
    utilization:
      d.utilization_pct && Number.isFinite(Number(d.utilization_pct))
        ? Number(d.utilization_pct)
        : null,
    busy: !!d.processes?.some((p) => p.process !== "kwin_wayland"),
  }));
}
export type RenderRemoteStatus = {
  readonly id: string;
  readonly holder: PublicJob | null;
  readonly waiting: PublicJob[];
  readonly mode?: "auto" | "manual" | null;
  readonly devices?: readonly string[] | null;
  readonly ownerOnDesktop?: boolean;
};

export function parseRenderReservationStatus(stdout: string): RenderRemoteStatus {
  const [rawHead, rawGuard] = stdout.split(/\nGuard:/);
  const head = rawHead?.trim() ?? "";
  const guardRaw = rawGuard?.trim() ?? "";
  let data: {
    owner?: string;
    task?: string;
    mode?: string;
    source?: string;
    devices?: unknown;
    clears_at_utc?: string | null;
  } | null = null;
  if (head.startsWith("{")) {
    try {
      data = JSON.parse(head);
    } catch {
      data = null;
    }
  }
  let guardData: {
    owner_on_desktop?: boolean;
    owner_gpu_devices?: unknown;
  } | null = null;
  if (guardRaw.startsWith("{")) {
    try {
      guardData = JSON.parse(guardRaw);
    } catch {
      guardData = null;
    }
  }
  const mode =
    data?.mode === "auto" || data?.task?.startsWith("automatic:")
      ? ("auto" as const)
      : data?.owner
        ? ("manual" as const)
        : null;
  const rawDevices = Array.isArray(data?.devices)
    ? data.devices
    : Array.isArray(guardData?.owner_gpu_devices) && guardData.owner_gpu_devices.length > 0
      ? guardData.owner_gpu_devices
      : null;
  const devices = rawDevices
    ? rawDevices.filter((id): id is string => id === "3080" || id === "7600")
    : null;
  const clearsAtMs =
    typeof data?.clears_at_utc === "string" && Number.isFinite(Date.parse(data.clears_at_utc))
      ? Date.parse(data.clears_at_utc)
      : null;
  return {
    id: devices && devices.length === 1 ? devices[0]! : "3080",
    holder: data?.owner
      ? publicJob({
          session: data.owner,
          label: data.task ?? "Render PC",
          auto_hold: mode === "auto",
          hold_source:
            typeof data.source === "string"
              ? data.source
              : mode === "auto" && guardData?.owner_on_desktop
                ? "desktop"
                : null,
          clears_at: clearsAtMs,
        })
      : null,
    waiting: [],
    mode,
    devices: devices && devices.length > 0 ? devices : null,
    ownerOnDesktop: guardData?.owner_on_desktop === true,
  };
}

export function applyRenderRemoteHold(
  devices: LocalDeviceStatus[],
  remote: RenderRemoteStatus | null,
): LocalDeviceStatus[] {
  if (!remote?.holder) return devices;
  const hasRenderLock = devices.some(
    (d) => (d.id === "3080" || d.id === "7600") && (d.holder !== null || d.personal !== null),
  );
  if (hasRenderLock) return devices;

  const isAutoHold = remote.mode === "auto" || remote.holder.autoHold === true;
  const isFriendHold = remote.holder.session !== "" && remote.holder.session !== "mrbullcrap";
  let targetIds: ReadonlySet<string>;
  if (isFriendHold) {
    targetIds = new Set(["3080", "7600"]);
  } else if (remote.devices && remote.devices.length > 0) {
    targetIds = new Set(remote.devices);
  } else if (isAutoHold) {
    if (remote.ownerOnDesktop) {
      targetIds = new Set(["3080", "7600"]);
    } else {
      const busyRenderIds = devices
        .filter((d) => (d.id === "3080" || d.id === "7600") && (d.busy || (d.utilization ?? 0) > 5))
        .map((d) => d.id);
      // Never falsely mark an idle RX 7600 as held during a non-desktop SSH auto-hold cooldown.
      targetIds = new Set(busyRenderIds.length > 0 ? busyRenderIds : ["3080"]);
    }
  } else {
    const task = remote.holder.task.toLowerCase();
    const mentions3080 = /\b3080\b/.test(task);
    const mentions7600 = /\b7600\b/.test(task);
    if (mentions3080 && !mentions7600) targetIds = new Set(["3080"]);
    else if (mentions7600 && !mentions3080) targetIds = new Set(["7600"]);
    else targetIds = new Set(["3080", "7600"]);
  }

  return devices.map((d) => (targetIds.has(d.id) ? { ...d, holder: remote.holder } : d));
}

async function renderDevice(): Promise<RenderRemoteStatus> {
  const { stdout } = await execute(join(homedir(), ".local/bin/gpu-reserve"), ["status"], {
    timeout: 3500,
  });
  return parseRenderReservationStatus(stdout);
}
// Locks read in a moment. GPU usage can take seconds on a busy driver, so it is read apart.
// The scheduler tick keeps both at most a few seconds old.
const locks = liveReading(() => readDevices("--locks"), {
  ttl: 3000,
  maxAge: 30_000,
  now: () => wallTime(),
});
const usage = liveReading(() => readDevices(), {
  ttl: 3000,
  maxAge: 30_000,
  now: () => wallTime(),
});
export function mergeUsage(
  devices: LocalDeviceStatus[],
  readings: readonly LocalDeviceStatus[] = [],
): LocalDeviceStatus[] {
  return devices.map((d) => {
    const reading = readings.find((r) => r.id === d.id);
    return reading
      ? {
          ...reading,
          personal: d.personal,
          given: d.given,
          holder: d.holder,
          waiting: d.waiting,
          ...(d.id === "colab" ? { notebook: d.notebook ?? null } : {}),
        }
      : d;
  });
}
const render = liveReading(renderDevice, { ttl: 30_000, maxAge: 90_000, now: () => wallTime() });
export async function localResourceStatus(): Promise<LocalDeviceStatus[] | null> {
  const readings = usage.peek().value;
  const devices = await locks.current();
  return devices ? mergeUsage(devices, readings) : null;
}
function mergeStatus(devices: LocalDeviceStatus[] | null, remote: RenderRemoteStatus | null) {
  return {
    devices: devices && remote?.holder ? applyRenderRemoteHold(devices, remote) : devices,
    remote,
  };
}
// Job receipts are heavier than live locks. Refresh only for the UI, never during dispatch.
const coverage = liveReading(
  async () => {
    const { stdout } = await execute(join(homedir(), ".local/bin/gpu"), ["usage", "6h", "--json"], {
      timeout: 5000,
    });
    return JSON.parse(stdout) as Record<string, JobCoverage>;
  },
  { ttl: 120_000, maxAge: 300_000, now: () => wallTime() },
);
/** For screens: answers at once with the last reading and refreshes it in the background. */
export async function resourceStatus() {
  const remote = render.peek();
  const readings = usage.peek();
  const devices = await locks.soon(200);
  return {
    coverage: coverage.peek().value ?? null,
    ...mergeStatus(
      devices.value ? mergeUsage(devices.value, readings.value) : null,
      remote.value ?? null,
    ),
    at: devices.at,
    refreshing: devices.refreshing || readings.refreshing || remote.refreshing,
  };
}
export const warmResources = () => void resourceStatus();

// @effect-diagnostics-next-line globalDate:off -- Match the wall clock used by the local lock metadata and SQLite timestamps.
const wallTime = () => Date.now();
function minutes(at: number | null) {
  const left = at === null ? null : Math.round((at - wallTime()) / 60_000);
  return left === null || left < 0 ? "" : `, ${left} min left`;
}
const jobLine = (job: PublicJob) =>
  `${job.session || job.contact || "someone"}${job.task ? ` (${excerpt(job.task, 60)})` : ""}`;
/** One line per device: whose it is, what runs, what waits, and how full it is. */
export function describeDevices(devices: readonly LocalDeviceStatus[]) {
  return devices.map((d) => {
    const state =
      d.personal !== null
        ? "reserved by the owner"
        : d.holder
          ? `${jobLine(d.holder)}${minutes(d.holder.eta)}`
          : d.busy
            ? "no job, but in use outside the queue"
            : d.given
              ? "no job now"
              : "free";
    const first = d.waiting.slice(0, 3).map((job) => job.session || "someone");
    const more = d.waiting.length > 3 ? ` and ${d.waiting.length - 3} more` : "";
    const scope =
      d.id === "colab"
        ? d.notebook
          ? ` (last controller report: ${d.notebook.state}${d.notebook.gpu ? " " + d.notebook.gpu : ""})`
          : " (reservation only, check runtime in Colab)"
        : "";
    return `${d.id}${scope}: ${d.given ? `belongs to ${d.given}; ` : ""}${state}${
      d.waiting.length > 0 ? `; queue: ${first.join(", ")}${more}` : ""
    }${d.total > 0 ? `; ${Math.round(d.used / 1024)}/${Math.round(d.total / 1024)} GB` : ""}`;
  });
}

function describePolicy(value: unknown) {
  const {
    allowed,
    priority = {},
    profile,
  } = (value ?? {}) as {
    allowed?: string[];
    priority?: Record<string, number>;
    profile?: boolean;
  };
  const levels = Object.entries(priority).map(([device, level]) => `${device}=${level}`);
  return `Your pins: ${allowed ? allowed.join(", ") || "no device" : "none, any device nobody has"}${
    levels.length > 0 ? `; priority ${levels.join(", ")}` : ""
  }${profile ? "; profile jobs" : ""}`;
}

/** `planned`: the goal board decides what this session may use, so its pins don't count. */
export async function resourceReport(id: string, planned = false) {
  // OpenCode uses a shared server. Pass the invoking thread explicitly to the host scheduler.
  const [devices, remote, policy] = await Promise.all([
    localResourceStatus(),
    render.current(),
    planned
      ? null
      : execute(join(homedir(), ".local/bin/gpu"), ["policy", "--contact", id], { timeout: 3000 })
          .then(({ stdout }) => JSON.parse(stdout))
          .catch(() => null),
  ]);
  const merged = mergeStatus(devices, remote ?? null).devices;
  return [
    ...(planned
      ? []
      : [
          policy ? describePolicy(policy.policy) : "Your pins could not be read; see `gpu policy`.",
        ]),
    ...(merged ? describeDevices(merged) : ["The queue could not be read; try `gpu status`."]),
  ].join("\n");
}

const gpuBin = join(homedir(), ".local/bin/gpu");
// Each machine has its own reading, so an offline one never delays the others.
const machines = ["main", "render", "worker", "mac", "laptop"].map((host) => ({
  host,
  reading: liveReading(
    async () => {
      const { stdout } = await execute(gpuBin, ["monitor", host], { timeout: 12500 });
      return JSON.parse(stdout) as unknown;
    },
    { ttl: 9000, maxAge: 60_000, now: () => wallTime() },
  ),
}));
/** A machine missing from `metrics` is still being checked. `null` means it could not be reached. */
export function monitorSystems() {
  const readings = machines.map(({ host, reading }) => ({ host, ...reading.peek() }));
  return {
    metrics: Object.fromEntries(
      readings.flatMap(({ host, value }) => (value === undefined ? [] : [[host, value]])),
    ),
    refreshing: readings.some((r) => r.refreshing),
  };
}

type Readable = {
  capacity?: number | null;
  ram?: number | null;
  memory_free?: number | null;
  disk_free?: number | null;
  disk_free_bytes?: number;
  freeBytes?: number;
  freeGiB?: number;
  bavail?: number;
  frsize?: number;
  swap_used_gb?: number | null;
  swap_total_gb?: number | null;
  cards?: Record<string, { utilization?: number | null }>;
};
const share = (percent: number | null | undefined) =>
  typeof percent === "number" && Number.isFinite(percent) ? percent / 100 : null;
const finiteNumber = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
export function parseComputerReading(reading: Readable, at: number) {
  // freeGiB in the returned object is RAM. Keep filesystem space separate.
  const bytes =
    reading.disk_free_bytes ??
    reading.freeBytes ??
    (reading.bavail !== undefined && reading.frsize !== undefined && reading.frsize > 0
      ? reading.bavail * reading.frsize
      : (reading.freeGiB ?? NaN) * 1024 ** 3);
  return {
    at,
    ...(typeof reading.capacity === "number" &&
    typeof reading.ram === "number" &&
    reading.capacity >= reading.ram &&
    reading.ram >= 0
      ? { freeGiB: (reading.capacity - reading.ram) / 1024 }
      : {}),
    memory: share(reading.memory_free),
    disk: share(reading.disk_free),
    ...(Number.isFinite(bytes) && bytes >= 0 ? { diskFreeBytes: bytes } : {}),
    swapUsedGb: finiteNumber(reading.swap_used_gb),
    swapTotalGb: finiteNumber(reading.swap_total_gb),
  };
}
const computers = new Map<
  string,
  HardwareState["computers"] extends ReadonlyMap<string, infer V> ? V : never
>();
/** How busy each card of the render and worker PC was at its latest reading. */
const cardUse = new Map<string, { readonly at: number; readonly percent: number }>();
const RENDER_CARDS = ["3080", "7600"];
const REMOTE_CARDS: Record<string, readonly string[]> = { render: RENDER_CARDS, worker: ["5060"] };
/** Whether a job on the render PC is past its estimate, so its cards are worth a closer look. */
export const renderOverdue = (
  devices: readonly LocalDeviceStatus[] | undefined = locks.peek().value,
  now = wallTime(),
) => !!devices?.some((d) => RENDER_CARDS.includes(d.id) && (d.holder?.eta ?? now) < now);

/** Reads a computer's free memory, swap, disk, and cards for the goal scheduler. */
export async function readComputer(host: string) {
  const reading = (await machines.find((m) => m.host === host)?.reading.current()) as
    | Readable
    | null
    | undefined;
  if (!reading) return;
  const at = wallTime();
  computers.set(host, parseComputerReading(reading, at));
  for (const id of REMOTE_CARDS[host] ?? []) {
    const percent = reading.cards?.[id]?.utilization;
    if (typeof percent === "number") cardUse.set(id, { at, percent });
  }
}

/** A job of the queue as the hang check needs it. */
export function deviceJob(job: PublicJob): DeviceJob | null {
  if (!job.lease) return null;
  const { lease, job: id, duration, task: label } = job;
  return {
    lease,
    id: id ?? null,
    label,
    session: job.session,
    startedAt: Number(lease.split("-").at(-1)) * 1000,
    estimate: duration ? duration * 1000 : null,
    output: () => (id ? lastOutput(id) : null),
  };
}

/** What the goal scheduler plans with. It never waits for a slow driver or an offline computer. */
export async function hardwareState(): Promise<HardwareState> {
  const { devices, remote } = await resourceStatus();
  // The render PC's guard also holds it for a moment after any remote login. Only a person counts.
  const person = remote?.mode === "manual" || remote?.ownerOnDesktop === true;
  const now = wallTime();
  return {
    devices: new Map(
      (devices ?? []).map((d) => [
        d.id,
        {
          job: d.holder && d.holder !== remote?.holder ? deviceJob(d.holder) : null,
          use:
            d.utilization === null
              ? (cardUse.get(d.id) ?? null)
              : { at: now, percent: d.utilization },
          held: d.personal !== null || (person && d.holder !== null && d.holder === remote?.holder),
          // The guard's own automatic hold is nobody's job.
          user: d.holder && d.holder !== remote?.holder ? d.holder.root || d.holder.contact : null,
          queue: d.waiting.map((job) => job.root || job.contact),
          ...(d.id === "colab" ? { notebook: d.notebook?.state ?? null } : {}),
        },
      ]),
    ),
    computers,
  };
}

export async function personalHold(device: string, action: "reserve" | "release") {
  await execute(gpuBin, ["owner", action, device], { timeout: 60000 });
  if (device === "3080" || device === "7600") {
    // The render PC's own guard changed too. Read it again without holding up the button.
    render.drop();
    void render.renew();
  }
  await locks.renew();
}

/** The board's change of hands. `gpu` checks the job, the queue and the task in one locked step. */
export async function lendDevice(task: GoalTask, device: string) {
  const { T3CODE_THREAD_ID: _, ...env } = process.env;
  const { updatedAt, threadId, devices, has, shared } = task;
  const revision = JSON.stringify([updatedAt, threadId, devices, has, shared]);
  try {
    await execute(gpuBin, ["lend", task.id, device, "--revision", revision], {
      ...{ env, timeout: 20_000 },
    });
  } catch (cause) {
    const said = (cause as { stderr?: string }).stderr?.trim();
    throw new Error(said || String(cause), { cause });
  } finally {
    await locks.renew();
  }
}

export async function currentHolder(device: string) {
  const { stdout } = await execute(gpuBin, ["who", device], { timeout: 3000 });
  if (stdout.trim() === "free") return null;
  const job = publicJob(JSON.parse(stdout));
  return job.lease ? job : null;
}
