// @effect-diagnostics-next-line nodeBuiltinImport:off -- Standalone Node reader, also called outside the Effect runtime.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Paths passed directly to node:sqlite and execFile.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { readHardwarePolicy } from "./HardwarePolicy.ts";
import type { T3NodeGraphStore } from "./NodeGraphStore.ts";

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
};
type Device = {
  personal_since?: number;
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
  id: string;
  personal: number | null;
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
  };
}
async function localDevices() {
  const { stdout } = await execute(join(homedir(), ".local/bin/gpu"), ["status", "--json"], {
    timeout: 4000,
  });
  const data = JSON.parse(stdout) as Record<string, Device>;
  return Object.entries(data).map(([id, d]) => ({
    id,
    personal: d.personal_since ? d.personal_since * 1000 : null,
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
async function renderDevice() {
  const { stdout } = await execute(join(homedir(), ".local/bin/gpu-reserve"), ["status"], {
    timeout: 3500,
  });
  const head = stdout.split(/\nGuard:/)[0]?.trim() ?? "";
  const data = head.startsWith("{")
    ? (JSON.parse(head) as { owner?: string; task?: string })
    : null;
  return {
    id: "3080",
    holder: data?.owner
      ? publicJob({ session: data.owner, label: data.task ?? "Render PC" })
      : null,
    waiting: [],
  };
}
function cached<T>(load: () => Promise<T>, ttl: number) {
  let entry: { expires: number; result: Promise<T> } | undefined;
  return (fresh = false) => {
    if (fresh || !entry || wallTime() >= entry.expires)
      entry = { expires: wallTime() + ttl, result: load() };
    return entry.result;
  };
}
const local = cached(localDevices, 4000);
const render = cached(renderDevice, 30000);
export async function localResourceStatus(): Promise<LocalDeviceStatus[] | null> {
  return local().catch(() => null);
}
export async function resourceStatus() {
  const [devices, remote] = await Promise.all([
    local().catch(() => null),
    render().catch(() => null),
  ]);
  if (devices && remote?.holder) {
    const hasRenderLock = devices.some(
      (d) => (d.id === "3080" || d.id === "7600") && (d.holder !== null || d.personal !== null),
    );
    if (!hasRenderLock) {
      return {
        devices: devices.map((d) =>
          d.id === "3080" || d.id === "7600" ? { ...d, holder: remote.holder } : d,
        ),
        remote,
      };
    }
  }
  return { devices, remote };
}

// @effect-diagnostics-next-line globalDate:off -- Match the wall clock used by the local lock metadata and SQLite timestamps.
const wallTime = () => Date.now();
export async function resourceReport(id: string) {
  // OpenCode uses a shared server. Pass the invoking thread explicitly to the host scheduler.
  const [status, policy] = await Promise.all([
    resourceStatus(),
    execute(join(homedir(), ".local/bin/gpu"), ["policy", "--contact", id], { timeout: 3000 })
      .then(({ stdout }) => JSON.parse(stdout))
      .catch(() => null),
  ]);
  return JSON.stringify({
    policy,
    configure: "gpu policy --contact " + quoteResourceArg(id),
    ...status,
  });
}

const gpuBin = join(homedir(), ".local/bin/gpu");
export const monitorSystems = cached(async () => {
  const { stdout } = await execute(gpuBin, ["monitor"], { timeout: 12500 });
  return JSON.parse(stdout) as Record<string, unknown>;
}, 9000);

export async function personalHold(device: string, action: "reserve" | "release") {
  await execute(gpuBin, ["owner", action, device], { timeout: 60000 });
  await Promise.all([
    local(true),
    ...(device === "3080" || device === "7600" ? [render(true).catch(() => null)] : []),
  ]);
}

export async function currentHolder(device: string) {
  const { stdout } = await execute(gpuBin, ["who", device], { timeout: 3000 });
  if (stdout.trim() === "free") return null;
  const job = publicJob(JSON.parse(stdout));
  return job.lease ? job : null;
}
