# T3 reliability pass, 26 December 2026

## Decisions and field reports

The owner had already approved notification for a hung job when someone else wants its idle device. Keep that behavior. Preserve the current agreement, existing proof, pauses, gates and independent holds. The direction to rework the Terraris preview did not waive the quality target or approve a package change. No production records were edited by hand. No device jobs were launched.

* **#44 and #45**. The first three failures on `b223922` were an unrelated chat clearing checks, a manager unable to retire the old proposal safely, and a missing quote producing a second question. The reproductions use synthetic records for i-21c279f9 and i-532f8afa. To retire an obsolete request, the authorized manager calls `goals` with `action: "withdraw"`, its exact `itemId` and an explanation in `text`. The asking session uses `goal_report` with `state: "withdraw"` and that ID in `about`. Recheck each ID first. This records why it was withdrawn and grants zero exceptions. The old files remain. A previously settled answer cannot be withdrawn. The two live questions were left to their own manager.
* The follow-up replays caught a repeated owner direction that had already been incorporated under a different label, a manager answering an item from another goal, and withdrawal overwriting an owner answer during delivery. Item actions now resolve the target before checking manager authority. The board serializes answers, withdrawals, reports and ticks. The caller must retry failed delivery. A partial branding approval stays scoped to “Made with Terraris”. The package cannot inherit it by sharing the project name. A completion against a stale version cannot resurrect old questions. Existing holds on other parts stay open.
* **#39, #40 and #42**. The baseline already handled label correction, an unambiguous direct response to a sole hold, distinct looks in a batch, dismissal and attachments. Preserve those paths. An unrelated instruction starting with yes no longer suffices. Freeze is checked again at dispatch. Failed delivery leaves feedback open. Unavailable sessions cannot silently discard attachments. Repeated keyboard submission sends one answer and failed submission preserves the draft. The resize handle supports keyboard operation. Two simultaneous refreshes now make one GET, and a late poll cannot restore a card after an answer.
* **#41**. A stuck task cannot acquire a device by editing hardware. Resolve the failure, explicitly redo, then assign hardware. Brief edits remain available. Inactive shares are hidden. Improvement review verified the corresponding queue rule in Assistant `14c50d1`. Existing tests cover owner priority, a bounded share, refusal of another sharer, heavy-task placement, overdue notices and paused work. No change to host policy or the stall threshold.
* **#43**. An explicit continuation following a switch for a named task can lift that task's pause. A model name alone, stale direction, refusal, condition, question or sibling task cannot. Existing sessions keep their actual selection, with guidance to change it in the session. New temporary sessions require provider and model together.
* **Review**. A quoted or negated verdict in the body previously counted. The verdict must be the final line. Review evidence now retains the full single-line finding for both Go and Change. A changed release input invalidates stale review advice. The independent audit (Assistant `85e7e97`) found 9 of 12 historical Go entries truncated. Missing text cannot be recovered. These tests establish routing and record integrity. Overall reviewer accuracy remains unknown. Review prompts, model selection and scoring thresholds are unchanged.

## Measurements

Server code at `9815e62` includes all fixes. The comparison uses the same machine, Node 26.14.0, pnpm 12.26.0, isolated checkouts and two Vitest workers. Other sessions remained active. Wall time includes pnpm startup. RSS is the largest child high-water mark in KiB, measured with Python `resource.getrusage(RUSAGE_CHILDREN)`. It does not sum workers or Chromium processes. Rows with different case counts include added regressions.

| Scope | b223922 | Candidate | Peak child RSS before → after |
| --- | ---: | ---: | ---: |
| Goal tests, three runs | 264 cases, 47.336 / 48.095 / 54.298 s | 284 cases, 23.259 / 20.734 / 19.879 s | 698992 → 573728 (medians) |
| Server, 31 files | 462 in 87.712 s | 482 in 47.165 s | 680200 → 577352 |
| Scheduler, 12 files | 76 in 18.760 s | 76 in 15.759 s | 408304 → 411888 |
| Warm Chromium, 3 files | 11 in 7.062 s | 12 in 6.694 s | 1761540 → 1472988 |

Scheduling used 3584 KiB more peak memory (+0.88%) on the single comparison. There was no scheduler code change. Do not infer sustained speedups from a single sample. A cold browser start took 20.613 s on the baseline and was excluded from the warm pair. An intermediate 279-test candidate at `0542938` ran in 18.086 / 18.452 / 21.474 s, with median peak RSS 559056 KiB.

The server stores now reuse up to 16 read statements. A specific goal loads directly, including older completed goals. Migrations run atomically. A forced failure rolled back the migration. Closed stores leave the cache. Pure tick tests use in-memory SQLite. File migration, queue, restart and proof cases retain isolation and actual storage where needed. Shared test-worker state was rejected as a speed shortcut.

The synthetic board matches observed counts of 25 goals (9 active), 105 tasks, 454 items and 331 proofs. These are storage calls, excluding network, serialization and paint. Median of three runs, 15 warm-ups and 150 samples per operation in each run, in milliseconds.

| Query | p50 before → after | p95 before → after |
| --- | ---: | ---: |
| Full board | 2.001 → 1.388 | 4.458 → 2.040 |
| Active | 0.684 → 0.425 | 1.378 → 0.629 |
| One goal | 2.226 → 0.044 | 6.407 → 0.054 |

Process peak RSS fell from 145952 to 110624 KiB. Fresh database open/close was essentially flat. Paired run medians were 58.823 → 61.073, 56.609 → 58.283 and 64.284 → 55.585 ms. The first two regressed. Each run used ten separate new files.

## Reproduction and rollback

