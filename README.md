# Agent Foreman v2

Self-hosted, web- and mobile-first multi-agent control plane with a first-class interactive **Node Graph** canvas, mid-thread provider switching, real streaming `/btw` side chats, native + portable branching/editing, and direct protocol support for **Antigravity (ACP)**, **Claude Code (Agent SDK)**, **Codex (App Server)**, and **OpenCode (v1/v2)**.

*Unofficial derivative based on the open-source MIT [T3 Code](https://github.com/pingdotgg/t3code) codebase (see `THIRD_PARTY_MIT_T3CODE.txt`). Not affiliated with or endorsed by T3 Tools, Inc.*

## What's Live in Milestone 1
- **Always-visible top `Nodes` button** across chat and workspace views, toggling a zero-teardown full-canvas Node Graph (`/_chat/graph`).
- **Node Graph backend** (`apps/server/src/foreman/NodeGraphStore.ts`, `NodeGraphHttp.ts`) backed by `node:sqlite` WAL with workspaces, DAG ownership edges, frames, text boxes, branch junctions, Freeze state, and automatic read-only import from `~/.hapi/hapi.db`.
- **Streamlined UI**: Git/PR/Issues/Worktree panels tucked out of default view into the Thread Details submenu; Usage, Context, Lineage, Side Chats, and Tasks surfaced cleanly.
- **Native provider parity**: Antigravity ACP (`512k` Gemini 4 / `840k` Claude 5.5 effective compaction ceiling, `full-access` default), Claude Agent SDK, Codex App Server, OpenCode v1/v2, mid-thread provider switching with delta handoffs, real streaming `/btw` side chats, and working fork + edit-from-here checkpoints.

## Build & Run
```bash
pnpm install
pnpm build
cd apps/server && node scripts/cli.ts build
node apps/server/dist/bin.mjs serve --base-dir ~/.local/state/agent-foreman-v2 --host 0.0.0.0 --port 3773 --lan
```
