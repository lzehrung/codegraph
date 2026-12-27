"""Joins the files of one project: imports, classes, members and keyword arguments.

Scopes and imports follow Python's own rules. mypy only says whose member an attribute is; where that member is
declared is read from the source again. If mypy cannot say, or disagrees, there is no answer.
"""

import ast
import builtins
import posixpath
import sys
from types import FunctionType

from scopes import FUNCTIONS, PLAIN, UNBOUND, Child, Star, last_name

MODULE_NAMES = {
    "__annotations__",
    "__builtins__",
    "__cached__",
    "__debug__",
    "__dict__",
    "__doc__",
    "__file__",
    "__loader__",
    "__name__",
    "__package__",
    "__path__",
    "__spec__",
}
UNCHECKED = ("unknown", "not-checked")
MODULE = -1  # Stands for a whole file where other places have the index of an identifier.
ACCESSORS = {"setter", "getter", "deleter"}


class Found:
    """What a name can mean. A place is (file, index of the identifier that declares it)."""

    def __init__(self):
        self.targets = {}
        self.others = {}  # further writes of the same variable: accepted, and uses of it
        self.path = {}  # the import bindings on the way
        self.possible = {}  # visible only to code that runs earlier or later than usual: accepted, not required
        self.outside = None  # why there is no declaration in the project
        self.unknown = None  # why nobody can say
        self.unbound = False

    def add(self, other):
        for mine, theirs in (
            (self.targets, other.targets),
            (self.others, other.others),
            (self.path, other.path),
            (self.possible, other.possible),
        ):
            mine.update(theirs)
        self.outside = self.outside or other.outside
        self.unknown = self.unknown or other.unknown
        self.unbound = self.unbound or other.unbound

    @property
    def modules(self):
        """The files that this name stands for, if it is always a module."""
        files = [file for file, index in self.targets if index == MODULE]
        return files if len(files) == len(self.targets) else []


def outside(reason="outside"):
    found = Found()
    found.outside = reason
    return found


def unknown(reason):
    found = Found()
    found.unknown = reason
    return found


