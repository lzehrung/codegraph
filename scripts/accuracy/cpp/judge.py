"""Run Clang without consulting the checkout's build scripts or configuration."""
from bisect import bisect_right
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess

ROOT = Path('/work/project')
JUDGE = '/work/judge'
RESOURCE = '-resource-dir=/usr/lib/llvm-19/lib/clang/19'
TU = {'.c', '.cc', '.cpp', '.cxx'}
DECL = {'D', 'B'}
ANCHOR = chr(0)
PRIORITY = ['include', 'macro', 'call', 'constructor', 'member', 'label', 'using',
            'template-parameter', 'local', 'namespace', 'type', 'name']


def child(args, timeout=35):
    return subprocess.run(args, cwd=ROOT, capture_output=True, timeout=timeout, check=False)


def rows(result):
    return [json.loads(line) for line in result.stdout.splitlines()]


def install(files):
    for name, text in files.items():
        file = PurePosixPath(name)
        if file.is_absolute() or '..' in file.parts or name != file.as_posix() or name.startswith('-'):
            raise ValueError(f'Invalid project path: {name}')
        target = ROOT / file
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding='utf-8')


def options(project, file):
    c = Path(file).suffix == '.c' or (Path(file).suffix not in TU and project.get('language') == 'c')
    lang = 'c' if c else 'c++'
    return ['-x', lang, '-std=gnu17' if c else '-std=gnu++20', RESOURCE, '-I.',
            '-ferror-limit=20', '-Wno-everything', *project['flags']]


def inspect(project, file):
    result = child([JUDGE, str(ROOT / file), *options(project, file)])
    events = rows(result)
    errors = [event[1:] for event in events if event[0] == 'E']
    if result.returncode and (result.returncode != 1 or not errors):
        raise RuntimeError(f'Clang indexing failed for {file}: {result.stderr.decode(errors="replace")}')
    return file, events, errors


