"""Writes the answers for one project as JSON.

Reads {"files": {path: text}, "roots": [path], "package": name, "aside": [module]} from standard input. The files are
only parsed and type-checked, never imported or run.
"""

import ast
from collections import defaultdict
import json
import sys

from project import MODULE, Project
from receivers import ASIDE, MYPY, gather
from scopes import Analysis, scope_conflicts

SPECIAL_MODULE_NAMES = {"__all__", "__getattr__", "__dir__", "__path__"}
STRING_LISTS = {"__slots__", "__match_args__"}


def module_names(files, roots, package, aside):
    """The module name of each file for mypy, which knows a file by one name only."""
    names = {}
    for file in files:
        root = next((root for root in sorted(roots, key=len, reverse=True) if file.startswith(f"{root}/")), "")
        parts = file.removeprefix(f"{root}/" if root else "").rpartition(".")[0].split("/")
        if parts[-1] == "__init__":
            parts.pop()
        name = ".".join([package, *parts] if package else parts)
        names[file] = f"{ASIDE}{name}" if name in aside else name or "source"
    return names


def analyze(request):
    analyses, broken = {}, []
    for file, text in sorted(request["files"].items()):
        try:
            analyses[file] = Analysis(file, text)
        except SyntaxError:
            broken.append(file)
            continue
        conflicts = scope_conflicts(analyses[file])
        if conflicts:
            raise ValueError(f"The scopes differ from the Python compiler's: {conflicts[:3]}")
    texts = {file: analysis.text for file, analysis in analyses.items()}
    modules = module_names(texts, request["roots"], request.get("package"), request.get("aside", []))
    stars = {star for analysis in analyses.values() for star in analysis.stars}
    evidence = gather(texts, modules, request["roots"], stars)
    return Project(analyses, request["roots"], evidence), broken


def role_of(site):
    if site.kind == "imported":
        return "import" if site.binding else "import-name"
    if site.kind == "attribute":
        return "member"
    if site.kind != "name":
        return site.kind
    if site.binding:
        if site.binding.kind == "import":
            return "alias"
        return "write" if site.binding.kind in ("write", "note") else "decl"
    return "quoted" if site.quoted else "use"


class Families:
    """The declarations that one rename has to change together."""

    def __init__(self, project):
        self.project = project
        self.leader = {}
        self.fixed = set()  # Python or another package needs the name as it is
        self.doubtful = set()  # a base class that nobody can see may need it
        for file, analysis in project.files.items():
            for site in analysis.sites:
                found = project.verdict(file, site.index)
                same = [place for place in (*found.targets, *found.others, *found.possible) if self.text(place) == site.text]
                self.join(same)
            for binding in [binding for name in SPECIAL_MODULE_NAMES for binding in analysis.module.bindings.get(name, ())]:
                self.fixed.add(binding.place)
        for info in project.evidence.classes.values():
            self.join_class(info)

    def text(self, place):
        file, index = place
        return None if index == MODULE else self.project.files[file].sites[index].text

    def root(self, place):
        while self.leader.get(place, place) != place:
            place = self.leader[place]
        return place

    def join(self, places):
        for place in places[1:]:
            self.leader[self.root(place)] = self.root(places[0])

    def declared(self, info):
        """The names that a class declares, with their places."""
        analysis, facts = self.project.class_facts(info)
        names = defaultdict(list)
        for table in (facts.scope.bindings, facts.writes, facts.shared) if facts else ():
            for name, items in table.items():
                names[name] += [getattr(item, "place", None) or (analysis.file, item.index) for item in items]
        return names

    def join_class(self, info):
        """A class and its bases share their members: one overrides the other, or both set the same attribute."""
        together = defaultdict(list)
        foreign = set()
        for owner in info.mro:
            foreign |= owner.names
            for name, places in self.declared(owner).items():
                together[name] += places
        for name, places in together.items():
            self.join(places)
            if name in foreign or (name.startswith("__") and name.endswith("__")):
                self.fixed.update(places)
            if any(owner.is_open for owner in info.mro):
                self.doubtful.update(places)

    def groups(self):
        members = defaultdict(list)
        for place in self.leader:
            members[self.root(place)].append(place)
        for place in list(members):
            if place not in members[place]:
                members[place].append(place)
        return members


def text_position(analysis, node):
    """Where the text of a plain string starts, if it stands in the source as it is."""
    if node.lineno != node.end_lineno:
        return None
    line, start = analysis.start(node)
    raw = analysis.lines[line - 1][start : analysis.end(node)[1]]
    offset = raw.find(node.value)
    return (line, start + offset) if raw.strip("uUrRbB'\"") == node.value else None


