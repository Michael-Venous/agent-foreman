#!/usr/bin/env python3
"""Link HAPI chats to the native Claude/Codex conversations they use, and clean up safely.

HAPI deletes every hub record of a chat on delete, and its metadata only holds the
latest native id. This keeps a durable ledger (one JSON line per link) so native
histories stay attributable after resumes, forks, helper agents and HAPI deletion.

Sources: per-process HAPI CLI logs (~/.hapi/logs: the HAPI id from
`--existing-session-id`/"Session created", native ids from `--resume`, Claude
`"session_id"` fields, and Codex `codex resume <thread>`); live hub metadata; and
Codex fork lineage (rollout session_meta parent_thread_id/forked_from_id).

  native_links.py scan                      update the ledger (run by native-links.timer)
  native_links.py show <hapi-id-prefix>     native conversations linked to a chat
  native_links.py purge <hapi-id>... [--apply]
      Clear native history of chats that are already deleted in HAPI. Never touches a
      native conversation linked to any existing HAPI chat, open by a process, or
      written in the last 10 minutes. Moves files to the Trash and exports removed
      Codex database rows next to them. Dry run unless --apply.
  native_links.py orphans [--apply]
      Same safeguards for native conversations linked to no existing HAPI chat
      (helper runs, one-off runs, chats deleted long ago). Claude memory is never touched.
"""
import datetime
import json
import os
import re
import shutil
import sqlite3
import sys
import time
from pathlib import Path

HOME = Path.home()
LEDGER = HOME / '.local/state/agent-foreman/native-links.jsonl'
LOGS = HOME / '.hapi/logs'
HUB_DB = HOME / '.hapi/hapi.db'
CLAUDE = HOME / '.claude/projects'
CODEX = HOME / '.codex'
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
RECENT_S = 600


def load_ledger():
    links = {}
    if LEDGER.exists():
        for line in LEDGER.read_text().splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            links[(e['hapi'], e['flavor'], e['native'])] = e
    return links


LOG_CACHE = LEDGER.with_name('native-links-logcache.json')


def parse_log(log):
    """(hapi, flavor, natives) from one CLI log, streamed line by line."""
    args = hapi = None
    natives = set()
    session_re = re.compile(r'"session_id": ?"(' + UUID + ')"')
    created_re = re.compile(r'Session created: (' + UUID + ')')
    thread_re = re.compile(r'"thread":\{"id":"(' + UUID + ')"')
    first_thread = None
    with open(log, errors='ignore') as fh:
        for i, line in enumerate(fh):
            if args is None:
                m = re.search(r'Starting hapi CLI with args:\s+(\[.*?\])', line)
                if m:
                    try:
                        args = json.loads(m.group(1))
                    except ValueError:
                        return None
                elif i > 50:
                    return None
                continue
            flavor = args[0]
            if hapi is None and '--existing-session-id' not in args:
                c = created_re.search(line)
                if c:
                    hapi = c.group(1)
            if flavor == 'claude':
                natives.update(session_re.findall(line))
            elif first_thread is None:
                t = thread_re.search(line)
                if t:
                    first_thread = t.group(1)
    if not args or args[0] not in ('claude', 'codex'):
        return None
    flavor = args[0]
    if '--existing-session-id' in args:
        hapi = args[args.index('--existing-session-id') + 1]
    if not hapi:
        return None
    if flavor == 'claude':
        if '--resume' in args and re.fullmatch(UUID, args[args.index('--resume') + 1] or ''):
            natives.add(args[args.index('--resume') + 1])
    else:
        # Shared Codex roots also relay other chats' threads; take only this chat's own.
        if len(args) > 2 and args[1] == 'resume' and re.fullmatch(UUID, args[2]):
            natives.add(args[2])
        elif first_thread:
            natives.add(first_thread)
    return hapi, flavor, sorted(natives)


