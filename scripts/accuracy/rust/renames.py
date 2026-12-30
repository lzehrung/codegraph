"""Apply exact edits, checking Cargo errors and bindings affected by the rename."""
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from pathlib import Path
import json
import re

from bindings import LanguageServer, collect, lex, utf16
from model import put, run


class Coordinates:
    def __init__(self, text):
        self.text = text
        self.lines = text.split('\n')
        self.starts = [0]
        for row in self.lines[:-1]:
            self.starts.append(self.starts[-1] + len(row) + 1)

    def offset(self, line, col):
        if not (1 <= line <= len(self.lines) and col >= 1):
            raise ValueError('edit position outside source')
        text = self.lines[line - 1].encode('utf-16-le')
        if (col - 1) * 2 > len(text):
            raise ValueError('edit column outside source')
        left = text[:(col - 1) * 2].decode('utf-16-le')
        return self.starts[line - 1] + len(left)

    def position(self, offset):
        line = bisect_right(self.starts, offset)
        return line, utf16(self.text[self.starts[line - 1]:offset]) + 1


def apply(project, job, original):
    edits = defaultdict(list)
    for edit in job['edits']:
        file, *first = edit['start']
        last, *last_pos = edit['end']
        if file != last or not 0 <= file < len(original):
            raise ValueError('edit outside source tree')
        start = original[file].offset(*first)
        end = original[file].offset(*last_pos)
        if end < start or original[file].text[start:end] != edit['before']:
            raise ValueError('edit text does not match source')
        edits[file].append((start, end, edit['after']))
    changed, offsets = {}, {}
    for file, spans in edits.items():
        text = original[file].text
        prev, shift, parts, ranges = 0, 0, [], []
        for start, end, replacement in sorted(spans):
            if start < prev or (ranges and start == ranges[-1][0]):
                raise ValueError('overlapping edits')
            parts.extend((text[prev:start], replacement))
            new_start = start + shift
            ranges.append((start, end, new_start, new_start + len(replacement)))
            prev = end
            shift += len(replacement) - (end - start)
        parts.append(text[prev:])
        changed[project.sources[file]] = ''.join(parts)
        offsets[file] = ranges
    return changed, offsets


def move(offset, edits):
    """Map to the relocated name, or to the whole edit for shorthand expansion."""
    shift = 0
    for start, end, new_start, new_end in edits:
        if offset < start:
            break
        if offset < end:
            return new_start, new_end
        shift = new_end - end
    return offset + shift, None


def original_offset(offset, edits):
    shift = 0
    for start, end, new_start, new_end in edits:
        if offset < new_start:
            break
        if offset < new_end:
            return start
        shift = new_end - end
    return offset - shift


def diagnostics(project, coords, moves=None, rename=None):
    if project.compile_reason:
        return None
    args = ['cargo', 'check', '--offline', '--workspace', '--all-targets', '--message-format=json', '-j', '2',
            '--target-dir', str(project.root / 'target')]
    if project.features:
        args.extend(['--features', ','.join(project.features)])
    result = run(args, project.root)
    errors = Counter()
    for row in map(json.loads, result.stdout.splitlines()):
        if row.get('reason') != 'compiler-message' or row['message']['level'] != 'error':
            continue
        message = row['message']
        code = message['code']['code'] if message.get('code') else ''
        written = message['message']
        if rename:
            old, new = rename
            written = re.sub(r'(?<!\w)' + re.escape(new) + r'(?!\w)', lambda _: old, written)
        span = next((span for span in message['spans'] if span['is_primary']), None)
        file, offset = '', -1
        if span:
            # Cargo names files relative to the workspace, rustc byte offsets are UTF-8.
            file = str(Path(span['file_name']))
            if file in project.sources:
                i = project.sources.index(file)
                offset = len(coords[i].text.encode()[:span['byte_start']].decode())
                if moves:
                    offset = original_offset(offset, moves.get(i, ()))
        errors[file, offset, code, written] += 1
    if result.returncode and not errors:
        error = result.stderr.decode().replace(f'{project.root}/', '').strip()
        if not error:
            raise RuntimeError(f'Cargo failed without diagnostics ({result.returncode})')
        if 'could not compile' not in error:
            # Cargo never reached rustc: this is not a clean baseline or a success.
            return None
        raise RuntimeError(error)
    return errors


def mismatch(before, new_sites, identities, lsp, old, new, moves, job):
    new_by_file = {}
    for file, sites in new_sites.items():
        new_by_file[file] = sorted((new[file].offset(*at[1:]), at) for at in sites)

    def after(at):
        file = at[0]
        return new_sites[file].get(at) if file in moves else before.get(at)

    def relocated(at):
        file, *pos = at
        if file not in moves:
            return [at]
        start, end = move(old[file].offset(*pos), moves[file])
        if end is None:
            return [(file, *new[file].position(start))]
        rows = new_by_file[file]
        i = bisect_left(rows, (start, ()))
        out = []
        while i < len(rows) and rows[i][0] < end:
            out.append(rows[i][1])
            i += 1
        return out

    current = {}

    def bound(at):
        info = after(at)
        if not info:
            return set()
        if at not in current:
            current[at] = lsp.definition(at, info)
        return current[at]

    def moved_targets(target):
        file, line, col, module, outside = target
        if file < 0 or module:
            return {target}
        return {(*p, module, outside) for p in relocated((file, line, col))}

    requested = tuple(job['at'])
    anchors = relocated(requested)
    if not any((after(p) or {}).get('name') == job['next'] for p in anchors):
        return ('requested declaration was not renamed', requested)
    for at, expected in identities.items():
        now = set().union(*(bound(p) for p in relocated(at)))
        target_sets = [moved_targets(target) for target in expected]
        allowed = set().union(*target_sets)
        if not now or not all(now & possibilities for possibilities in target_sets) or now - allowed:
            return ('edited program changes a binding', at)
    return None