class Coordinates:
    def __init__(self, texts):
        self.texts = [text.encode() for text in texts]
        self.lines = [[0, *(m.end() for m in re.finditer(b'\n', text))] for text in self.texts]

    def position(self, file, offset):
        line = bisect_right(self.lines[file], offset)
        prefix = self.texts[file][self.lines[file][line - 1]:offset].decode()
        return (file, line, len(prefix.encode('utf-16-le')) // 2 + 1)

    def offset(self, at):
        file, line, col = at
        if not (0 <= file < len(self.lines) and 1 <= line <= len(self.lines[file]) and col > 0):
            raise ValueError(f'Invalid edit position: {at}')
        start = self.lines[file][line - 1]
        end = self.lines[file][line] if line < len(self.lines[file]) else len(self.texts[file])
        prefix = self.texts[file][start:end].decode().encode('utf-16-le')
        cut = (col - 1) * 2
        if cut > len(prefix):
            raise ValueError(f'Edit beyond line: {at}')
        return start + len(prefix[:cut].decode('utf-16-le').encode())


def collect(project, texts, pool):
    files = sorted(texts)
    indices = {file: i for i, file in enumerate(files)}
    coordinates = Coordinates([texts[file] for file in files])
    lexed = child([JUDGE, '--lex', *files])
    lexed.check_returncode()
    raw = {(file, offset): name for _, file, offset, name in rows(lexed)}
    observations, named_sites, overloads = defaultdict(set), defaultdict(set), defaultdict(set)
    unfit = defaultdict(set)
    external_definitions = defaultdict(set)
    relations, written_relations = set(), set()
    skipped, errors, explicit = defaultdict(list), {}, {}
    active, failed = set(), set()
    unit_reads, variants = {}, defaultdict(dict)

    def merge(results):
        for unit, events, faults in results:
            read = {event[1] for event in events if event[0] == 'F'} | {unit}
            unit_reads[unit] = sorted(read & indices.keys())
            active.update(read)
            if faults:
                errors[unit] = [[file, offset, message] for file, offset, message in faults]
                failed.update(read)
            for tag, *event in events:
                if tag == 'S':
                    file, start, end = event
                    skipped[file].append((start, end))
                elif tag == 'I':
                    file, offset, name, target, found = event
                    if file not in indices:
                        continue
                    at = (file, offset)
                    raw[at] = name
                    # An angle header is one token, not several raw identifiers.
                    for i in range(offset + 1, offset + len(name.encode()) + 1):
                        raw.pop((file, i), None)
                    if found:
                        observations[at].add(('I', target, 'include'))
                    else:
                        explicit[at] = 'missing-include'
                elif tag == '?':
                    file, offset, reason = event
                    explicit[(file, offset)] = reason
                elif tag in {'D', 'B', 'U'}:
                    file, offset, symbol, kind = event
                    at = (file, offset)
                    # Clang emits some name references on punctuation or inserted tokens.
                    if at not in raw or (faults and kind != 'macro'):
                        continue
                    occurrence = (tag, symbol, kind)
                    observations[at].add(occurrence)
                    variants[at].setdefault(unit, set()).add(occurrence)
                    if tag in DECL and symbol:
                        named_sites[symbol].add(at)
                        if tag == 'B' and ANCHOR in symbol:
                            external_definitions[symbol.partition(ANCHOR)[0]].add(at)
                elif tag == 'N':
                    file, offset, symbol = event
                    unfit[(file, offset)].add(symbol)
                elif not faults and tag == 'R':
                    relations.add(tuple(event))
                elif not faults and tag == 'A':
                    written_relations.add(tuple(event))
                elif not faults and tag == 'O':
                    symbol, owner, name = event
                    overloads[(owner, name)].add(symbol)

    def parse(units):
        merge(pool.map(lambda file: inspect(project, file), units))

    parse([file for file in files if Path(file).suffix in TU and file not in project['excludeUnits']])
    if project['standaloneHeaders']:
        parse([file for file in files if file not in active and Path(file).suffix not in TU])

    def symbol_key(symbol):
        family, separator, _ = symbol.partition(ANCHOR)
        if separator and len(external_definitions[family]) <= 1:
            return family
        return symbol

    declarations = defaultdict(set)
    for symbol, declared in named_sites.items():
        declarations[symbol_key(symbol)].update(declared)
    sites, records, disagreements = [], [], []
    external_ids = {}
    positions = {at: coordinates.position(indices[at[0]], at[1]) for at in raw}
    def targets(occurrences):
        wanted = set()
        outside = False
        for tag, symbol, _ in occurrences:
            if symbol.startswith('macro:'):
                # Only an expansion declares it here, so no written name is its place.
                continue
            if tag == 'I':
                if symbol in indices:
                    wanted.add((indices[symbol], 1, 1))
                else:
                    outside = True
            elif not symbol or symbol.startswith('outside:'):
                outside = True
            else:
                wanted.update(positions[target] for target in declarations.get(symbol_key(symbol), ()))
        return sorted(wanted), outside

    def written(at, occurrences):
        # Clang reports the constructor of `Row row(1);` at `row`, which is the name of something else.
        others = {kind for tag, _, kind in occurrences if tag in DECL or kind not in ('constructor', 'type')}
        runs = lambda each: each[0] == 'U' and each[2] == 'constructor'
        # `using kit::size;` names what stands elsewhere, and declares nothing that has a list of its own.
        brings = any(tag == 'U' and kind == 'using' for tag, _, kind in occurrences)
        names = lambda each: brings and each[0] in DECL and each[2] == 'using'
        is_left = lambda each: each[0] == 'U' and each[1] in unfit.get(at, ()) and len(occurrences) > 1
        kept = [each for each in occurrences if not (others - {'constructor'} and runs(each) or names(each))]
        fitting = [each for each in kept if not is_left(each)]
        return fitting or kept

    for at, name in sorted(raw.items()):
        pos = positions[at]
        hits = written(at, observations.get(at, ()))
        wanted, outside = targets(hits)
        by_unit = {unit: targets(written(at, each)) for unit, each in variants.get(at, {}).items()}
        if len({(tuple(ts), ext) for ts, ext in by_unit.values()}) > 1:
            disagreements.append([pos, by_unit])
        role = 'decl' if any(tag in DECL for tag, _, _ in hits) else next(
            (kind for kind in PRIORITY if any(hit[2] == kind for hit in hits)), 'name')
        site = {'at': pos, 'name': name, 'role': role, 'targets': wanted, 'alternates': []}
        file, offset = at
        if not wanted and not outside:
            reason = explicit.get(at)
            if reason is None and any(symbol.startswith('macro:') for _, symbol, _ in hits):
                reason = 'declared-by-macro'
            if reason is None:
                if any(lo <= offset <= hi for lo, hi in skipped[file]):
                    reason = 'inactive'
                elif file in failed:
                    reason = 'translation-unit-error'
                elif file not in active:
                    reason = 'unread-file'
                else:
                    reason = 'no-clang-binding'
            site.update(unknown=True, reason=reason)
        if role == 'include':
            site['module'] = True
        if outside:
            site['reason'] = 'outside'
            external_ids[pos] = {symbol for _, symbol, _ in hits if symbol.startswith('outside:')}
        if role == 'decl' and pos in wanted:
            records.append({'at': pos, 'linked': [p for p in wanted if p != pos]})
        sites.append(site)
    linked = []
    for kind, source, target in sorted(relations):
        source, target = symbol_key(source), symbol_key(target)
        if source in declarations:
            linked.append([kind, sorted(positions[p] for p in declarations[source]),
                           sorted(positions[p] for p in declarations.get(target, ()))])
    for kind, file, offset, target in sorted(written_relations):
        if (file, offset) in positions:
            linked.append([kind, [positions[file, offset]],
                           sorted(positions[p] for p in declarations.get(symbol_key(target), ()))])
    for symbols in overloads.values():
        known = {symbol_key(symbol) for symbol in symbols} & declarations.keys()
        if len(known) > 1:
            linked.append(['overload', sorted(sorted(positions[p] for p in declarations[s]) for s in known)])
    return {'files': files, 'sites': sites, 'declarations': records, 'relations': sorted(linked),
            'disagreements': disagreements, 'errors': errors, 'unitReads': unit_reads,
            'externalIds': external_ids}


def run_program(project, sources):
    objects = []
    for file in sorted(sources):
        if Path(file).suffix not in TU:
            continue
        obj = f'/work/generated-{len(objects)}.o'
        result = child(['clang', *options(project, file), '-c', file, '-o', obj])
        if result.returncode:
            return ('compile', result.stderr.decode(errors='replace')[:2000])
        objects.append(obj)
    result = child(['clang++', *objects, '-o', '/work/generated'])
    if result.returncode:
        return ('link', result.stderr.decode(errors='replace')[:2000])
    result = child(['/work/generated'], timeout=3)
    return (result.returncode, result.stdout.decode(errors='replace'), result.stderr.decode(errors='replace'))


def compare(before, after, transform, changed):
    # Compare all known names, not just the edited occurrences. Capturing a
    # previously unrelated reference can compile and have no runtime effect.
    now = {site['at']: site for site in after['sites']}
    unknown = False
    for old in before['sites']:
        at = old['at']
        edits_name = at in changed
        if old.get('unknown'):
            unknown |= edits_name
            continue
        new = now.get(transform(at))
        if new and new.get('unknown'):
            unknown = True
            continue
        if not new or (not edits_name and new['name'] != old['name']):
            return {'verdict': 'falseSafe', 'binding': at, 'why': 'written name disappeared'}
        if {transform(p) for p in old['targets']} != set(new['targets']):
            return {'verdict': 'falseSafe', 'binding': at, 'why': 'target changed'}
        if before['externalIds'].get(at) != after['externalIds'].get(new['at']):
            return {'verdict': 'falseSafe', 'binding': at, 'why': 'outside target changed'}
    new_views = dict((at, variants) for at, variants in after['disagreements'])
    for at, units in before['disagreements']:
        new = new_views.get(transform(at), {})
        for unit, (targets, outside) in units.items():
            new_targets, new_outside = new.get(unit, ((), False))
            if {transform(p) for p in targets} != set(new_targets) or outside != new_outside:
                return {'verdict': 'falseSafe', 'binding': at, 'why': 'translation unit target changed'}
    return {'verdict': 'unknown', 'why': 'a binding is unknown'} if unknown else {'verdict': 'equivalent'}


def renames(project, project_texts, before, pool):
    files = before['files']
    coords = Coordinates([project_texts[file] for file in files])
    program = run_program(project, project_texts) if project['run'] else None
    if program is not None and program[0] != 0:
        raise RuntimeError(f'Generated program failed before rename: {program}')

    def check(group):
        changes, touched = defaultdict(list), set()
        for request in group:
            for edit in request['edits']:
                start, end = tuple(edit['start']), tuple(edit['end'])
                a, b = coords.offset(start), coords.offset(end)
                if start[0] != end[0] or start[1] != end[1] or coords.texts[start[0]][a:b].decode() != edit['before']:
                    return {'verdict': 'falseSafe', 'why': 'edit does not name written text'}
                if '\n' in edit['after']:
                    return {'verdict': 'falseSafe', 'why': 'edit inserts a new line'}
                changes[start[0]].append((a, b, edit['after'].encode(), start, end))
                touched.add(start)
        if not touched:
            return {'verdict': 'falseSafe', 'why': 'no edits'}
        modified = project_texts.copy()
        offsets = {}
        for i, edits in changes.items():
            edits.sort()
            data = coords.texts[i]
            spans, shift = [], 0
            for a, b, text, start, end in edits:
                if spans and a < spans[-1][0]:
                    return {'verdict': 'falseSafe', 'why': 'overlapping edits'}
                shift += len(text) - (b - a)
                spans.append((b, shift))
            for a, b, text, _, _ in reversed(edits):
                data = data[:a] + text + data[b:]
            modified[files[i]] = data.decode()
            offsets[i] = ([b for b, _ in spans], [0, *[shift for _, shift in spans]])
        new_coords = Coordinates([modified[file] for file in files])

        def transform(at):
            i = at[0]
            if i not in offsets:
                return at
            offset = coords.offset(at)
            ends, shifts = offsets[i]
            return new_coords.position(i, offset + shifts[bisect_right(ends, offset)])

        install({files[i]: modified[files[i]] for i in changes})
        try:
            after = collect(project, modified, pool)
            new_errors = set(after['errors']) - set(before['errors'])
            if new_errors:
                errors = [{'file': file, 'message': after['errors'][file][0][2]} for file in sorted(new_errors)]
                return {'verdict': 'falseSafe', 'errors': errors[:8], 'why': 'compile error'}
            if program is not None and run_program(project, modified) != program:
                return {'verdict': 'falseSafe', 'why': 'generated program changed'}
            resulting_names = {site['at']: site['name'] for site in after['sites']}
            if any(resulting_names.get(transform(tuple(item['at']))) != item['next'] for item in group):
                return {'verdict': 'falseSafe', 'why': 'requested declaration did not acquire its new spelling'}
            verdict = compare(before, after, transform, touched)
            if verdict['verdict'] == 'equivalent' and before['errors']:
                return {'verdict': 'unknown', 'why': 'default build has compiler errors'}
            return verdict
        finally:
            install({files[i]: project_texts[files[i]] for i in changes})

    def isolate(group):
        result = check(group)
        if result['verdict'] == 'equivalent' or len(group) == 1:
            return [result] * len(group)
        half = len(group) // 2
        return isolate(group[:half]) + isolate(group[half:])

    return [isolate(group) for group in project['renames']]


def run(request):
    tools = {'clang': subprocess.check_output(['clang', '--version'], text=True).splitlines()[0]}
    result = []
    with ThreadPoolExecutor(max_workers=min(os.cpu_count() or 1, 4)) as pool:
        for project in request['projects']:
            ROOT.mkdir()
            files = project['files']
            install({**files, **project['support']})
            try:
                data = collect(project, files, pool)
                if request['action'] == 'rename':
                    data = renames(project, files, data, pool)
                elif request['action'] == 'answers':
                    del data['externalIds']
                else:
                    raise ValueError(f"Unknown judge action: {request['action']}")
                result.append(data)
            finally:
                shutil.rmtree(ROOT)
    return {'tools': tools, 'result': result}


with open('request.json', encoding='utf-8') as request_file:
    print(json.dumps(run(json.load(request_file)), ensure_ascii=False, separators=(',', ':')))
