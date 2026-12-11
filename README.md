# T4

Self-hosted web and mobile control center (formerly Agent Foreman) for **Claude Code**, **Codex**, **Antigravity**, and **OpenCode** over Tailscale.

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

## Attribution

Built on MIT-licensed open-source foundations; see [THIRD_PARTY_MIT_T3CODE.txt](./THIRD_PARTY_MIT_T3CODE.txt) and [LICENSE](./LICENSE).
