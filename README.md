# T3 Code

Self-hosted web and mobile control center for **Claude Code**, **Codex**, **Antigravity**, and **OpenCode** over Tailscale.

This custom T3 Code branch is referred to by the owner as **Manager**. Legacy `agent-foreman` repository, service, state, and lowercase `foreman` paths keep their historical names.

## Highlights

- **Read aloud** — Tap the speaker below a finished reply to play or stop it. Settings → Voice selects the voice. With speech off, a tap uses the local voice once.

- **Always-visible Node Graph (`Nodes`)**: Visual multi-workspace canvas with parent→child oversight edges, junctions, color-coded frames/notes, Freeze toggles, marquee multi-select, undo/redo, and auto-layout.
- **Native Provider Integrations**: Direct Claude Agent SDK, Codex App Server, Antigravity ACP (sharing `~/.gemini/antigravity-cli` history & native keyring auth), and OpenCode support with accurate context windows, live subagent tracking, usage limits, branching/forking, edit-from-here, streaming `/btw` side chats, and mid-thread provider switching.
- **Native Multi-Agent Coordination**: Built-in MCP tools (`t3_thread_list`, `t3_thread_read`, `t3_thread_send`, `t3_thread_wait`, `foreman_node_graph`) with strict Freeze enforcement, `@` thread reference chips, per-thread Scratchlist notes, and Scheduled Sends.
- **Consolidated Single-Service Deployment**: One Node.js server (`agent-foreman.service`) and one state directory (`~/.local/state/agent-foreman/`).

## Quick Start

```bash
pnpm install
pnpm build
node apps/server/dist/bin.mjs serve --base-dir ~/.local/state/agent-foreman --host 127.0.0.1 --port 3006
```

Mint a one-time browser pairing code:

```bash
node apps/server/dist/bin.mjs auth pairing create --base-dir ~/.local/state/agent-foreman --ttl 1h
```

## Temporary work

Set `T3CODE_WORK_ROOT` to an absolute local directory with an existing parent to isolate temporary files by workspace and thread. New supported provider processes, Codex shells and integrated terminals receive `TMPDIR`, `TMP` and `TEMP`. Unset it to use native defaults. This leaves Git worktree management and existing sessions unchanged.

## Attribution

Built on MIT-licensed open-source foundations; see [THIRD_PARTY_MIT_T3CODE.txt](./THIRD_PARTY_MIT_T3CODE.txt) and [LICENSE](./LICENSE).

## Session brief

Right-click or hold a session in the sidebar and select **Session brief** to mark updates seen on this browser, pin an objective, read recent notes or jump to chat. Resource reservations use the host's `gpu` and `gpu-reserve` commands. Agents can request a scoped lock command with `t3_resources` and save meaningful milestones with `update_brief`. Reading a brief never starts model turns.

Choose context before the first message. **Personal** includes T3 Code tools. **Lean** omits T3 Code tools and retains the provider's own project and user configuration. All agent providers default to Personal unless the user selected Lean. For **Qwen · Bare**, use a new conversation. It sends only text turns to the local router on port 8100, and keeps its conversation files under the T3 Code state directory. To register it on this host, use a local ACP provider with instance ID `qwen-bare`, command `/usr/bin/node` and the absolute path to `scripts/qwen-bare.mjs` as its only argument.

## Scheduled tasks that check first

For submitted jobs, call `t3_background_wait` with the job IDs and end the turn. T3 threads with orchestration access can use this even when their provider has no native shell waits. The board wakes the thread when all the jobs end, including failures. Use `waiting=false` to remove IDs.

For other conditions in a full-access project, put `Only when: <read-only command>` on the first line, then the work on subsequent lines. Exit 0 starts a session with the output. Exit 75 means idle and costs no model turn. A broken check starts a turn with the error. **Run now** overrides idle, subject to permissions and pauses.

Use one `{type:"once", runAt, retryIfIdle:true}` schedule to check again after 1, 2, 4, 8 and then 15 minutes while idle. After 24 hours the next idle check reports a timeout without passing the conditional work to the model. The default one-time schedule still consumes its slot on idle. Repeated short self-schedules may need an explicit `followUp` of `reminder` for an owner reminder or `action` for a concrete timed action. Neither grants permission. See [replay and limits](docs/research/2026-12-27-scheduled-waits.md).

## Tasks (Goals & Scheduled tasks)