def scan_logs():
    try:
        cache = json.loads(LOG_CACHE.read_text())
    except (OSError, ValueError):
        cache = {}
    found, fresh = [], {}
    for log in sorted(LOGS.glob('*.log')):
        if log.name.endswith('-runner.log'):
            continue
        try:
            st = log.stat()
        except OSError:
            continue
        key = f'{st.st_size}:{int(st.st_mtime)}'
        entry = cache.get(log.name)
        if not entry or entry.get('key') != key:
            entry = {'key': key, 'result': parse_log(log)}
        fresh[log.name] = entry
        if entry['result']:
            hapi, flavor, natives = entry['result']
            found.extend((hapi, flavor, n, f'log:{log.name}') for n in natives)
    LOG_CACHE.parent.mkdir(parents=True, exist_ok=True)
    LOG_CACHE.write_text(json.dumps(fresh))
    return found


def hub_sessions():
    """Existing HAPI chats with their current native ids."""
    db = sqlite3.connect(f'file:{HUB_DB}?mode=ro', uri=True)
    out = {}
    for sid, meta in db.execute('select id, metadata from sessions'):
        try:
            md = json.loads(meta) if isinstance(meta, str) else {}
        except ValueError:
            md = {}
        out[sid] = md or {}
    return out


def codex_lineage():
    """child thread -> parent thread, from rollout session_meta."""
    parents = {}
    for f in (CODEX / 'sessions').rglob('rollout-*.jsonl'):
        try:
            with open(f, errors='ignore') as fh:
                first = json.loads(fh.readline())
        except (OSError, ValueError):
            continue
        p = first.get('payload', {})
        parent = p.get('parent_thread_id') or p.get('forked_from_id')
        if p.get('id') and parent and parent != p.get('id'):
            parents[p['id']] = parent
    return parents


def scan(quiet=False):
    links = load_ledger()
    now = datetime.datetime.now().isoformat(timespec='seconds')
    new = []
    def add(hapi, flavor, native, source):
        key = (hapi, flavor, native)
        if key not in links:
            links[key] = {'hapi': hapi, 'flavor': flavor, 'native': native, 'source': source, 'seen': now}
            new.append(links[key])
    for item in scan_logs():
        add(*item)
    for sid, md in hub_sessions().items():
        if md.get('claudeSessionId'):
            add(sid, 'claude', md['claudeSessionId'], 'hub-metadata')
        if md.get('codexSessionId'):
            add(sid, 'codex', md['codexSessionId'], 'hub-metadata')
    parents = codex_lineage()
    changed = True
    while changed:  # helper agents / forks belong to their parent's chat
        changed = False
        owners = {}
        for (h, f, n) in list(links):
            if f == 'codex':
                owners.setdefault(n, set()).add(h)
        for child, parent in parents.items():
            for h in owners.get(parent, ()):
                if (h, 'codex', child) not in links:
                    add(h, 'codex', child, f'codex-fork-of:{parent}')
                    changed = True
            # A fork can only be opened while its source exists (paginated history
            # lineage), so the source belongs to the fork's chat as well.
            for h in owners.get(child, ()):
                if (h, 'codex', parent) not in links:
                    add(h, 'codex', parent, f'codex-source-of:{child}')
                    changed = True
    if new:
        LEDGER.parent.mkdir(parents=True, exist_ok=True)
        with open(LEDGER, 'a') as fh:
            for e in new:
                fh.write(json.dumps(e) + '\n')
    if not quiet:
        print(f'{len(new)} new links, {len(links)} total ({LEDGER})')
    return links


def native_paths(flavor, native):
    if flavor == 'claude':
        paths = []
        for proj in CLAUDE.iterdir():
            if proj.is_symlink() or not proj.is_dir():
                continue
            for p in (proj / f'{native}.jsonl', proj / native):
                if p.exists():
                    paths.append(p)
        return paths
    return [p for p in (CODEX / 'sessions').rglob(f'rollout-*-{native}.jsonl')] + \
        [p for p in (CODEX / 'archived_sessions').glob(f'rollout-*-{native}.jsonl')]


def open_paths():
    held = set()
    for fd_dir in Path('/proc').glob('[0-9]*/fd'):
        try:
            for fd in fd_dir.iterdir():
                try:
                    held.add(os.readlink(fd).removesuffix(' (deleted)'))
                except OSError:
                    pass
        except OSError:
            pass
    return held


def in_use(path, held):
    files = [path] if path.is_file() else [p for p in path.rglob('*') if p.is_file()]
    return any(str(f) in held or time.time() - f.stat().st_mtime < RECENT_S for f in files)