Use a second checkout at `b223922` with dependencies installed. Set `BASE` to its absolute path and `TMPDIR` to your own scratch. Run the following in Bash from the candidate. Run the same comparable suites in the base checkout. The goal suite and warm browser subset overlap the larger suites and must not be counted twice.

```bash
candidate="$PWD"
for run in 1 2 3; do
  (cd "$BASE" && node "$candidate/docs/research/profile-goals.mjs" --legacy)
  node docs/research/profile-goals.mjs
done
node docs/research/replay-goal-upgrade.mjs "$BASE"
pnpm --filter t3 exec vp test run --maxWorkers=2 src/foreman/Goal
pnpm --filter t3 exec vp test run --maxWorkers=2 src/foreman/ src/mcp/threadAccess.test.ts src/orchestration-v2/{RestartContinuation,RestartBackgroundNote,SelectionRestart.integration,ProviderRuntimeRecoveryService,ProjectionRecovery,ContextHandoffService,ContextHandoffBudget,DelegatedChildTerminalRetry,CheckpointRestoreSafety,ProviderTurnStartService.claudeRecovery,UsageLimitRecoveryWorker}.test.ts
pnpm --filter t3 exec vp test run --maxWorkers=2 src/scheduling/ src/scheduledTasks/ src/mcp/OrchestratorMcpService.schedules.test.ts
pnpm --filter t3 exec vp test run --maxWorkers=2 src/mcp/{ToolFailures,McpToolAccess,McpToolAccess.race,OrchestratorMcpService,OrchestratorMcpToolkit.integration,advertisedJsonSchema,resolveAgentTools}.test.ts
pnpm --filter @t3tools/web exec vp test run --maxWorkers=2 src/components/foreman/Goals.browser.test.tsx src/components/foreman/GoalMap.browser.test.tsx src/components/foreman/SchedulesPanel.browser.test.tsx
pnpm --filter @t3tools/web exec vp test run --maxWorkers=2 src/components/foreman/
pnpm exec vp test run scripts/deploy.test.ts --maxWorkers=2
```

The candidate passed 482 server, 76 scheduling, 135 MCP, 64 web and 7 deployment cases (764 total). The last two added server tests cover the scope of the branding approval. The preceding server run was 480 in 44.282 s with 538860 KiB peak RSS. The final run was slower and larger. The tests did not isolate the cause. Warm browser times cover the same three files. The other MCP, scheduler and web results were collected before the last server-only matching fix.

The server and web type checks use `../../node_modules/.bin/effect-tsgo tsrs --noEmit` from each app, one at a time. Existing errors remain. Server diagnostics fell from 385 to 378. Web had 20 on each revision. A multiset comparison ignoring line and column shifts found no new errors. This includes pre-existing Effect diagnostics and web TypeScript failures. Testing covered affected suites and adjacent services. The full monorepo was outside this run. No real provider calls, device workloads, production failure injection or live performance claims.

The upgrade script creates a fresh database with the old store. It opens it with the candidate, retires a proposal, reopens with the old code, then upgrades again and retries. It compares the agreement, files, task gate, proof, other hold and single wake. No schema downgrade is needed. The seven deployment tests exercise the quiet-period guard, rollback and staged client safety. Use `node scripts/deploy.mjs install` in a clean committed worktree for deployment or to replace a waiting build with a known-good revision. Check `node scripts/deploy.mjs status`. Never force a restart during work. On startup health failure the installer restores the previous build. A rollback to the earlier code also restores its unsafe chat-clearing behavior. Avoid relying on automatic chat settlement there. Explicit owner decisions remain the safe path.

## Delivery and owner decision

Build `542a0d4` passed empty-state startup and was staged for quiet activation. The combined post-stage run passed 693 server, scheduling and MCP tests, 64 web tests and 7 deployment tests. The isolated upgrade and rollback replay passed again. No active session was restarted.

On 26 December at 22:57, the owner settled `i-6f8b477b` in agreement version 2 with “Keep agent-foreman commits local, no public push.” The commits remain on local `main`. Commit `e282630` records this decision without changing the staged build.


## Itemized decisions, #46

Two manager answers on 26 December stopped after the first part. The stored decisions matched the supplied sentences exactly. Their remaining parts were checked read-only. No live answers were applied.

* **i-21c279f9**. The instruction to keep the agreed items unchanged includes the score, package, motion previews and small changes to accepted looks. Applying it again after the score is settled covers only the last three. It permits no deviation. The separate branding decision stays separate.
* **i-e46246fe**. The owner approved supplementary Unreal timings for `r-177432` and `r-b23e5b` with both D3D12 crashes recorded as failures. The second ID was lost during word and number matching. The whole ID now names the requirement. Applying the quote after the first ID is settled covers only the second. The saved text retains the crash condition.

Run `pnpm --filter t3 exec vp test run src/foreman/GoalAgreed.test.ts -t '#46'` with the tests from `b8114de`. Eight of ten cases failed on `542a0d4`, including both full and partial replays for each incident. All ten pass with the fix. They check independent outcomes in mixed statements, explicit exclusions, inaccurate IDs, broad trust, unrelated instructions, unverified agent quotes, direct yes and duplicate attempts. All 703 server tests, 7 deployment tests and the SQLite upgrade, rollback and retry rehearsal passed with `542a0d4` as the previous checkout. Both server type checks had 378 existing diagnostics with zero new errors.

After the updated server starts, the manager can recheck each item and submit the original quote against its remaining parts via `goals` with action `answer`. Staging does not replay any answer. To back out the matcher, stage `542a0d4` through the normal installer. Its previous false negatives would return. Neither build requires a schema change.
