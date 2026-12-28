# Scheduled waits and repeated starts

The December 27 cars thread had 34 distinct scheduled starts and 34 distinct run IDs between 17:00 and 22:09 Eastern. A read-only check of projected user-role messages found 33 starts with a different agent-created MCP schedule in the preceding hour and no intervening owner input. That measures history at delivery. It cannot establish how many turns would have been prevented at creation or which had actionable results.

## What changes

- Discovery previously required provider shell support even for submitted jobs. The board handles submitted IDs in orchestration threads. Only providers with native support can mark shell work. Mixed requests validate the native part before saving a board wait. Duplicate registrations retain the stored command and message key. The engine rechecks the exact wait and pause state after the asynchronous session lookup.
- A new enabled one-time schedule back to the calling thread within an hour gets a visible refusal if the active input and a different recent schedule were both agent-created via MCP. The lookup reads at most 16 user-role messages and stops at owner input or one hour. It uses IDs and provenance across provider sessions. Prompt wording, title and request key prefixes play no role.
- This guard applies at creation. Existing timers, updates, keyed replays, other destinations, direct user runs, intervals, webhooks and full-access conditional checks retain their paths. A declared reminder or timed action goes through the same authorization checks. This is a guard against accidental loops. Explicit declarations, long gaps or incomplete history can leave a chain undetected. Two unrelated scheduled starts can also trigger the clarification on a new short timer.
- An opt-in waiting one-off saves its next check on the existing schedule row. Idle checks record the latest reason and delay under Checked without increasing the run count. Backoff uses elapsed time from the initial slot. The first idle check at or after 24 hours gives a single timeout message. A blocked destination or failed limits check cannot start that turn. The deadline depends on scheduler availability. Use read-only checks because a crash before dispatch can repeat the check. The existing accepted command receipt prevents resending an accepted one-off.
- No schema migration. To roll back, pause new retrying timers before reverting the commit. Older code can consume a pending check on its first idle result or discard the optional field on edit. Existing board waits remain readable. No live jobs, schedules or deployment were changed during verification.

## Isolated evidence

Base `509b4a5`. Three initial failures covered missing tool discovery, a stale wait, and renewed delivery keys. Separate red cases covered new-ID chains, idle retries and editing the stored flag. Synthetic Codex, Claude and custom provider fixtures each offered 34 distinct starts with changing prompts and two namespaces. In each, the first short follow-up succeeded and 33 further unconditional creates returned a corrective error. The fixture supplies the later starts independently even after a refusal.

Server tests cover real shell exit codes, status files in temporary directories, SQLite reopen, acknowledgement loss, manual force, owner input, paused and downgraded destinations, a pause during the check, recovery with and without acceptance, and failures after resume. No live provider or device was used.

The separate agent-context snapshot already differed on the base. Measured tool JSON grew from 80,342 to 80,707 bytes against a committed 73,183. Both provider context measurements stayed unchanged. The snapshot threshold was left in place.
