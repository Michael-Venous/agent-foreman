# Manager development

This is the owner's T3 Code fork. Preserve legacy `agent-foreman` and `foreman` identifiers. See the [README](README.md) for startup, pairing and controls.

## Where to work

- `apps/server` contains the Node server, CLI and MCP gateway. Graph storage, goals, migration, scheduling and routes live under `src/foreman/`. Preserve Freeze checks in `src/mcp/threadAccess.ts`.
- `apps/web` contains the React client. Graph and thread controls live in `src/components/foreman/`.
- `packages/` holds shared contracts, client runtime and provider integrations.

## Verify and deploy

Use the repository's Node and pnpm versions. Run focused tests, for example `pnpm --filter t3 exec vp test run src/foreman/NodeGraphStore.test.ts`. Build bundles with `pnpm build`. A type check of the server takes about 8 GB: run one at a time, because the main PC runs other sessions' jobs too.

Production uses `agent-foreman.service` on loopback port 3006 via Tailscale Serve. Install only with `node scripts/deploy.mjs install`, from a worktree with your work committed. It builds, starts the build on an empty state and leaves it waiting in `~/.local/state/agent-foreman/deploy/`. The next start of the service puts it in, whatever causes it, a reboot included; if it doesn't answer, the old build comes back. The script also restarts the service itself once no session is in a turn or runs a command. It looks for that moment for 72 hours (`--hours`); once only one or two turns are left, the goal board starts nothing for up to 5 minutes. A restart ends everything sessions started from their shells, including `gpu run` jobs; `gpu submit` jobs and separate systemd units survive. Collect changes into one update a day: a second one needs `--again "why"`. `deploy.mjs status` shows what is in the way.

Client-only changes need no restart when the server bundle is unchanged: `node scripts/deploy.mjs install --client`.

- Keep runtime state in `~/.local/state/agent-foreman/`. Keep databases, logs, credentials and transcripts outside Git. Delete native provider histories only through the reviewed cleanup in `src/foreman/SessionCleanup.ts` and `SessionPruneService.ts`.
- Commit and push finished changes to `main` without attribution trailers. Preserve the gitleaks hook and [upstream MIT attribution](THIRD_PARTY_MIT_T3CODE.txt).

Use plain `node scripts/deploy.mjs install` first. It detects web edits and the stateless rules in `apps/server/src/foreman/GoalRuleSet.ts`. Web edits take effect on reload. Compatible rules run focused tests, swap between board ticks and require acknowledgement from the same server process. The daily limit applies to full server installs. `--full` stages even live-compatible edits for the next quiet start. Keep state, subscriptions, tool schemas and migrations outside the rules entry.