**Tasks** beside Systems and Nodes opens the unified drawer next to the chat with two tabs: **Goals** (always opened first) and **Scheduled tasks**. The amber badge counts **To check** items on Goals, and a small red dot appears on **Tasks** and **Scheduled tasks** when any enabled scheduled task's last run failed. **+ New** creates a goal on **Goals** or opens `/settings/scheduled-tasks` on **Scheduled tasks**.

**Scheduled tasks vs. Engine safeguards:** The **Scheduled tasks** tab shows user- and manager-managed scheduled tasks (grouped into **Needs attention**, **Repeating**, **One-time**, and collapsible **Paused**) with inline expand, Run now, Edit, and 2-click Delete, plus **Session cleanup** under **Built in**. Skipped `Only when:` start checks are recorded in `goal_meta` (`schedule-checks`) without overwriting the task's last run, so rows can display `"Checked <time> · <note>"`. Automatic engine safeguards (such as the 10-second goal tick, hardware lease watchdogs, low-disk/memory backstops, and hung-job notices) stay invisible in code and are not listed in the Scheduled tasks tab.

A goal holds a result, its done-when checks, boundaries and the sessions working on it. Drafts do nothing until the owner selects **Start** or tells the manager session to go ahead. **To check** leads with the actual outcome, one preview when available and the decision. Labels are **Done**, **Blocked** or **Decide**. Expand **Details** for the full text, open requirements, evidence, comparisons and build. **Use recommendation** sends the displayed choice only after a click. Administrative closeouts use `save_goal` with `handoff: true` before review. The manager gets one request for an outcome when a handoff reaches review or an outcome is missing. Use `outcome` to explain the result and remaining work, then `handoff: false` to show the owner a decision. For an authorized handoff, preserve unresolved work and use `finish`. None of these routing flags approve releases or supersede direct questions.

For release checks that span several platforms, use `save_goal` with `platforms` and optionally `requirements` to select the relevant checks. Each tester names the platform in its evidence. The board shows partial coverage until someone compares the results and reports `platform: "all"` with proof. A later failure reopens the check and keeps the earlier results visible.

`foreman/GoalEngine.ts` runs approved goals every 10 seconds without model turns. It starts a task when the tasks or goals in `after` are done and its session is free, saves notes and clears a session that moves to a new goal, and wakes the manager session for a stuck session or a question. Workers use `goal_report`; the manager plans with `goals`. A new session appears in Nodes in the frame of the session it helps, or of its goal's other sessions, and never moves by itself after that (`foreman/NodePlacement.ts`). A finished check leaves Nodes once its result is used, and the other sessions made for a goal leave when it is closed. A finished goal waits in **To check** for the owner's approval.

When the owner accepts the last work of a goal, or marks the goal done, it is done: nothing more starts, a running check stops, and it leaves the map. Its session is told to do the loose ends that waited for that. One that needs more, such as publishing or spending, goes to the owner as a question, and the manager gets any that no session can take.

**Pause** stops a goal's sessions, and the board then sends them nothing. The owner can chat with them meanwhile. **Resume** sends each one message with its task as it then stands. The manager can let a turn finish first (`letFinish`), and can say what a task's pause waits for (`until`). It is then woken when that is over or is paused itself; the task stays paused until it is resumed.

The owner's newest word counts, whether they say it to a session, to the manager or on the board (`foreman/GoalWords.ts`, `foreman/GoalOwner.ts`). A pause in a session's chat rests only that task, as the button on its card and task does. "Ask me before …" keeps one step back while the rest goes on. A go lifts a pause and an answer closes the question, but spending, publishing and contacting people need a yes that fits them. Words that the manager passes on count as the owner's only if code finds them in a message of theirs. What isn't clear changes nothing: once the owner has been quiet for 10 minutes, the session is asked whether its question was answered.

The independent check is off unless the owner turns it on for a goal. Then a fresh session checks the finished work before the owner sees it, and can send its first confirmed failure early. The first failure goes back to the worker, the second to the manager. A goal that passes closes by itself, unless it has an owner gate, an open question or a publishing step; its loose ends keep it open until the manager gives each a task or a reason to drop it. Tasks in other goals wait for that check.