CODEX_TABLES = {
    'state_5': [('threads', 'id'), ('thread_attachments', 'thread_id'), ('thread_dynamic_tools', 'thread_id'),
                ('thread_read_receipts', 'thread_id'), ('guardian_review_feedback', 'thread_id'),
                ('thread_spawn_edges', 'child_thread_id'), ('thread_spawn_edges', 'parent_thread_id')],
    'thread_history_1': [('thread_items', 'thread_id'), ('thread_realtime_items', 'thread_id'),
                         ('thread_turns', 'thread_id'), ('thread_history_projection_state', 'thread_id')],
    'goals_1': [('thread_goals', 'thread_id'), ('thread_goal_continuation_deferrals', 'thread_id')],
    'queue_1': [('queued_items', 'thread_id'), ('queued_thread_revisions', 'thread_id')],
    'memories_1': [('stage1_outputs', 'thread_id')],
    'logs_2': [('logs', 'thread_id')],
}


def codex_rows(threads, apply, bundle):
    total = 0
    for db_name, tables in CODEX_TABLES.items():
        path = CODEX / f'{db_name}.sqlite'
        if not path.exists():
            continue
        db = sqlite3.connect(str(path), timeout=30)
        db.row_factory = sqlite3.Row
        exported = {}
        for table, col in tables:
            q = f'select * from {table} where {col} in ({",".join("?" * len(threads))})'
            try:
                rows = [dict(r) for r in db.execute(q, threads)]
            except sqlite3.Error:
                continue
            if rows:
                exported[f'{table}.{col}'] = rows
                total += len(rows)
        if apply and exported:
            (bundle / f'codex-{db_name}-rows.json').write_text(json.dumps(exported, default=lambda b: b.hex() if isinstance(b, bytes) else str(b)))
            with db:
                for table, col in tables:
                    try:
                        db.execute(f'delete from {table} where {col} in ({",".join("?" * len(threads))})', threads)
                    except sqlite3.Error:
                        pass
        db.close()
    index = CODEX / 'session_index.jsonl'
    if index.exists():
        lines = index.read_text().splitlines(keepends=True)
        keep = [l for l in lines if not any(t in l for t in threads)]
        total += len(lines) - len(keep)
        if apply and len(keep) != len(lines):
            (bundle / 'codex-session_index-removed.jsonl').write_text(''.join(l for l in lines if l not in keep))
            index.write_text(''.join(keep))
    return total


def purge(targets, apply):
    links = scan(quiet=True)
    existing = set(hub_sessions())
    still = [t for t in targets if any(s.startswith(t) for s in existing)]
    if still:
        sys.exit(f'refusing: still in HAPI: {still} (delete the chat in HAPI first)')
    wanted = {(h, f, n) for (h, f, n) in links if any(h.startswith(t) for t in targets)}
    protected = {(f, n) for (h, f, n) in links if h in existing}
    held = open_paths()
    plan, skipped = [], []
    for h, f, n in sorted(wanted):
        if (f, n) in protected:
            skipped.append((f, n, 'linked to an existing HAPI chat'))
            continue
        paths = native_paths(f, n)
        busy = [p for p in paths if in_use(p, held)]
        if busy:  # keep or move a conversation as a whole
            skipped.append((f, n, f'in use: {busy[0]}'))
        else:
            plan.extend((f, n, p) for p in paths)
    codex_threads = sorted({n for h, f, n in wanted if f == 'codex' and (f, n) not in protected})
    stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    trash = HOME / '.local/share/Trash'
    bundle = trash / 'files' / f'hapi-native-purge-{stamp}'
    for f, n, p in plan:
        print(('move ' if apply else 'would move ') + f'{f} {n}: {p}')
    for f, n, why in skipped:
        print(f'keep {f} {n}: {why}')
    if apply:
        bundle.mkdir(parents=True)
        for f, n, p in plan:
            dest = bundle / f / p.parent.name / p.name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), str(dest))
        (trash / 'info').mkdir(parents=True, exist_ok=True)
        (trash / 'info' / f'{bundle.name}.trashinfo').write_text(
            f'[Trash Info]\nPath={HOME}/{bundle.name}\nDeletionDate={datetime.datetime.now().isoformat(timespec="seconds")}\n')
        (bundle / 'manifest.json').write_text(json.dumps({'targets': targets, 'moved': [(f, n, str(p)) for f, n, p in plan],
                                                          'skipped': skipped, 'codex_threads': codex_threads}, indent=1))
    rows = codex_rows(codex_threads, apply, bundle) if codex_threads else 0
    print(f'{"removed" if apply else "would remove"} {rows} Codex database/index rows for {len(codex_threads)} threads')
    if apply:
        print(f'bundle: {bundle}')


