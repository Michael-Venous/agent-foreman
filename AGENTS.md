# T3 Code owner fork

Preserve legacy agent-foreman and foreman identifiers, Freeze checks in src/mcp/threadAccess.ts, gitleaks and [MIT attribution](THIRD_PARTY_MIT_T3CODE.txt). Push to main without attribution trailers. Keep runtime state under ~/.local/state/agent-foreman/ and out of Git. Delete native histories only through reviewed SessionCleanup and SessionPruneService flows.

See [README](README.md) for startup and pairing. Server logic lives in apps/server/src/foreman, client in apps/web/src/components/foreman, shared contracts and providers in packages. Use repo Node and pnpm. Run focused tests with pnpm --filter t3 exec vp test run src/foreman/NodeGraphStore.test.ts or the relevant suite. Serialize server type checks (~8 GB each).

## Deploy

From a committed worktree use only node scripts/deploy.mjs install. Web changes apply on reload. Compatible stateless GoalRuleSet.ts changes test and swap between ticks with server acknowledgement. Keep state, subscriptions, schemas and migrations out of live rules.

Full installs smoke-test on empty state and stage for next quiet start with rollback. Check node scripts/deploy.mjs status. Bundle daily, use --again "reason" for exceptions. Never force a restart over active jobs. Restart ends shell jobs including gpu run. gpu submit and independent systemd units survive. Production is agent-foreman.service on loopback 3006 via Tailscale Serve.
