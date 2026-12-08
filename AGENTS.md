# Public development checkout

This is the canonical application source repository. Commit code normally here; do not merge private historical repositories. Runtime state, native transcripts, browser profiles, inventories, logs and credentials must remain ignored/outside Git. Local deployment notes, if present, are in ignored state/LOCAL.md. Never copy them into public documentation.

Preserve running controllers, native conversation identities and explicit manual pauses. Observing or deploying a UI must not send worker prompts or resume tasks. Use supported management APIs, not direct database edits. Python validation: python3 -m unittest discover. The ordered HAPI patch stack is built and validated by deploy/build-hapi-web.sh; vendor/ is generated and ignored.

## Browser default

Agent browser work follows the owner's global rule (`~/.claude/CLAUDE.md`): Chrome Profile 1 via the shared `chrome` MCP, fallback the isolated Firefox in FIREFOX.md. Never use the personal profiles, CDP or automation-signal spoofing. Coordinate a busy controller; disconnect after work.

## Maintenance (every session that changes this repo does this before finishing)

Owner standard: `~/Assistant/ORGANIZATION.md`. Specifics here:

- **Commit and push** each finished change (`main`; the pre-push hook scans for private data). No attribution trailers. Never leave tracked edits uncommitted.
- **Patch stack** (`patches/hapi-*.patch`, ordered in `deploy/build-hapi-web.sh`/`build-hapi-cli.sh`): one patch per feature, appended to the PATCHES array, never edited in place once deployed except to fix that same feature. Author on `vendor/hapi-source` with a base ref `refs/<name>-work/base`; make the patch with `git diff` against it (plus diffs for files an earlier patch created); verify with `git apply --reverse --check`. Add new test files to the test lists in the build scripts. Delete the `refs/<name>-work/base` ref once the patch is committed and deployed. Before committing run `deploy/check-patch-stack.sh`: it rebuilds from pristine v0.30.7 and must report the tree equals `vendor/hapi-source`.
- **Deploy order**: `bash deploy/build-hapi-web.sh` (tests, then swaps `dist`), `bash deploy/build-hapi-cli.sh` for CLI changes. Web changes need only a page reload. Hub/runner/supervisor changes need a restart: use `deploy/restart-hub-when-idle.sh`; never restart a busy runner just to load code.
- **Local record**: add a short dated entry to ignored `state/LOCAL.md` for each deployed change (what, why, what is not live yet). When it passes about 40 entries or 40 KB, fold entries older than 30 days into a few lines under "Archive" and drop the detail (it is in git).
- **Docs**: one place per fact. `TOOLS.md` = control API; `manager/*.md` = overseer rules; this file = developer rules. Update the doc in the same commit as the behaviour. Do not add per-change docs.
- **Scratch and rollback copies**: work in `~/.cache/<task>-work/`; delete it when the task ends. Rollback copies under `state/` (DB or binary snapshots, `*-before-*`) are deleted 14 days after the change if nothing regressed. Never put them in the repo.
- **Never** delete native Claude/Codex history except through `native_links.py` (see `state/LOCAL.md`, "Native history links"). Don't edit the supervisor or hub databases directly.
- **Tests**: `python3 -m unittest discover` must pass before commit (about 8 s).