What the owner agreed stays agreed until they say otherwise (`foreman/GoalAgreed.ts`). The board keeps each version of it: the goal, plans saved with `agreed`, and the owner's decisions word for word. A session that can't make a part as agreed asks with `parts`; that part stops, and only the owner's answer on the board or a message of theirs that code finds in the chat lets it differ. `changed`, `answered` and the manager's edits need such a message too. A goal's agreed plan is compared before costly work and at `done`, which also names the version and every deviation. A deviation that the owner already decided isn't asked again: code must find the card that told them of it and that they accepted, or their words on the board that dropped the part. A swapped scene or story always goes to them. Code can't judge whether a film or story matches: a swap that nobody reports still gets through.

When a new direction retires a proposal, its session can use `goal_report` with `state: "withdraw"` and its question ID in `about`. The manager uses `goals` with `action: "withdraw"` and `itemId`. Explain the replacement in `text`. Each call retires just that proposal, keeps the files and proof, and grants no exception. The current agreement still governs completion. Use `answered` for an actual owner decision and `update_brief` for progress.

A change to a goal or task reaches a session once, 30 seconds after the last save, and only if it was made after the session got its text.

What the board tells a busy session waits in its queue. When the hardware, the brief or the goal changes meanwhile, the board corrects the waiting message instead of adding one; when the task is paused, held, waits for the owner or ends, it takes the message back, and the message at resume says how things stand then (`foreman/GoalQueue.ts`). Only its own messages about that task change, never one from the owner, another session or a job. A message already handed to a running turn can't be taken back.

Work saved with the `itemId` of an open question answers it, so the session that asked continues by itself when that work is done. Goals live in `foreman-goals.sqlite` in the state directory.

A task over an hour also says how it is judged. Its session reports each measured round, and `foreman/GoalRounds.ts` keeps the best.

One independent reviewer, a fresh Opus 5.6 that can read but change nothing, looks at a task that is planned for 2 hours or more, holds a long render or publishes something, before it starts (`foreman/GoalReview.ts`). A task without a time limit is looked at too, because nobody said how long it takes. The review runs while the task still waits for something else. If it isn't back 15 minutes after the task is ready, the task starts anyway; only publishing always waits for a "go" on exactly that build and brief, or for the manager's answer. That answer reaches the session: in its start message, or as a message of its own if it already works. When it can't, the tool says so. The reviewer also looks at work after two rounds without a new best, or at half its working time. "Go" is only logged. "Change" goes to the session that does the work, which answers with a plan. "Ask owner", and everything about publishing, goes to the manager. It never stops, fixes or messages anything itself. Each review adds a line to `~/Assistant/research/reviews/log.csv`.

Finished work that isn't as agreed goes to the manager first, whatever its session calls it: `unmet` for what is missing or failed, `proposed` for what was made another way. The manager sends it back, or puts one plain question to the owner with `answer` and `askOwner`. Only the owner's own words can lift an agreed requirement.

A look can hold what needs the owner's OK on it, such as the long render of that film, until they answer, for 4 hours at most. Nothing else waits: the session goes on with other films in the same task, and `ready` takes a batch whose `about` names one. When only the look is left, the task goes back in line and the session starts its next task. It comes back to the first one after the answer. Open questions, such as a story change, publishing or spending, still stop the session.

A session that waits for submitted jobs gives their IDs to `t3_background_wait`. The board stores that wait, so it carries on after a restart.

Main, Render and Worker warn within 10 GiB of the 200 GiB floor. Clear at 20 GiB of headroom when the percentage backstop has recovered. A warning does not reserve space. Check planned writes under the lock.

The installed board appends change receipts to `~/.cache/gpu-queue-work/board-audit-YYYY-MM-DD.jsonl` (UTC, 14 dates). Order by boot and seq. The v1 device masks use bits 0–7 for 4060, 3090, 3080, 7600, mac, laptop, colab and 5060. An eligible mask of null means the decision was recorded outside selection. A drop records the first board observation of a changed plan, not its exact queue time. Missing sequences or nonzero lost counts mean incomplete evidence. The files are best effort and never drive allocation.

For parallel work in one session, use `save_task` with e.g. `devices: ["mac", "7600", "3080"]` and `maxDevices: 3`. One device is enough to start. Ready tasks get first access before running tasks take spare cards in goal rank order. The primary stays assigned. Extras may move between jobs. A lower cap takes effect as busy extras become idle. Use `t3_resources` for current grants and lock each job separately, including in subagents. `gpu drop 7600` keeps the other held cards and unselected alternatives. Returning the last card ends demand. The default is one. Reset to one before switching to sharing, all-at-once work or repeat batches. Existing device policy and Colab approval still apply.

