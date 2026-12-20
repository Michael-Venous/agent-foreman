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

## Session overview

In Nodes, select **Overview** for all workspaces or tap a card's status for one session. The sidebar menu also offers **Session brief**. Open a brief to mark updates seen on this browser, pin an objective, read recent notes or jump to chat. Resource reservations use the host's `gpu` and `gpu-reserve` commands. Agents can request a scoped lock command with `t3_resources` and save meaningful milestones with `update_brief`. Reading the overview never starts model turns.

Choose context before the first message. **Personal** includes T3 Code tools. **Lean** omits T3 Code tools and retains the provider's own project and user configuration. All agent providers default to Personal unless the user selected Lean. For **Qwen · Bare**, use a new conversation. It sends only text turns to the local router on port 8100, and keeps its conversation files under the T3 Code state directory. To register it on this host, use a local ACP provider with instance ID `qwen-bare`, command `/usr/bin/node` and the absolute path to `scripts/qwen-bare.mjs` as its only argument.

## Hardware reservations

Open **Nodes → Overview → session → Hardware**. Choose **Only** for a pin, exclude individual devices, or rank each device from Shared to P3. Apply changes once. A pin limits that session and its workers. Priority is for ready work, so other sessions can borrow idle devices. The profiling switch limits backlog and requires short ETAs.

The main PC's `gpu` command owns the queue and per-device locks. Manager stores policy in `foreman_meta` keyed by session and provides scoped command prefixes through `t3_resources`. Use `gpu submit` for detached work, `gpu wait ID` for its exit status. See the [owner's hardware guide](/home/mrbcftw/Assistant/GPU.md) for remote commands and queue rules.

Open **Systems** beside Nodes or on the graph toolbar for live host readings and device queues. **Reserve** holds the next slot until **Release**. **Stop** sends a cooperative request to the current job’s session, with a manual recipient picker for unlinked jobs. A request does not terminate a workload. The server checks for a changed holder and deduplicates repeated requests. Control requires environment maintenance and orchestration permissions. Host readings come from `gpu monitor` while the panel is visible.