def all_native_ids():
    """Every native conversation on disk: (flavor, id) -> paths."""
    found = {}
    idre = re.compile(r'(' + UUID + r')\.jsonl$')
    for proj in CLAUDE.iterdir():
        if proj.is_symlink() or not proj.is_dir():
            continue
        for f in proj.glob('*.jsonl'):
            n = f.name[:-6]
            if re.fullmatch(UUID, n):
                found.setdefault(('claude', n), []).append(f)
                if (proj / n).is_dir():
                    found[('claude', n)].append(proj / n)
    for f in list((CODEX / 'sessions').rglob('rollout-*.jsonl')) + list((CODEX / 'archived_sessions').glob('rollout-*.jsonl')):
        m = idre.search(f.name)
        if m:
            found.setdefault(('codex', m.group(1)), []).append(f)
    return found


def purge_orphans(apply):
    """Trash native conversations not linked to any chat that still exists in HAPI."""
    links = scan(quiet=True)
    existing = set(hub_sessions())
    protected = {(f, n) for (h, f, n) in links if h in existing}
    held = open_paths()
    plan, skipped = [], []
    for (f, n), paths in sorted(all_native_ids().items()):
        if (f, n) in protected:
            continue
        busy = [p for p in paths if in_use(p, held)]
        if busy:
            skipped.append((f, n, f'in use: {busy[0]}'))
            continue
        plan.extend((f, n, p) for p in paths)
    ids = sorted({n for f, n, p in plan if f == 'codex'})
    stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    trash = HOME / '.local/share/Trash'
    bundle = trash / 'files' / f'hapi-native-orphans-{stamp}'
    convs = {(f, n) for f, n, p in plan}
    print(f'{"moving" if apply else "would move"} {len(convs)} unlinked conversations '
          f'({sum(1 for f, n in convs if f == "claude")} Claude, {len(ids)} Codex), {len(plan)} paths; keeping {len(skipped)} in use')
    for f, n, why in skipped:
        print(f'keep {f} {n}: {why}')
    if not apply:
        return
    bundle.mkdir(parents=True)
    for f, n, p in plan:
        rel = p.relative_to(CLAUDE if f == 'claude' else CODEX)
        dest = bundle / f / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(p), str(dest))
    (trash / 'info').mkdir(parents=True, exist_ok=True)
    (trash / 'info' / f'{bundle.name}.trashinfo').write_text(
        f'[Trash Info]\nPath={HOME}/{bundle.name}\nDeletionDate={datetime.datetime.now().isoformat(timespec="seconds")}\n')
    (bundle / 'manifest.json').write_text(json.dumps({'moved': [(f, n, str(p)) for f, n, p in plan], 'skipped': skipped}, indent=1))
    rows = codex_rows(ids, True, bundle) if ids else 0
    print(f'removed {rows} Codex database/index rows; bundle: {bundle}')


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd = sys.argv[1]
    if cmd == 'scan':
        scan()
    elif cmd == 'show':
        links = scan(quiet=True)
        for (h, f, n), e in sorted(links.items()):
            if h.startswith(sys.argv[2]):
                print(h, f, n, e['source'], 'files:', [str(p) for p in native_paths(f, n)] or 'none')
    elif cmd == 'orphans':
        purge_orphans('--apply' in sys.argv)
    elif cmd == 'purge':
        targets = [a for a in sys.argv[2:] if not a.startswith('--')]
        if not targets:
            sys.exit('purge needs HAPI chat ids')
        purge(targets, '--apply' in sys.argv)
    else:
        sys.exit(__doc__)


if __name__ == '__main__':
    main()