def named_strings(project):
    """Strings that Python resolves to a name: (file, node, places that they name)."""
    for file, analysis in project.files.items():
        for name, node, _ in project.listed(file)[0] or ():
            if node:
                yield file, node, project.member(analysis, file, name, importing=True).targets
        for facts in analysis.classes.values():
            info = project.evidence.classes.get((file, facts.node.lineno))
            for binding in [item for name in STRING_LISTS for item in facts.scope.bindings.get(name, ())]:
                for node in ast.walk(binding.value) if binding.value and info else ():
                    if isinstance(node, ast.Constant) and isinstance(node.value, str):
                        yield file, node, project.instance_member(info, node.value).targets


def collect(request):
    project, broken = analyze(request)
    files = sorted(project.files)
    index = {file: i for i, file in enumerate(files)}

    def position(place):
        file, number = place
        if number == MODULE:
            return [index[file], 1, 1]
        analysis = project.files[file]
        return [index[file], *analysis.position(analysis.sites[number])]

    families = Families(project)
    groups = families.groups()
    places = [(file, site.index) for file in files for site in project.files[file].sites]
    site_of = lambda place: project.files[place[0]].sites[place[1]]
    writes = {
        (file, site.index)
        for file in files
        for facts in project.files[file].classes.values()
        for table in (facts.writes, facts.shared)
        for items in table.values()
        for site in items
    }
    sites, uses, loose, declared = [], defaultdict(list), defaultdict(set), []
    for place in places:
        site, found = site_of(place), project.verdict(*place)
        declares = bool(site.binding) and site.kind != "imported"
        if place in writes and not (found.outside or found.unknown):
            declares = True
        # A directory without `__init__.py` is a package, but no file declares it.
        real = [target for target in found.targets if not target[0].endswith("/")]
        reason = found.unknown or found.outside or (None if real else "namespace-package")
        accepted = [*found.others, *found.path, *found.possible]
        targets = [] if found.unknown and not declares else real
        alternates = [*accepted, *real] if found.unknown and not declares else accepted
        is_module = any(number == MODULE for _, number in real)
        answer = {
            "at": position(place),
            "name": site.text,
            "role": "write" if place in writes and declares else role_of(site),
            "targets": sorted(map(position, targets)),
            "alternates": sorted(map(position, dict.fromkeys(item for item in alternates if item not in targets))),
            "reason": reason,
            "unknown": bool(found.unknown) and not declares,
            "refusalOk": bool(reason) and bool(targets),
            "declares": declares,
            "imported": bool(found.path),
            "module": is_module,
        }
        sites.append(answer)
        if declares:
            declared.append(place)
        if answer["role"] != "decl" and not is_module:
            for target in dict.fromkeys([*targets, *alternates]):
                if target != place:
                    uses[target].append(place)
                    if target in found.possible:
                        loose[target].add(place)

    strings = defaultdict(dict)
    for file, node, named in named_strings(project):
        start = text_position(project.files[file], node)
        for place in named if start else ():
            analysis = project.files[file]
            line, column = start
            at = [index[file], line, len(analysis.lines[line - 1][:column].encode("utf-16-le")) // 2 + 1]
            strings[families.root(place)][tuple(at)] = None

    declarations = []
    for place in declared:
        root = families.root(place)
        family = groups.get(root, [place])
        required = {use for use in uses[place] if use not in loose[place]}
        wider = {item for member in family for item in (member, *uses[member])} - required - {place}
        text = site_of(place).text
        record = {
            "at": position(place),
            "optional": sorted(map(position, wider)),
            "dropped": sorted(map(position, loose[place])),
            "renameAdded": [[list(at), "", ""] for at in sorted(strings.get(root, ()))],
            "renameDropped": sorted(position(item) for item in required | wider if site_of(item).text != text),
        }
        if any(member in families.fixed for member in family):
            record["rename"] = "external"
        elif site_of(place).kind == "module":
            record["rename"] = "refused"
        elif any(member in families.doubtful for member in family):
            record["rename"] = "unknown"
        declarations.append(record)

    codes = defaultdict(int)
    for _, _, code, _ in project.evidence.errors:
        codes[code] += 1
    return {
        "tools": {"python": ".".join(map(str, sys.version_info[:2])), "mypy": MYPY},
        "files": files,
        "sites": sites,
        "declarations": declarations,
        "diagnostics": dict(sorted(codes.items())),
        "broken": broken,
    }


if __name__ == "__main__":
    json.dump(collect(json.load(sys.stdin)), sys.stdout, ensure_ascii=True, separators=(",", ":"))
