# T3 Code — Developer & Maintenance Rules

This is the canonical source repository for **T3 Code** (`/home/mrbcftw/Documents/code/agent-foreman`). The owner refers to this custom T3 Code branch as **Manager**; legacy `agent-foreman` paths, the service, state directory, and lowercase `foreman` identifiers keep their historical names.

## Architecture & Layout

- **Monorepo**: `apps/server` (Node 26 + Effect v4 + `node:sqlite` server & CLI, bundles SPA into `apps/server/dist/client` and executable entry `apps/server/dist/bin.mjs`), `apps/web` (React + Vite + Tailwind web/mobile SPA), and `packages/` (shared contracts, client runtime, native provider integrations for Claude Code, Codex, Antigravity, and OpenCode).
- **Manager-specific modules** (legacy `foreman` paths):
  - `apps/server/src/foreman/NodeGraphStore.ts` — SQLite store for Node Graph workspaces, DAG edges, junctions, frames/annotations, Freeze state, per-thread Scratchlist notes, and Scheduled Sends.
  - `apps/server/src/foreman/HapiMigrationService.ts` — idempotent importer for legacy HAPI databases + background Scheduled Send dispatcher (honors Freeze).
  - `apps/server/src/foreman/NodeGraphHttp.ts` — authenticated `/api/foreman/*` HTTP API.
  - `apps/web/src/components/foreman/` — always-visible top `Nodes` button, interactive pan/zoom/marquee/undo/auto-layout Node Graph canvas, and Thread Details Freeze / Scratchlist / Scheduled Sends panel.
  - Native multi-agent coordination runs inside the server's MCP gateway (`t3_thread_list`, `t3_thread_read`, `t3_thread_send`, `t3_thread_wait`, `foreman_node_graph`), enforcing Node Graph Freeze rules directly in `apps/server/src/mcp/threadAccess.ts`.
- **Single Runtime State Directory**: `/home/mrbcftw/.local/state/agent-foreman/` (outside Git — never commit SQLite DBs, credentials, logs, or transcripts).
- **Service & Access**: Managed by `~/.config/systemd/user/agent-foreman.service` listening on `127.0.0.1:3006`, exposed over HTTPS on the Tailnet via `tailscale serve` (`https://main-coolermaster.tail9a0a32.ts.net`).

## Build, Test & Deploy

- Node `v26.14.0` + `pnpm` (`PATH="$HOME/.bun/bin:$PATH"`).
- Run T3 unit tests:
  ```bash
  PATH="$HOME/.bun/bin:$PATH" pnpm --filter t3 exec vp test run src/foreman/NodeGraphStore.test.ts
  ```
- Build web + server bundle (`apps/server/dist/bin.mjs` + `apps/server/dist/client`):
  ```bash
  PATH="$HOME/.bun/bin:$PATH" pnpm build
  ```
- Restart production service after a build:
  ```bash
  systemctl --user restart agent-foreman.service
  ```
- Mint a pairing token (desktop or phone browser):
  ```bash
  /usr/bin/node /home/mrbcftw/Documents/code/agent-foreman/apps/server/dist/bin.mjs auth pairing create --base-dir /home/mrbcftw/.local/state/agent-foreman --ttl 1h
  ```

## Safety & Hygiene Rules

- **Never** delete native provider conversation histories (`~/.claude`, `~/.codex`, `~/.gemini/antigravity-cli`, `~/.local/share/opencode`).
- **Commit and push** finished changes cleanly to `main` with **no attribution trailers** (pre-push hook runs `gitleaks`).
- Keep runtime state strictly inside `/home/mrbcftw/.local/state/agent-foreman/`; remove temporary caches/worktrees when done.
- Preserve MIT license attribution for upstream foundations in `THIRD_PARTY_MIT_T3CODE.txt`.
- Browser work follows global rules (`Chrome Profile 1` via shared `chrome` MCP, fallback isolated agent Firefox).
