"""Recheck the exact edits against Python's compiler, the binding model and mypy.

One request per line: a declaration, a group of declarations, or a candidate-name query.
Each starts from the original sources. Only programs in our own cases can run.
"""

import ast
from collections import Counter, defaultdict
import copy
import json
import keyword
import os
from pathlib import Path
import re
import subprocess
import symtable
import sys
from unicodedata import normalize

from mypy.build import build
from mypy.main import process_options

from collect import Families, analyze, module_names, named_strings
from project import MODULE, UNCHECKED, Project
from receivers import checked_tree, flags_for, parse_errors, sources_for, with_roots
from scopes import STRING_GETTERS, Analysis, last_name

SHOWN = 5
MOST_RUNS = 12  # The CPython selection starts at 0.6 GB, and each run of mypy leaves up to 0.09 GB behind.
GIB = 1024**3
FORMATTED = re.compile(r"%\((\w+)\)|\{(\w+)[}!:.\[]")


class TypeCheck:
    """Independent mypy builds. A private per-worker disk cache reuses unchanged modules and typeshed."""

    def __init__(self, texts, modules, paths, roots):
        self.texts, self.paths, self.roots = texts, paths, roots
        self.sources = sources_for(modules, paths)
        self.changed = set()
        self.runs = 0
        self.before = Counter(self.errors({}))

    def write(self, texts):
        """Replaces these files. The files of the last call get their own text back."""
        for file in self.changed | texts.keys():
            path = Path(self.paths[file])
            path.write_text(texts.get(file, self.texts[file]), encoding="utf-8", newline="\n")
            # Mypy checks size and whole-second mtime before hashing a file.
            # Give every write (including restoration) a different timestamp.
            stamp = 1_000_000_000 + self.runs
            os.utime(path, (stamp, stamp))
        self.changed = set(texts)

    def errors(self, texts):
        self.write(texts)
        self.runs += 1
        _, options = process_options([*flags_for("linux"), "--incremental", "--sqlite-cache",
                                      "--cache-dir=.judge-cache"], require_targets=False)
        result = build(self.sources, with_roots(options, self.roots))
        # The build graph contains cycles. Do not leave an open SQLite handle
        # until GC: Windows cannot remove the private tree while it is open.
        result.manager.metastore.db.close()
        return parse_errors(result.errors, self.paths)

    def added(self, texts, group):
        replacements = {item["next"]: item["name"] for item in group}
        remaining = self.before.copy()
        added = []
        for error in self.errors(texts):
            if remaining[error]:
                remaining[error] -= 1
                continue
            message = re.sub(r"\w+", lambda match: replacements.get(match[0], match[0]), error[3])
            known = (*error[:3], message)
            if remaining[known]:
                remaining[known] -= 1
            else:
                added.append(error)
        return added