The manager gives each task the `devices` that would do, best first, or none, and marks it `heavy` when it needs much of its host PC's memory (main, render or worker PC). `foreman/GoalHardware.ts` gives each device to one task until that task finishes, fails, waits for the owner or is paused, and starts the rest in goal rank order. A task with `allDevices` gets all of its devices at once. The `gpu` queue reads this from the board and refuses every other session's jobs. A task blocked on other work lends its devices to that work. The manager can `hold` and `release` a waiting task. Every hold names what ends it in `until`: a task, goal or item, `job:<id>` of a submitted job, or `owner` for their next word on the goal. The manager is woken once when that has happened, when a hold can never end because it waits for its own task, and when an active goal has nothing running and nothing that can start (`foreman/GoalHolds.ts`). The manager can also let a task share a device. A task that is only next in line for one wakes nobody for 4 hours. The manager is woken once when a device has had no job for 30 minutes while a waiting task could use it, or when a computer runs low on memory, under swap pressure, or low on disk. When a job is far past its estimate and its card has stood idle for ten minutes while other work wants that card, its session gets one message (`foreman/HungJobs.ts`). The manager hears of it if that session can't be woken, or hasn't settled it ten minutes later. The job itself is never stopped, and `hung-jobs` in `goal_meta` keeps what came of each case.

The owner's frames in Nodes are the folders for goals, nested as deep as the frames are, in the board and on the graph (`goalFolders.ts`). There is no second structure: rename, nest or move a frame, or move a session, and both change. A goal is in the frame that holds most of its work, finished work included; the first task breaks a tie. A goal whose sessions are in no frame stands on its own.

**Auto-arrange** keeps sessions in their frames, places active projects under the manager, and packs notes and other groups below. Use **Undo** to restore the previous layout. Temporary sessions have the same cards as other sessions. Each minute, Nodes clears completed temporary work after its last report has been idle for a minute. The session stays available for follow-up. Pinned, frozen, reused or connected sessions stay on the map, as do cards needed to keep an open goal in its frame. Each linked card names its goals. Point at a goal or focus its name to trace its wires and highlight its sessions. Select it to see **Tasks by session**, with a link to each session. Point at a group of tasks to highlight just that card.

A folder icon on a frame shows or hides its goals. Its tooltip gives the goal count. A closed folder draws a single line. An open folder branches to its inner frames. Turn on **Grid settings → Show all goal wires** to see every branch. Tasks and Nodes remember their own folder expansion and selection independently. The Tasks drawer and pop-out share a **Folders / Goals / Queue** switch. Goals shows work in progress first, **Next** for queued work and paused goals last. Expand a card for progress and **Notes** for extras and follow-ups. A waiting goal takes the position of its first queued task. Device badges distinguish assignments and shared hardware from requests. Expand a card to see its result and pending decisions. Requirements, boundaries, task lists and other details start closed and open independently of the folders. Queue lists active tasks first, followed by the numbered order from the last scheduling pass. A task waiting for a prerequisite or a busy session has no position yet. Availability can let a later task start on a different device. Expand a row to read its brief, open the session or return to the goal. Violet moves while work runs, grey waits, amber needs the owner and red is stuck; what the owner has to check marks every folder above it. A goal that waits for one in another folder says so in words. Goals leave the map when they are done. Their names sit beside the frame's title without the folder's own name, and are cut short where there is no room; point at one to see all of it. Select a dot to open its goal. Drag it onto a session to add that session, onto another dot to make that goal wait, or onto empty space to place it. Drag from the manager's port to a session to draft a goal for it. Older hand-drawn wires show as thin lines; there are no new ones.

**Session cleanup** (under **Built in** at the bottom of **Scheduled tasks**) reports both the daily off-map session prune and the reviewed cleanup of subagents finished for 7 days and Claude or Codex conversations replaced 14 days ago. Nothing in the reviewed list is deleted until the owner approves the first list; it then runs daily and skips running, pinned and on-graph sessions.

## Hardware reservations

Open **Session brief → Hardware** from the session's sidebar menu. Choose **Only** for one device, or exclude individual devices, up to all of them. Apply changes once. This limits that session and its workers; goal tasks follow the board instead. P1 to P3 order the session's own waiting jobs. The profiling switch limits backlog and requires short ETAs.

