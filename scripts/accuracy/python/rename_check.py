"""Applies renames to copies of a project, one at a time, and says what breaks.

The first line of standard input is the request that collect.py takes, each further line one rename as
{"at", "name", "next", "edits"}. Each answer has a verdict: falseSafe with what is broken, unknown with what nobody can
check, or equivalent. `last` asks for a new process, because mypy keeps memory after each run. No answer depends on the
renames before it. Files are parsed and type-checked. Only the programs of our own small cases also run.
"""

import ast
from collections import Counter, defaultdict
import copy
import json
import os
from pathlib import Path
import re
import subprocess
import symtable
import sys

from mypy.build import build
from mypy.main import process_options

from collect import Families, analyze, module_names, named_strings
from project import MODULE, UNCHECKED, Project
from receivers import checked_tree, flags_for, parse_errors, sources_for, with_roots
from scopes import STRING_GETTERS, Analysis, last_name

SHOWN = 5
MOST_RUNS = 12  # The CPython selection starts at 0.6 GB, and each run of mypy leaves up to 0.09 GB behind.
MEMORY_LIMIT = 3 * 1024**3
FORMATTED = re.compile(r"%\((\w+)\)|\{(\w+)[}!:.\[]")


class TypeCheck:
    """mypy's errors after a change. Its incremental server is faster, but it crashes on untyped code and keeps errors
    of a change that was taken back, so each check is a full run."""

    def __init__(self, texts, modules, paths, roots):
        self.texts, self.paths, self.roots = texts, paths, roots
        self.sources = sources_for(modules, paths)
        self.changed = set()
        self.runs = 0
        self.before = Counter(self.errors({}))

    def write(self, texts):
        """Replaces these files. The files of the last call get their own text back."""
        for file in self.changed | texts.keys():
            Path(self.paths[file]).write_text(texts.get(file, self.texts[file]), encoding="utf-8", newline="\n")
        self.changed = set(texts)

    def errors(self, texts):
        self.write(texts)
        self.runs += 1
        _, options = process_options([*flags_for("linux"), "--no-incremental"], require_targets=False)
        return parse_errors(build(self.sources, with_roots(options, self.roots)).errors, self.paths)

    def added(self, texts, name, renamed):
        after = Counter((*error[:3], error[3].replace(renamed, name)) for error in self.errors(texts))
        return sorted((after - self.before).elements())


class Change:
    """The edits of one file."""

    def __init__(self, analysis, edits):
        self.analysis = analysis
        self.spans = defaultdict(list)
        for edit in edits:
            (_, line, start), (_, last, end) = edit["start"], edit["end"]
            start, end = analysis.character(line, start - 1), analysis.character(last, end - 1)
            if line != last or analysis.lines[line - 1][start:end] != edit["before"]:
                raise ValueError("the edit does not match the source")
            self.spans[line].append((start, end, edit["after"]))
        for spans in self.spans.values():
            spans.sort()

    def text(self):
        lines = list(self.analysis.lines)
        for line, spans in self.spans.items():
            for start, end, after in reversed(spans):
                lines[line - 1] = lines[line - 1][:start] + after + lines[line - 1][end:]
        return "\n".join(lines)

    def moved(self, line, column):
        return column + sum(len(after) - end + start for start, end, after in self.spans.get(line, ()) if start < column)

    def moved_bytes(self, line, offset):
        if line not in self.spans:
            return offset
        text = self.analysis.lines[line - 1]
        column = self.moved(line, len(text.encode()[:offset].decode()))
        for start, end, after in reversed(self.spans[line]):
            text = text[:start] + after + text[end:]
        return len(text[:column].encode())