class Change:
    """The edits of one file."""

    def __init__(self, analysis, edits):
        self.analysis = analysis
        self.spans = defaultdict(list)
        for edit in edits:
            (_, line, start), (_, last, end) = edit["start"], edit["end"]
            if not (1 <= line <= len(analysis.lines) and line == last and 1 <= start < end):
                raise ValueError("invalid edit range")
            start, end = analysis.character(line, start - 1), analysis.character(last, end - 1)
            if line != last or analysis.lines[line - 1][start:end] != edit["before"]:
                raise ValueError("the edit does not match the source")
            self.spans[line].append((start, end, edit["after"]))
        for spans in self.spans.values():
            spans.sort()
            if any(a[1] > b[0] for a, b in zip(spans, spans[1:])):
                raise ValueError("overlapping edits")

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
        self.locations = {}
        self.private = defaultdict(set)  # `_C__x`, which only the private name `__x` of a class C can mean
        self.formatted = defaultdict(list)
        for number, file in enumerate(self.files):
            analysis = self.project.files[file]
            for site in analysis.sites:
                self.spelled[normalize("NFKC", site.text)].add((file, site.index))
                self.locations[number, *analysis.position(site)] = file, site.index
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

    def candidates(self, requests):
        """Use actual scope and star-import bindings, including the reverse capture of a free read."""
        between, captures, stars = {}, {}, defaultdict(set)
        for file, analysis in self.project.files.items():
            for site in analysis.sites:
                if site.kind != "name" or not site.reads:
                    continue
                scope = site.scope
                if scope is not site.owner and site.name not in scope.names:
                    captures.setdefault(scope, site.text)
                while scope and scope is not site.owner:
                    if scope.kind != "class" and scope.names:
                        for target in self.project.verdict(file, site.index).targets:
                            between.setdefault(target, min(scope.names))
                    scope = scope.parent
            imports = []
            for star in sorted(analysis.stars):
                parts = star.lstrip(".")
                module = self.project.find(file, len(star) - len(parts), parts.split(".") if parts else [])
                if isinstance(module, str) and module in self.project.files:
                    imports.append(module)
            used = {site.text for site in analysis.sites if site.kind == "name" and site.reads}
            for module in imports:
                for other in imports:
                    if other != module:
                        exports = self.project.exports(other)[0]
                        stars[module].update((exports & used) or exports)
                if len(imports) == 1:
                    stars[module].update(self.project.exports(module)[0])
        result = {}
        for at in requests:
            place = self.locations.get(tuple(at))
            if not place:
                continue
            file, _ = place
            site = self.site(place)
            scope = site.binding.scope if site.binding else site.scope
            def other(names):
                return next((x for x in sorted(names) if x != site.text and x.isidentifier() and not keyword.iskeyword(x)), None)
            sibling = next((name for home in self.files if home != file
                            if (name := other(self.project.files[home].module.names))), None)
            star = other(stars[file]) if scope.kind == "module" and site.text in self.project.exports(file)[0] else None
            result[":".join(map(str, at))] = {
                "same": other(scope.names), "between": between.get(place), "capture": captures.get(scope),
                "star": star, "sibling": sibling, "builtin": "len", "reserved": "class",
            }
        return result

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

    def check(self, request):
        if "candidates" in request:
            return {"candidates": self.candidates(request["candidates"])}
        group = request.get("group", [request])
        by_file, places = defaultdict(list), []
        try:
            for item in group:
                edited = set()
                if not any(edit["start"] == item["at"] and edit["after"] == item["next"] for edit in item["edits"]):
                    raise ValueError("declaration not renamed")
                for edit in item["edits"]:
                    start = tuple(edit["start"])
                    if not 0 <= start[0] < len(self.files) or start[0] != edit["end"][0]:
                        raise ValueError("edit outside the project")
                    by_file[self.files[start[0]]].append(edit)
                    if start in self.locations:
                        edited.add(self.locations[start])
                places.append(edited)
            changes = {file: Change(self.project.files[file], edits) for file, edits in by_file.items()}
            texts = {file: change.text() for file, change in changes.items()}
            after = self.renamed_project(changes, texts)
        except (SyntaxError, ValueError) as error:
            if "group" in request:
                return {"errors": [{"file": "", "message": str(error)}]}
            return {"verdict": "falseSafe", "broken": [["syntax", str(error)]]}
        results = []
        for item, edited in zip(group, places):
            name = item["name"]
            broken, doubts = self.compare(name, item["next"], edited, after)
            self.check_family(name, edited, broken, doubts)
            self.check_strings(name, edited, changes, broken, doubts)
            results.append((broken, doubts))
        errors = []
        if not all(broken for broken, _ in results):
            for file, line, code, message in self.types.added(texts, group):
                errors.append({"file": file, "message": f"{file}:{line} {code}: {message}"})
        if "group" not in request:
            broken, doubts = results[0]
            broken.extend(["mypy", error["message"]] for error in errors)
            if self.program and not broken:
                self.types.write(texts)
                result = self.run()
                if result != self.expected:
                    broken.append(["run", f"the program ends with: {result[2] or 'another result'}"])
        answers = []
        for broken, doubts in results:
            verdict = "falseSafe" if broken else "unknown" if doubts else "equivalent"
            answers.append({"verdict": verdict, "broken": broken[:SHOWN], "count": len(broken), "doubts": doubts[:SHOWN]})
        return {"errors": errors, "results": answers} if "group" in request else answers[0]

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

    def compare(self, name, renamed, edited, after):
        """Compare both spellings, including untouched files and mangled class names."""
        broken, doubts = [], []
        classes = {site.text for site in map(self.site, edited) if site.binding and site.binding.kind == "class"}
        if name.startswith("__"):
            classes |= {site.scope.klass for site in map(self.site, edited) if site.scope.klass}
        private = {place for title in classes for place in self.private[title.lstrip("_")]}
        previous = self.spelled[normalize("NFKC", name)]
        taken = self.spelled[normalize("NFKC", renamed)]
        for place in sorted(previous | taken | edited | private):
            file, index = place
            before = self.project.verdict(file, index)
            moved, _ = self.places.get(file, (None, None))
            new_index = moved[index] if moved else index
            if new_index is None:
                broken.append(["unresolved", f"{self.where(place)} disappeared"])
                continue
            now = after.verdict(file, new_index)
            targets = set()
            for target_file, target in now.targets:
                old = self.places[target_file][1].get(target, target) if target_file in self.places else target
                targets.add((target_file, old))
            if before.unknown:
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
    large = len(texts) > 20
    memory_limit = 3 * GIB if large else GIB
    run_limit = MOST_RUNS if large else 160
    with checked_tree(texts, modules) as paths:
        checker = RenameCheck(request, lambda *_: paths)
        for line in sys.stdin.buffer:
            answer = checker.check(json.loads(line))
            used = memory()
            if used > memory_limit:
                sys.exit(f"The rename check stops: it holds {used / GIB:.1f} GB after {checker.types.runs} runs of mypy")
            recycle = checker.types.runs > run_limit or used > memory_limit // 2
            print(json.dumps({**answer, "last": recycle}), flush=True)


if __name__ == "__main__":
    os.environ.pop("MYPYPATH", None)
    main()
    os._exit(0)  # Python would take seconds to free a gigabyte object by object.
