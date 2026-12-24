# T3 Code

Self-hosted web and mobile control center for **Claude Code**, **Codex**, **Antigravity**, and **OpenCode** over Tailscale.

This custom T3 Code branch is referred to by the owner as **Manager**. Legacy `agent-foreman` repository, service, state, and lowercase `foreman` paths keep their historical names.

## Highlights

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

## Goals

**Goals** beside Systems and Nodes opens the board next to the chat. A goal holds a result, its done-when checks, boundaries and the sessions working on it. Drafts do nothing until the owner selects **Start** or tells the manager session to go ahead. The badge counts only what the owner must answer or approve.

`foreman/GoalEngine.ts` runs approved goals every 10 seconds without model turns. It starts a task when the tasks or goals in `after` are done and its session is free, saves notes and clears a session that moves to a new goal, asks a fresh session to check finished work, returns the first failure to the worker, and wakes the manager session for a second failure, a stuck session or a question. Workers use `goal_report`; the manager plans with `goals`. New sessions appear below their parent in Nodes and leave when the goal is approved. Work saved with the `itemId` of an open question answers it, so the session that asked continues by itself when that work is done. Goals live in `foreman-goals.sqlite` in the state directory.

The manager gives each task the `devices` that would do, best first, or none, and marks it `heavy` when it loads the main PC. `foreman/GoalHardware.ts` gives a starting task one device that no other running task has, starts the rest in goal rank order, and shows what a waiting task waits for. It respects session pins and owner reservations. This is a plan: every job still goes through the `gpu` queue. The manager can `hold` and `release` a waiting task, and is woken once when a planned device sits unused, when tasks queue for one device while another would do, or when a computer runs low on memory or disk.

Nodes draws each goal as a dot between its manager and its sessions. Violet moves while work runs, grey waits, amber needs the owner and red is stuck; the line disappears when the goal is done. Select a dot to open its goal. Drag it onto a session to add that session, onto another dot to make that goal wait, or onto empty space to place it. Drag from the manager's port to a session to draft a goal for it. Older hand-drawn wires show as thin lines; there are no new ones.

**Old session cleanup** on the board lists subagents finished for 7 days and Claude or Codex conversations replaced 14 days ago. Nothing is deleted until the owner approves the first list. It then runs daily and skips running, pinned and on-graph sessions.

## Hardware reservations

Open **Session brief → Hardware** from the session's sidebar menu. Choose **Only** for a pin, exclude individual devices, or rank each device from Shared to P3. Apply changes once. A pin limits that session and its workers. Priority is for ready work, so other sessions can borrow idle devices. The profiling switch limits backlog and requires short ETAs.

The main PC's `gpu` command owns the queue and per-device locks. Manager stores policy in `foreman_meta` keyed by session and provides scoped command prefixes through `t3_resources`. Use `gpu submit` for detached work, `gpu wait ID` for its exit status. See the [owner's hardware guide](/home/mrbcftw/Assistant/GPU.md) for remote commands and queue rules.

Open **Systems** beside Nodes or on the graph toolbar for live host readings and device queues. **Reserve** holds the next slot until **Release**. **Stop** sends a cooperative request to the current job’s session, with a manual recipient picker for unlinked jobs. A request does not terminate a workload. The server checks for a changed holder and deduplicates repeated requests. Control requires environment maintenance and orchestration permissions. Host readings come from `gpu monitor` while the panel is visible.