The main PC's `gpu` command owns the queue and per-device locks. A device serves one session at a time: its own jobs queue, and any other session is refused at once. Manager stores policy in `foreman_meta` keyed by session and provides scoped command prefixes through `t3_resources`. Use `gpu submit` for detached work, `gpu wait ID` for its exit status. See the [owner's hardware guide](/home/mrbcftw/Assistant/GPU.md) for remote commands and queue rules.

**Memory-sensitive jobs.** Set `minFreeGiB` on a waiting task with one host device. A low, stale or missing reading leaves the slot available. Recheck local RAM, power, and workload guards under the lock.

**Disk space.** `node scripts/disk-room.ts OUTPUT_DIR --plan files.json` says whether a job may write what it has left and still leave 200 GiB free (`foreman/GoalDisk.ts`). The plan lists each file with its finished size, and what is on disk already is subtracted, so check again before each phase instead of reserving a fixed budget. `--remaining BYTES` takes the number directly.

**Blender handoff.** Set `projectCleanup: true` on the production task that delivers a Blender project, including a film or folder. An unmarked final work task that returns a `.blend` in `files` gets the same check. Use `false` for a task that only inspects an existing scene. Production follows the Blender cleanup checklist before `done` and sends a `cleanup` object. Its `removed` field records what was cleared and how much space was saved, `kept` explains what stayed, and `verified` records checks and rebake needs. Zero bytes reclaimed is valid. Keep uncertain inputs and anything needed for review. The server validates the report before advancing and passes it to the read-only reviewer. It never deletes files. A redo requires new evidence.

**Repeat work.** On `save_task`, prepare off-device with `devices: []` and optionally attach `batchGrant`. One request can use several free local hosts in the same task, with one shared window of up to 60 minutes. Each ready task gets first access before spare hosts are distributed in goal order. Requests including Colab keep the single portable route and local fallback. It lasts until the task ends or pauses, or the manager sends `batchGrant: null`; grants saved earlier with an end time keep it. It does not approve new work, purchases, host changes or public actions. Example for already authorized private inputs:

```json
{
  "devices": ["colab", "4060"],
  "minutes": 10,
  "scope": "Matched lighting crops",
  "portable": {
    "runner": "optics.ipynb",
    "inputs": "approved stripped geometry",
    "output": "proof/"
  }
}
```

The worker reports `ready` with the prepared scope in `text`, an integer `minutes` and optional subset of devices. Wait for the normal scheduler grant. Use each assigned lock with a bounded ETA. A local host returns after its last queued job. Use `gpu drop DEVICE` to return an unused one. A fresh request re-enters the queue at normal priority. Unused requests expire. Active jobs are never killed. A Colab controller must check the account, GPU and rate, then confirm no remote job survives before dropping and reporting `unavailable`. Only an approved local route can take over. A new grant is needed to retry Colab after failure. Systems distinguishes controller time, notebook reports and a board grant with no job. Recent coverage comes from `gpu usage 6h --json`.

Use `diagnostic: true` for rejected or incomparable measurements. Changing the measure or direction starts a new series. The manager can restart a series with the judge and `resetScore: true`. Previous evidence remains available. A repeat stall review needs a changed measurement, a different measured build or a new evidence file. Elapsed time or rewritten notes alone cannot trigger it. Deadline alerts remain independent.

**Google Colab** has one exclusive reservation. Add `colab` to a task's eligible devices only when its controller supports a notebook runtime and use of existing compute units is approved. For example, a portable CUDA batch may request `["4060", "colab"]`. The board prefers Colab on a tie, preserving capacity for a task with only one option. Request an L4 first. One controller can run independent jobs together when memory fits and measured throughput improves. Keep profiling isolated. `any` stays local. Systems shows the reservation, while Google controls actual runtime availability and charges. See the [Colab guide](/home/mrbcftw/Assistant/guides/COLAB.md) for acquisition and teardown.

Open **Systems** beside Nodes or on the graph toolbar for live host readings and device queues. **Reserve** holds the next slot until **Release**. **Stop** sends a cooperative request to the current job’s session, with a manual recipient picker for unlinked jobs. A request does not terminate a workload. The server checks for a changed holder and deduplicates repeated requests. Control requires environment maintenance and orchestration permissions. Host readings come from `gpu monitor` while the panel is visible.