def replay(project, groups, before, original, errors, lsp):
    results = []
    # The baseline is stable across previews. Resolve each affected position at most once there.
    resolved = {}
    sites = {tuple(site['at']): site for site in before['sites']}
    by_name, by_target, by_file = defaultdict(list), defaultdict(list), defaultdict(list)
    unknown = set()
    for at, site in sites.items():
        if site.get('unknown'):
            unknown.add(site['name'])
            continue
        file, *pos = at
        by_file[file].append((original[file].offset(*pos), at))
        by_name[site['name']].append(at)
        for target in site['targets']:
            by_target[tuple(target)].append(at)
    for rows in by_file.values():
        rows.sort()
    for group in groups:
        checked = []
        for job in group:
            try:
                changed, moves = apply(project, job, original)
            except (ValueError, UnicodeError) as exc:
                checked.append({'verdict': 'falseSafe', 'why': str(exc)})
                continue
            if not moves:
                checked.append({'verdict': 'falseSafe', 'why': 'preview has no source edit'})
                continue
            # The new spelling can capture a previously unrelated use. The old
            # spelling is relevant through edges to the edited declarations, not
            # every identically named local in the workspace.
            affected = set(by_name[job['next']])
            for file, ranges in moves.items():
                rows = by_file[file]
                for start, end, _, _ in ranges:
                    i = bisect_left(rows, (start, ()))
                    while i < len(rows) and rows[i][0] < end:
                        at = rows[i][1]
                        affected.add(at)
                        affected.update(by_target[at])
                        i += 1
            focus = {}
            for at in sorted(affected):
                if at not in resolved:
                    resolved[at] = lsp.definition(at, sites[at])
                if resolved[at]:
                    focus[at] = resolved[at]
            put(project.root, changed)
            try:
                coords = [Coordinates(changed[file]) if file in changed else original[i]
                          for i, file in enumerate(project.sources)]
                new_errors = diagnostics(project, coords, moves, (job['name'], job['next']))
                added = new_errors - errors if errors is not None and new_errors is not None else None
                if added:
                    notes = []
                    for (file, _, code, message), count in sorted(added.items()):
                        notes.extend([{'file': file, 'code': code, 'message': message}] * count)
                    checked.append({'verdict': 'falseSafe', 'why': 'new Cargo errors', 'errors': notes})
                    continue
                after = {}
                capture_files = {at[0] for at in focus if sites[at]['role'] == 'format-capture'}
                for i in sorted(moves):
                    file = project.sources[i]
                    lsp.change(i, changed[file])
                    tokens, docs, strings = lex(project, changed[file])
                    if i in capture_files:
                        tokens.update(lsp.captures(i, changed[file], strings))
                    after[i] = {(i, *p): info for p, info in {**tokens, **docs}.items()}
                change = mismatch(sites, after, focus, lsp, original, coords, moves, job)
                if change:
                    why, at = change
                    checked.append({'verdict': 'falseSafe', 'why': why, 'changedAt': at})
                elif errors is None or new_errors is None:
                    checked.append({'verdict': 'unknown', 'why': project.compile_reason or 'Cargo did not reach rustc'})
                elif job['name'] in unknown or job['next'] in unknown:
                    checked.append({'verdict': 'unknown', 'why': 'same spelling at an undecided source position'})
                else:
                    checked.append({'verdict': 'equivalent'})
            finally:
                put(project.root, {file: project.files[file] for file in changed})
                for i in moves:
                    lsp.change(i, original[i].text)
        results.append(checked)
    return results


def check_renames(project, groups, before=None):
    if before is None:
        before = collect(project)
    elif before['files'] != project.sources:
        raise ValueError('Stored Rust answer files differ from the replay input')
    original = [Coordinates(project.files[file]) for file in project.sources]
    errors = diagnostics(project, original)
    lsp = LanguageServer(project)
    try:
        lsp.initialize()
        return replay(project, groups, before, original, errors, lsp)
    finally:
        lsp.close()


def runtime(project):
    if project.compile_reason or project.missing:
        raise ValueError('Only standalone generated programs may run')
    target = project.root / 'target'
    result = run(['cargo', 'build', '--offline', '--quiet', '--bin', 'probe', '-j', '2',
                  '--target-dir', str(target)], project.root)
    if result.returncode:
        return None
    result = run([str(target / 'debug' / 'probe')], project.root, timeout=5)
    return result.stdout.decode().rstrip('\n') if not result.returncode else None