class Project:
    def __init__(self, analyses, roots, evidence=None):
        self.files = analyses
        self.roots = roots
        self.evidence = evidence
        self.directories = {posixpath.dirname(file) for file in analyses}
        for directory in list(self.directories):
            while directory:
                directory = posixpath.dirname(directory)
                self.directories.add(directory)
        self.top_names = {part for file in analyses for part in self.plain_path(file).split("/")}
        self.exported = {}
        self.verdicts = {}
        self.busy = set()
        self.conflicting = self.conflicting_writes()

    @staticmethod
    def plain_path(file):
        path = file.rpartition(".")[0]
        return path.removesuffix("/__init__")

    def is_package(self, directory):
        return any(posixpath.join(directory, f"__init__{suffix}") in self.files for suffix in (".py", ".pyi"))

    def script_root(self, file):
        """The directory that is on Python's path when this file runs or when its package is imported."""
        directory = posixpath.dirname(file)
        while directory and self.is_package(directory):
            directory = posixpath.dirname(directory)
        return directory

    def at(self, path):
        """The module at a path without suffix: a file, a directory (a namespace package) or None."""
        for name in (f"{path}/__init__.py", f"{path}/__init__.pyi", f"{path}.py", f"{path}.pyi"):
            if name.lstrip("/") in self.files:
                return name.lstrip("/")
        return path + "/" if path in self.directories else None

    def find(self, file, level, parts):
        """The module that an import names: a file, a namespace package, or a Found that says why not."""
        if level:
            base = posixpath.dirname(file)
            for _ in range(level - 1):
                base = posixpath.dirname(base)
            return self.at(posixpath.join(base, *parts)) or unknown("missing-module")
        roots = dict.fromkeys([self.script_root(file), *self.roots])
        found = [root for root in roots if self.at(posixpath.join(root, parts[0]))]
        if len(found) == 1:
            return self.at(posixpath.join(found[0], *parts)) or unknown("missing-module")
        # A file of that name elsewhere may be importable when some other file is the program that runs.
        doubtful = found or (parts[0] in self.top_names and parts[0] not in sys.stdlib_module_names)
        return unknown("import-root") if doubtful else outside()

    def loaded(self, analysis, package, name):
        """Whether importing `package`, or this file itself, loads the submodule `name`."""
        target = self.at(posixpath.join(posixpath.dirname(package) if package[-1] != "/" else package[:-1], name))
        for reader in {analysis.file: analysis, package: self.files.get(package)}.values():
            for level, parts in reader.loads if reader else ():
                for length in range(1, len(parts) + 1):
                    if self.find(reader.file, level, parts[:length]) == target:
                        return True
        return False

    # Names.

    def declare(self, found, binding, seen=()):
        found.targets[binding.place] = None
        if binding.kind in PLAIN:
            same = [other for other in binding.scope.bindings[binding.name] if other.kind in PLAIN]
            found.others.update((other.place, None) for other in same if other is not binding)
        for part in binding.extends:
            if part not in seen:
                self.declare(found, part, (*seen, part))

    def settle(self, analysis, reach, name, seen=frozenset()):
        """Follows bindings to the declarations behind them."""
        found = Found()
        for item in reach:
            if item is UNBOUND:
                found.unbound = True
            elif isinstance(item, Star):
                found.add(self.through_star(analysis, item, name, seen))
            elif isinstance(item, Child):
                module = self.find(analysis.file, *item.path)
                if isinstance(module, Found):
                    found.unbound = True
                else:
                    found.targets[module, MODULE] = None
            elif item.kind == "import":
                found.add(self.follow(analysis, item, seen))
            else:
                self.declare(found, item)
        return found

    def follow(self, analysis, binding, seen):
        if binding in seen:
            return Found()
        form, level, parts, *member = binding.source
        if parts or level:
            module = self.find(analysis.file, level, parts)
        if isinstance(module, Found):
            found = Found()
            found.add(module)
        elif form == "module":
            found = Found()
            found.targets[module, MODULE] = None
        else:
            found = self.member(analysis, module, member[0], seen | {binding}, importing=True)
        found.path[binding.place] = None
        return found

    def member(self, analysis, module, name, seen=frozenset(), importing=False):
        """`module.name`, or `from module import name`."""
        found = Found()
        directory = module[:-1] if module[-1] == "/" else posixpath.dirname(module)
        package = module[-1] == "/" or "/__init__." in f"/{module}"
        child = self.at(posixpath.join(directory, name)) if package else None
        if child and importing and module == analysis.file:
            found.targets[child, MODULE] = None  # `from . import name` in the package itself
            return found
        if module[-1] != "/":
            home = self.files[module]
            names = home.module
            state = names.exit or {None: frozenset(names.bindings.get(name, ()))}
            found = self.settle(home, state.get(name, state[None]), name, seen)
            if not found.targets and not found.outside and not found.unknown:
                late = [binding for binding in names.bindings.get(name, ()) if binding not in seen]
                found.add(self.settle(home, late, name, seen))
                if name in MODULE_NAMES:
                    return outside("builtin")
        if found.targets or found.outside or found.unknown:
            return found
        if child:
            if importing or self.loaded(analysis, module, name):
                found.targets[child, MODULE] = None
                return found
            return unknown("submodule-not-imported")
        if module[-1] != "/" and "__getattr__" in self.files[module].module.names:
            return outside("dynamic")
        return unknown("no-such-name")

    def through_star(self, analysis, star, name, seen):
        module = self.find(analysis.file, *star.path)
        before = lambda: self.settle(analysis, star.previous, name, seen)
        if isinstance(module, Found) or module[-1] == "/":
            names = self.evidence.stars.get(star.path[0] * "." + ".".join(star.path[1]))
            if names and name in names:
                return outside()
            found = before()
            if names is None and not (found.unbound and not found.targets and self.is_builtin(name)):
                found.unknown = "star-import"
            return found
        if (module, name) in seen:
            return before()
        names, doubtful, closed = self.exports(module)
        if name in names:
            return self.member(analysis, module, name, seen | {(module, name)})
        found = before()
        if name in doubtful:
            found.add(self.member(analysis, module, name, seen | {(module, name)}))
        elif not closed:
            found.unknown = "dynamic-all"
        return found

    def exports(self, module):
        """What `from module import *` brings: certain names, possible names, and whether that is all."""
        if module not in self.exported:
            self.exported[module] = set(), set(), True
            entries, closed = self.listed(module)
            if entries is None:
                home = self.files[module].module
                state = home.exit or {}
                names = {name for name in state if name and not name.startswith("_") and state[name] != {UNBOUND}}
                doubtful = set()
                names -= set(self.files[module].children) - set(home.bindings)
                for star in [item for item in state.get(None, ()) if isinstance(item, Star)]:
                    names |= self.star_names(module, star)
            else:
                names = {name for name, _, certain in entries if certain}
                doubtful = {name for name, _, certain in entries if not certain}
            self.exported[module] = names, doubtful, closed
        return self.exported[module]

    def star_names(self, file, star):
        module = self.find(file, *star.path)
        names = set() if isinstance(module, Found) or module[-1] == "/" else set(self.exports(module)[0])
        for item in star.previous:
            if isinstance(item, Star):
                names |= self.star_names(file, item)
        return {name for name in names if not name.startswith("_")}

    def listed(self, file):
        """The entries of `__all__` as (name, constant, whether they are certain); None without one."""
        analysis = self.files[file]
        entries, complete = [], True

        def values(node, certain):
            if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
                return all([values(part, certain) for part in node.elts])
            if isinstance(node, ast.Starred):
                return values(node.value, certain)
            if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
                return all([values(node.left, certain), values(node.right, certain)])
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                entries.append((node.value, node, certain))
                return True
            if isinstance(node, ast.Call) and last_name(node.func) in ("list", "tuple", "sorted") and node.args:
                return values(node.args[0], certain)
            if isinstance(node, ast.Name) and node.id == "__all__":
                return True
            if isinstance(node, ast.Attribute) and node.attr == "__all__":
                for module in self.expression(analysis, node.value).modules:
                    if module != file and module[-1] != "/":
                        inner, closed = self.listed(module)
                        entries.extend((name, None, certain and sure) for name, _, sure in inner or ())
                        return closed and inner is not None
            return False

        def read(statements, certain):
            nonlocal complete, found
            for node in statements:
                value, replaces = None, False
                if isinstance(node, (ast.Assign, ast.AnnAssign)):
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    if any(last_name(target) == "__all__" and isinstance(target, ast.Name) for target in targets):
                        value, replaces = node.value, certain
                elif isinstance(node, ast.AugAssign) and last_name(node.target) == "__all__":
                    value = node.value
                elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                    method = node.value.func
                    if isinstance(method, ast.Attribute) and last_name(method.value) == "__all__" and node.value.args:
                        value = node.value.args[0] if method.attr in ("append", "extend") else ast.Name("")
                if value:
                    found = True
                    if replaces and not (isinstance(value, ast.BinOp) and last_name(value.left) == "__all__"):
                        entries.clear()
                        complete = True
                    complete = values(value, certain) and complete
                for block in ("body", "orelse", "finalbody"):
                    if not isinstance(node, (ast.ClassDef, *FUNCTIONS)):
                        read(getattr(node, block, ()), False)
                for handler in getattr(node, "handlers", ()):
                    read(handler.body, False)

        found = False
        read(analysis.tree.body, True)
        return (entries, complete) if found else (None, True)

    def name(self, analysis, site):
        """A name that Python looks up."""
        found = self.settle(analysis, site.reach, site.name)
        owner = site.owner
        bindings = owner.bindings.get(site.name, [])
        late = [binding for binding in bindings if binding.floating and binding not in site.reach]
        found.add(self.settle(analysis, late, site.name))
        if not found.targets and not found.outside and not found.unknown:
            # An eager class-body read falls through to globals and builtins.
            # A later method of that name cannot capture it retroactively.
            if site.name == "__class__" or (owner.kind in {"module", "class"} and self.is_builtin(site.name)):
                return outside("builtin")
            # The scope is certain even if the binding comes later, as in an annotation above its class.
            found = self.settle(analysis, bindings, site.name)
            if not bindings and owner.kind == "module" and owner.exit:
                found = self.settle(analysis, owner.exit.get(site.name, owner.exit[None]), site.name)
            if not found.targets and not found.outside:
                return unknown("unresolved")
        elif found.unbound and owner.kind in {"module", "class"} and self.is_builtin(site.name):
            found.outside = "builtin"
        found.possible.update((place, None) for place in self.replaced(site, bindings) if place not in found.targets)
        return found

    @staticmethod
    def replaced(site, bindings):
        """The definitions that a function can only see if it is called before a later one replaces them."""
        owner, function = site.owner, site.scope
        if function is owner:
            return []
        while function.parent is not owner:
            function = function.parent
        live = (owner.exit or {}).get(site.name, ())
        dead = [binding for binding in bindings if binding not in live and binding.kind not in PLAIN | {"import"}]
        is_early = any(binding.site.line > function.node.lineno for binding in bindings)
        return [binding.place for binding in dead] if is_early else []

    @staticmethod
    def is_builtin(name):
        return name in vars(builtins) or name in MODULE_NAMES

    # Members.

    def expression(self, analysis, node):
        """What a dotted expression means, without mypy."""
        site = analysis.site_of(node)
        return self.verdict(analysis.file, site.index) if site and site.index >= 0 else unknown("expression")

    def class_facts(self, info):
        file, line = info.key if isinstance(info.key, tuple) else (None, None)
        return (self.files[file], self.files[file].classes.get(line)) if file in self.files else (None, None)

    def class_level(self, info, name):
        """What the body of a class binds, and the writes through `cls`."""
        analysis, facts = self.class_facts(info)
        if not facts:
            return None
        state = facts.scope.exit or {}
        live = [item for item in state.get(name, ()) if item is not UNBOUND]
        bindings = facts.scope.bindings.get(name, [])
        notes = [binding for binding in bindings if binding.kind == "note"]
        found = self.settle(analysis, live or notes or bindings, name) if bindings else Found()
        for site in facts.shared.get(name, ()):
            found.targets[analysis.file, site.index] = None
        return found if found.targets or found.outside or found.unknown else None

    def is_property(self, place):
        file, index = place
        binding = self.files[file].sites[index].binding if index != MODULE else None
        node = binding and binding.node
        if isinstance(node, FUNCTIONS):
            names = {last_name(decorator) for decorator in node.decorator_list}
            return bool(names & {"property", "abstractproperty", *ACCESSORS})
        value = binding and binding.value
        return isinstance(value, ast.Call) and last_name(value.func) == "property"

    def always_writes(self, info, name):
        """Whether every new instance gets `self.name` in `__init__`, so that no class default shows through."""
        for owner in info.mro:
            _, facts = self.class_facts(owner)
            if not facts:
                if "__init__" in owner.names and owner.key != "builtins.object":
                    return False
                continue
            init = next((node for node in facts.node.body if getattr(node, "name", "") == "__init__"), None)
            if not init:
                continue
            lines = {site.line for site in facts.writes.get(name, ())}
            calls_super = False
            for statement in init.body:
                if isinstance(statement, (ast.Assign, ast.AnnAssign)) and getattr(statement, "value", None):
                    if any(statement.lineno <= line <= statement.end_lineno for line in lines):
                        return True
                calls_super = calls_super or "__init__" in {last_name(part) for part in ast.walk(statement)}
                if any(isinstance(part, ast.Return) for part in ast.walk(statement)):
                    return False
            if not calls_super:
                return False
        return False

    def instance_member(self, info, name, early=False):
        """`x.name` for an instance: what methods assign, and what the class or a base class defines."""
        found, level, doubt = Found(), None, False
        for owner in info.mro:
            analysis, facts = self.class_facts(owner)
            if facts:
                found.targets.update(((analysis.file, site.index), None) for site in facts.writes.get(name, ()))
                if not level and not doubt:
                    level = self.class_level(owner, name)
            elif not level and not doubt:
                level = self.foreign_member(owner, name)
            doubt = doubt or owner.is_open
        if level and any(self.is_property(place) for place in level.targets):
            return level
        if found.targets and level:
            if self.always_writes(info, name) and not early:
                found.possible.update(level.targets)
            else:
                found.add(level)
            return found
        if found.targets or level:
            return found if found.targets else level
        return self.without_member(info, doubt)

    def class_member(self, info, name, after=None):
        """`C.name`, or `super().name` with the class to start after."""
        order = info.mro[info.mro.index(after) + 1 :] if after in info.mro else info.mro
        doubt = after is not None and any(owner.is_open for owner in info.mro[: info.mro.index(after) + 1])
        for owner in order:
            if doubt:
                break
            level = self.class_level(owner, name) or self.foreign_member(owner, name)
            if level:
                return level
            doubt = owner.is_open
        if hasattr(type, name) and not doubt:
            return outside()  # such as `__name__`, which each class has
        return self.without_member(info, doubt)

    def foreign_member(self, owner, name):
        if name not in owner.names:
            return None
        # A stub of mypy can stand for a class whose source is in the project.
        module, _, title = str(owner.key).rpartition(".")
        files = [self.at(posixpath.join(root, *module.split("."))) for root in self.roots]
        homes = [self.files[file].module for file in files if file in self.files]
        replaced = any(binding.kind == "class" for home in homes for binding in home.bindings.get(title, ()))
        return unknown("stub-of-project-source") if replaced else outside()

    def without_member(self, info, doubt):
        if doubt:
            return unknown("unknown-base")
        dynamic = {"__getattr__", "__getattribute__"}
        for owner in info.mro:
            _, facts = self.class_facts(owner)
            names = facts.scope.names if facts else owner.names if owner.key != "builtins.object" else set()
            if dynamic & set(names):
                return outside("dynamic")
        return unknown("no-member")

    def attribute(self, analysis, site):
        owners = self.evidence.members.get(analysis.file, {}).get(self.key(site), [UNCHECKED])
        found = self.member_of(analysis, site.node.value, site.name, owners, self.runs_early(analysis, site))
        place = analysis.file, site.index
        if isinstance(site.node.ctx, ast.Store) and found.targets and place not in found.targets:
            found.others[place] = None  # `x.name = ...` also gives the attribute its value
        return found

    def member_of(self, analysis, receiver, name, owners=(UNCHECKED,), early=False):
        """`receiver.name`, by the source where that is enough and by mypy's types otherwise."""
        known = self.expression(analysis, receiver) if isinstance(receiver, (ast.Name, ast.Attribute)) else Found()
        modules = known.modules
        if modules:
            found = Found()
            for module in modules:
                found.add(self.member(analysis, module, name))
            return found
        # A name from another package has only members of that package.
        if known.outside == "outside" and all(self.is_value(place) for place in known.targets):
            return outside()
        if len(known.targets) == 1 and not known.others and not known.unknown:
            info = self.class_at(*known.targets)
            if info:
                return self.class_member(info, name)
        if isinstance(receiver, ast.Call) and last_name(receiver.func) == "super":
            if self.expression(analysis, receiver.func).outside != "builtin":
                return unknown("shadowed-super")
        own = self.own_member(analysis, receiver, name, early)
        if own and not own.unknown:
            return own
        if self.is_conflicting(analysis, receiver):
            return unknown("conflicting-assignment")
        found = Found()
        for kind, info in owners:
            if kind == "instance":
                found.add(self.instance_member(info, name, early))
            elif kind == "class":
                found.add(self.class_member(info, name))
            elif kind == "super":
                found.add(self.class_member(info[0], name, after=info[1]))
            elif kind == "outside" or (kind == "function" and hasattr(FunctionType, name)):
                found.add(outside())
            else:
                found.add(unknown(info or "function-attribute"))
        return found

    def own_class(self, analysis, receiver):
        """The class around a method whose first parameter `receiver` is, which needs no types."""
        facts, shared = analysis.receiver_class(receiver)
        return facts and self.evidence.classes.get((analysis.file, facts.node.lineno)), shared

    def own_member(self, analysis, receiver, name, early):
        info, shared = self.own_class(analysis, receiver)
        if not info:
            return None
        return self.class_member(info, name) if shared else self.instance_member(info, name, early)

    def is_value(self, place):
        """A plain write, such as the `None` in `except ImportError: json = None`."""
        binding = place[1] != MODULE and self.files[place[0]].sites[place[1]].binding
        return bool(binding) and binding.kind in PLAIN

    def class_at(self, place):
        file, index = place
        site = self.files[file].sites[index] if index != MODULE else None
        if not site or not site.binding or site.binding.kind != "class":
            return None
        return self.evidence.classes.get((file, site.binding.node.lineno))

    def runs_early(self, analysis, site):
        """A read of `self.x` in `__init__` before the statement that assigns it."""
        facts, _ = analysis.receiver_class(site.node.value)
        if not facts or isinstance(site.node.ctx, ast.Store):
            return False
        init = next((node for node in facts.node.body if getattr(node, "name", "") == "__init__"), None)
        first = min((write.line for write in facts.writes.get(site.name, ())), default=0)
        return bool(init) and init.lineno <= site.line <= first

    @staticmethod
    def key(site):
        return site.node.end_lineno, site.node.end_col_offset

    def conflicting_writes(self):
        """The variables that get values of different types: mypy keeps the first type, Python does not."""
        conflicts = set()
        for file, line, code, _ in self.evidence.errors if self.evidence else ():
            if code == "assignment" and file in self.files:
                conflicts.add((file, line))
        return conflicts

    def is_conflicting(self, analysis, node):
        """Whether the type of an expression depends on such a variable."""
        while isinstance(node, (ast.Call, ast.Subscript, ast.Await)):
            node = node.func if isinstance(node, ast.Call) else node.value
        if not isinstance(node, (ast.Name, ast.Attribute)):
            return False
        found = self.expression(analysis, node)
        for file, index in [*found.targets, *found.others]:
            if index != MODULE and (file, self.files[file].sites[index].line) in self.conflicting:
                return True
        return isinstance(node, ast.Attribute) and self.is_conflicting(analysis, node.value)

    # Keyword arguments.

    def keyword(self, analysis, site):
        call = site.node
        if isinstance(call, ast.ClassDef):
            return outside("builtin") if site.name == "metaclass" else unknown("class-keyword")
        if last_name(call.func) == "partial" and call.args:
            return self.partial(analysis, site)
        found = Found()
        if last_name(call.func) == "replace" and call.args and self.is_outside(analysis, call.func):
            for kind, info in self.evidence.members.get(analysis.file, {}).get(self.key(site), [UNCHECKED]):
                found.add(self.field(info, site.name) if kind == "instance" else unknown("no-dataclass"))
            return found
        callee = isinstance(call.func, (ast.Name, ast.Attribute))
        known = self.expression(analysis, call.func) if callee else Found()
        if known.outside == "outside" and not known.targets:
            return outside("outside-keyword")
        if callee and self.is_conflicting(analysis, call.func):
            return unknown("conflicting-assignment")
        owners = self.evidence.callees.get(analysis.file, {}).get(self.key(site), [(*UNCHECKED, None)])
        for kind, place, names in owners:
            if kind == "unknown":
                found.add(unknown(place))
            elif kind == "constructor":
                found.add(self.constructor_keyword(place, site.name))
            else:
                found.add(self.function_keyword(self.callee_place(analysis, known, place, names), site.name))
        return found

    def is_outside(self, analysis, node):
        return isinstance(node, (ast.Name, ast.Attribute)) and self.expression(analysis, node).outside == "outside"

    def partial(self, analysis, site):
        """`partial(f, name=1)` passes the argument on to f."""
        target = site.node.args[0]
        if not isinstance(target, (ast.Name, ast.Attribute)) or not self.is_outside(analysis, site.node.func):
            return unknown("partial")
        known = self.expression(analysis, target)
        if known.outside and not known.targets:
            return outside("outside-keyword")
        info = self.class_at(*known.targets) if len(known.targets) == 1 else None
        if info:
            return self.constructor_keyword(info, site.name)
        return self.function_keyword(self.callee_place(analysis, known, ("local", 0), ()), site.name)

    def callee_place(self, analysis, known, place, names):
        """The place of the function that mypy found; a nested one has a line but no file."""
        if place and place[0] != "local":
            return place
        lines = []
        for file, index in known.targets:
            binding = index != MODULE and self.files[file].sites[index].binding
            if binding and isinstance(binding.node, FUNCTIONS):
                lines.append((file, binding.node.lineno))
        if len(lines) != 1 or (place and place[1] and lines[0][1] != place[1]):
            return None
        return lines[0]

    def function_keyword(self, place, name):
        if place is None:
            return unknown("no-definition")
        file, line = place
        if file == "outside":
            return outside("outside-keyword")
        scope = self.files[file].functions.get(line)
        if not scope:
            return unknown("no-definition")
        args = scope.node.args
        found = Found()
        for arg in [*args.args, *args.kwonlyargs]:
            if arg.arg == name:
                binding = next(item for item in scope.bindings[name] if item.kind == "parameter")
                self.declare(found, binding)
                return found
        return outside("kwargs") if args.kwarg else unknown("no-such-parameter")

    def constructor_keyword(self, info, name):
        """`C(name=1)`: a parameter of `__init__` or `__new__`, or a field from which the class makes one."""
        generated = info.is_dataclass
        for owner in info.mro:
            _, facts = self.class_facts(owner)
            if facts:
                functions = {getattr(node, "name", ""): node for node in facts.node.body if isinstance(node, FUNCTIONS)}
                method = functions.get("__init__") or functions.get("__new__")
                if method:
                    return self.function_keyword((owner.key[0], method.lineno), name)
                if generated:
                    break
            elif owner.key in ("builtins.tuple", "typing.NamedTuple", "typing._TypedDict"):
                generated = True
                break
            elif {"__init__", "__new__"} & owner.names and owner.key != "builtins.object":
                return outside("outside-keyword")
            if owner.is_open:
                return unknown("unknown-base")
        return self.field(info, name) if generated else unknown("no-such-parameter")

    def field(self, info, name):
        """A field of a data class or a named tuple."""
        found = (self.class_level(owner, name) for owner in info.mro)
        return next(filter(None, found), None) or unknown("no-such-field")

    # Verdicts.

    def verdict(self, file, index):
        """What the identifier `index` of `file` refers to."""
        key = file, index
        if key not in self.verdicts:
            if key in self.busy:
                return unknown("cycle")
            self.busy.add(key)
            analysis = self.files[file]
            self.verdicts[key] = self.judge(analysis, analysis.sites[index])
            self.busy.discard(key)
        return self.verdicts[key]

    def judge(self, analysis, site):
        if site.kind == "module":
            module = self.find(analysis.file, *site.path)
            found = Found()
            if isinstance(module, Found):
                found.add(module)
            else:
                found.targets[module, MODULE] = None
            if site.binding:
                found.path[analysis.file, site.index] = None
            return found
        if site.kind == "imported":
            module = self.find(analysis.file, *site.path)
            found = Found()
            found.add(module if isinstance(module, Found) else self.member(analysis, module, site.name, importing=True))
            if site.binding:
                found.path[analysis.file, site.index] = None
            return found
        if site.kind == "attribute":
            return self.attribute(analysis, site)
        if site.kind == "keyword":
            return self.keyword(analysis, site)
        if site.kind == "pattern":
            known = self.expression(analysis, site.node.cls)
            info = self.class_at(*known.targets) if len(known.targets) == 1 else None
            return self.instance_member(info, site.name) if info else outside() if known.outside else unknown("pattern")
        if site.binding and not site.reads:
            return self.bound(analysis, site)
        found = self.name(analysis, site)
        if not self.confirmed(analysis, site, found):
            return unknown("sources-disagree")
        if site.binding:  # `x += 1` reads and binds
            found.add(self.bound(analysis, site))
        return found

    def confirmed(self, analysis, site, found):
        """Whether mypy finds the same variable, as far as it looked."""
        node = site.node
        if site.quoted or not isinstance(node, ast.Name) or found.unknown:
            return True
        known = self.evidence.names.get(analysis.file, {}).get(self.key(site))
        if not known:
            return True
        places = [*found.targets, *found.others, *found.possible, *found.path]
        lines = {(file, 0 if index == MODULE else self.files[file].sites[index].line) for file, index in places}
        for file, index in places:
            binding = index != MODULE and self.files[file].sites[index].binding
            if binding:
                same = binding.scope.bindings[binding.name]
                lines |= {(file, line) for other in same for line in (other.site.line, getattr(other.node, "lineno", 0))}
        for place in known:
            if place is None and (found.outside or not found.targets):
                return True
            if place and (place in lines or place[1] < 0):
                return True
        return False

    def bound(self, analysis, site):
        """The place where a name is bound declares it. The other bindings of that name are accepted."""
        binding = site.binding
        found = Found()
        if binding.kind == "import":
            found = self.follow(analysis, binding, frozenset())
            found.path.pop(binding.place)
            found.targets = {binding.place: None, **found.targets}
        else:
            self.declare(found, binding)
            for part in binding.extends:
                found.targets.pop(part.place, None)
        same = [other.place for other in binding.scope.bindings[binding.name]]
        found.possible.update((place, None) for place in same if place not in found.targets | found.others)
        return found