class RenameCheck:
    def __init__(self, request, paths_of):
        self.project, _ = analyze(request)
        self.families = Families(self.project)
        self.program = request.get("program")
        texts = {file: analysis.text for file, analysis in self.project.files.items()}
        modules = module_names(texts, request["roots"], request.get("package"), request.get("aside", []))
        self.types = TypeCheck(texts, modules, paths_of(texts, modules), request["roots"])
        self.files = sorted(self.project.files)
        self.spelled = defaultdict(set)
        self.private = defaultdict(set)  # `_C__x`, which only the private name `__x` of a class C can mean
        self.formatted = defaultdict(list)
        for file, analysis in self.project.files.items():
            for site in analysis.sites:
                self.spelled[site.text].add((file, site.index))
                owner = re.match(r"_+(\w*?[^_])__\w*[^_]$", site.text)
                if owner:
                    self.private[owner[1]].add((file, site.index))
            for node in analysis.strings:
                for match in FORMATTED.finditer(node.value):
                    self.formatted[match[1] or match[2]].append(f"{file}:{node.lineno}")
        self.strings = defaultdict(list)
        for file, node, named in named_strings(self.project):
            self.strings[node.value].append((file, node, set(named)))
        self.relations = defaultdict(list)
        for info in self.project.evidence.classes.values():
            declared = defaultdict(list)
            for owner in info.mro:
                for name, places in self.families.declared(owner).items():
                    declared[name].append((owner, set(places)))
            for name, owners in declared.items():
                relation = info, owners, any(name in owner.names for owner in info.mro)
                for place in {place for _, places in owners for place in places}:
                    self.relations[place].append(relation)
        self.expected = self.run() if self.program else None

    def run(self):
        """Runs the program of one of our own cases, which has no input and writes only its result."""
        command = [sys.executable, "-E", "-s", "-B", self.program]
        result = subprocess.run(command, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        return result.returncode, result.stdout, result.stderr.strip().rpartition("\n")[2]

    def where(self, place):
        file, index = place
        if index == MODULE:
            return file
        analysis = self.project.files[file]
        line, column = analysis.position(analysis.sites[index])
        return f"{file}:{line}:{column}"

    def check(self, rename):
        name, renamed = rename["name"], rename["next"]
        by_file = defaultdict(list)
        for edit in rename["edits"]:
            if edit["start"][0] < 0:
                return {"verdict": "falseSafe", "broken": [["edit", "edits a file outside the project"]]}
            by_file[self.files[edit["start"][0]]].append(edit)
        try:
            changes = {file: Change(self.project.files[file], edits) for file, edits in by_file.items()}
            texts = {file: change.text() for file, change in changes.items()}
            after = self.renamed_project(changes, texts)
        except (SyntaxError, ValueError) as error:
            return {"verdict": "falseSafe", "broken": [["syntax", str(error)]]}
        edited = {
            (file, site.index)
            for file, change in changes.items()
            for site in self.project.files[file].sites
            if any(start <= site.column < end for start, end, _ in change.spans.get(site.line, ()))
        }
        broken, doubts = self.compare(name, edited, after)
        self.check_family(name, edited, broken, doubts)
        self.check_strings(name, edited, changes, broken, doubts)
        # mypy has seconds of work and nothing to add if something is broken already, or if every name kept its meaning
        # and only one function sees the renamed one: that is the same program.
        if not broken and not self.is_local(edited):
            for file, line, code, message in self.types.added(texts, name, renamed):
                here = [place for place in self.spelled[name] if place[0] == file and self.site(place).line == line]
                if code == "name-defined" and here:
                    continue  # Python's rules have judged that name. mypy misses a global that only a function binds.
                unsure = any(self.project.verdict(*place).unknown for place in here)
                (doubts if unsure else broken).append(["mypy", f"{file}:{line}: {message}"])
        if self.program:
            self.types.write(texts)
            result = self.run()
            if result != self.expected:
                broken.append(["run", f"the program ends with: {result[2] or 'another result'}"])
        verdict = "falseSafe" if broken else "unknown" if doubts else "equivalent"
        return {"verdict": verdict, "broken": broken[:SHOWN], "count": len(broken), "doubts": doubts[:SHOWN]}

    def renamed_project(self, changes, texts):
        """The project with the edits, which keeps the types that mypy found before them, but not its view of names."""
        files, evidence = dict(self.project.files), copy.copy(self.project.evidence)
        evidence.members, evidence.callees, evidence.names = dict(evidence.members), dict(evidence.callees), {}
        self.places = {}
        for file, change in changes.items():
            symtable.symtable(texts[file], file, "exec")  # finds errors that the parser leaves to the compiler
            files[file] = Analysis(file, texts[file])
            for table in (evidence.members, evidence.callees):
                table[file] = {(line, change.moved_bytes(line, end)): known for (line, end), known in table[file].items()}
            index = {(site.line, site.column): site.index for site in files[file].sites}
            moved = {
                site.index: index.get((site.line, change.moved(site.line, site.column)))
                for site in self.project.files[file].sites
            }
            self.places[file] = moved, {new: old for old, new in moved.items()}
        return Project(files, self.project.roots, evidence)

    def compare(self, name, edited, after):
        """Every identifier with the old name, and every edited one, must keep its meaning."""
        broken, doubts = [], []
        member = any(self.is_member(place) for place in edited)
        classes = {site.text for site in map(self.site, edited) if site.binding and site.binding.kind == "class"}
        if name.startswith("__"):
            classes |= {site.scope.klass for site in map(self.site, edited) if site.scope.klass}
        private = {place for title in classes for place in self.private[title.lstrip("_")]}
        for place in sorted(self.spelled[name] | edited | private):
            file, index = place
            before = self.project.verdict(file, index)
            moved, _ = self.places.get(file, (None, None))
            new_index = moved[index] if moved else index
            if new_index is None:
                continue
            now = after.verdict(file, new_index)
            targets = set()
            for target_file, target in now.targets:
                old = self.places[target_file][1].get(target, target) if target_file in self.places else target
                targets.add((target_file, old))
            kind = self.project.files[file].sites[index].kind
            if before.unknown:
                if place in edited or (member and kind in ("attribute", "keyword")):
                    doubts.append(["use", f"{self.where(place)} may or may not use this name: {before.unknown}"])
            elif targets != set(before.targets) or (now.outside or None) != (before.outside or None):
                kept = targets & set(before.targets)
                problem = "unresolved" if not targets and before.targets else "split" if kept else "rebound"
                broken.append([problem, f"{self.where(place)} meant {self.described(before.targets)}, now {self.described(targets)}"])
        return broken, doubts

    def site(self, place):
        return self.project.files[place[0]].sites[place[1]]

    def described(self, places):
        return ", ".join(sorted(map(self.where, places))[:2]) or "nothing"

    def is_local(self, places):
        inner = ("function", "comprehension", "type-parameters")
        return all(site.kind == "name" and site.owner.kind in inner for site in map(self.site, places))

    def is_member(self, place):
        site = self.site(place)
        return site.kind == "attribute" or bool(site.binding and site.binding.scope.kind == "class")

    def check_family(self, name, edited, broken, doubts):
        """Names that Python or another package needs, and members that override each other."""
        special = name.startswith("__") and name.endswith("__")
        seen = set()
        for place in sorted(edited):
            if special and place in self.families.fixed:
                broken.append(["special", f"{self.where(place)}: Python itself uses {name}"])
                return
            for info, owners, foreign in self.relations.get(place, ()):
                changed = [owner for owner, places in owners if places & edited]
                kept = [owner for owner, places in owners if not places & edited]
                if kept and changed:
                    pair = tuple(sorted(f"{owner.key[0]}:{owner.key[1]}" for owner in (changed[0], kept[0])))
                    if pair not in seen:
                        broken.append(["override", f"the classes at {pair[0]} and {pair[1]} no longer share {name}"])
                    seen.add(pair)
                if foreign:
                    broken.append(["override", f"{self.where(place)} overrides a member of another package"])
                    return
                if any(owner.is_open for owner in info.mro):
                    doubts.append(["base", f"{self.where(place)}: a base class cannot be seen"])
                    break

    def check_strings(self, name, edited, changes, broken, doubts):
        for file, node, named in self.strings.get(name, ()):
            text = self.project.files[file].text_of(node)
            spans = changes[file].spans.get(node.lineno, ()) if file in changes else ()
            if named & edited and not (text and any(start == text[1] for start, _, _ in spans)):
                broken.append(["string", f"{file}:{node.lineno} still names {name}"])
        if not any(self.is_member(place) or self.is_global(place) for place in edited):
            return
        classes = {id(info) for place in edited for info, _, _ in self.relations.get(place, ())}
        for file, analysis in self.project.files.items():
            for call in analysis.lookups:
                if last_name(call.func) in STRING_GETTERS:
                    named = {part.value for part in call.args if isinstance(part, ast.Constant)}
                    if any(name in str(value).split(".") for value in named):
                        doubts.append(["string", f"{file}:{call.lineno} looks up {name} on an unknown object"])
                    continue
                receiver, key = call.args[:2]
                constant = isinstance(key, ast.Constant)
                if constant and key.value != name:
                    continue
                where = f"{file}:{receiver.lineno}"
                if constant:
                    types = self.project.evidence.members[file]
                    owners = types.get((call.end_lineno, call.end_col_offset), (UNCHECKED,))
                    found = self.project.member_of(analysis, receiver, name, owners)
                    if set(found.targets) & edited:
                        broken.append(["string", f"{where} looks up {name} by its text"])
                    elif found.unknown:
                        doubts.append(["string", f"{where} looks up {name} on an unknown object"])
                    continue
                info, _ = self.project.own_class(analysis, receiver)
                if info and classes & {id(owner) for owner in info.mro}:
                    doubts.append(["string", f"{where} looks up members by a computed name"])
        if name in self.formatted and any(self.is_member(place) for place in edited):
            doubts.append(["string", f"{self.formatted[name][0]} formats a value of this name"])

    def is_global(self, place):
        binding = self.site(place).binding
        return bool(binding and binding.scope.kind == "module")


def memory():
    """The bytes that this process holds, or held at most."""
    if sys.platform != "win32":
        import resource

        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    from ctypes import Structure, byref, c_size_t, sizeof, windll
    from ctypes.wintypes import DWORD, HANDLE

    class Counters(Structure):
        _fields_ = [("size", DWORD), ("faults", DWORD), ("sizes", c_size_t * 6), ("committed", c_size_t), ("peak", c_size_t)]

    counters = Counters(size=sizeof(Counters))
    windll.kernel32.GetCurrentProcess.restype = HANDLE
    process = HANDLE(windll.kernel32.GetCurrentProcess())
    if not windll.kernel32.K32GetProcessMemoryInfo(process, byref(counters), counters.size):
        raise OSError("Windows does not say how much memory this process holds")
    return counters.committed


def main():
    request = json.loads(sys.stdin.buffer.readline())
    texts = request["files"]
    modules = module_names(texts, request["roots"], request.get("package"), request.get("aside", []))
    with checked_tree(texts, modules) as paths:
        checker = RenameCheck(request, lambda *_: paths)
        for line in sys.stdin.buffer:
            answer = checker.check(json.loads(line))
            if memory() > MEMORY_LIMIT:
                sys.exit(f"The rename check stops: it holds {memory() / 1024**3:.1f} GB after {checker.types.runs} runs of mypy")
            print(json.dumps({**answer, "last": checker.types.runs > MOST_RUNS}), flush=True)


if __name__ == "__main__":
    os.environ.pop("MYPYPATH", None)
    main()
    os._exit(0)  # Python would take seconds to free a gigabyte object by object.
