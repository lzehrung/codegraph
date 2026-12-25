"""What mypy knows about a project: the type of each receiver and callee, and the classes behind them.

mypy only reads the source. It runs without plugins of others, without a cache, without the packages and settings of
this machine, and once for each platform, because it skips code that belongs to another one.
"""

from contextlib import contextmanager
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory

os.environ.pop("MYPYPATH", None)

from mypy.build import BuildSource, build
from mypy.main import process_options
from mypy.nodes import GDEF, CallExpr, Decorator, FuncDef, IndexExpr, MypyFile, OverloadedFuncDef, SuperExpr, TypeInfo
from mypy.traverser import NameAndMemberCollector
from mypy.types import (
    AnyType,
    CallableType,
    FunctionLike,
    Instance,
    LiteralType,
    NoneType,
    Overloaded,
    ParamSpecType,
    TupleType,
    TypedDictType,
    TypeType,
    TypeVarType,
    UnionType,
    get_proper_type,
)
from mypy.version import __version__ as MYPY

from scopes import STRING_LOOKUPS

PLATFORMS = ("linux", "win32")
FLAGS = [
    "--config-file=",
    "--no-site-packages",
    f"--cache-dir={os.devnull}",
    "--check-untyped-defs",
    "--ignore-missing-imports",
    "--show-error-codes",
    "--show-column-numbers",
    "--hide-error-context",
    "--no-error-summary",
    "--no-pretty",
    "--no-color-output",
]
ERROR = re.compile(r"(?P<file>.+?):(?P<line>\d+):(?:\d+:)? error: (?P<message>.*?)(?:  \[(?P<code>[\w-]+)\])?$")
SUGGESTION = re.compile(r"; maybe .*\?$")
OUTSIDE = ("outside", None)
ABOUT_AN_ARGUMENT = {*STRING_LOOKUPS, "replace"}  # Calls that name members of their first argument.
ASIDE = "source_of_"  # A project module whose name mypy needs for itself gets this prefix.


class ClassType:
    """A class as mypy sees it. Only a class of another package has `names`; the source tells the rest."""

    def __init__(self, key):
        self.key = key  # (file, line) of a project class, or the full name of another one
        self.mro = [self]
        self.names = frozenset()
        self.is_open = False  # has a base that mypy cannot see
        self.is_dataclass = False


class Evidence:
    def __init__(self):
        # Positions are ends, as (line, UTF-8 column): mypy moves the start of what stands in an f-string.
        self.members = {}  # file -> position of an attribute expression -> [(kind, ClassType or reason)]
        self.callees = {}  # file -> position of a call -> [(kind, ...)]
        self.names = {}  # file -> position of a name -> (file, line), or None for a name outside the project
        self.classes = {}
        self.stars = {}  # another package's module -> the names that `import *` brings from it
        self.errors = set()

    def add(self, other):
        """Combines the views of two platforms. Code that one of them skips counts only once."""
        for mine, theirs in ((self.members, other.members), (self.callees, other.callees)):
            for file, found in theirs.items():
                known = mine.setdefault(file, {})
                for position, owners in found.items():
                    merged = [owner for owner in known.get(position, []) + owners if owner != UNCHECKED]
                    known[position] = list(dict.fromkeys(merged)) or [UNCHECKED]
        for file, found in other.names.items():
            for position, node in found.items():
                self.names.setdefault(file, {}).setdefault(position, set()).update(node)
        for module, names in other.stars.items():
            self.stars[module] = self.stars.get(module, frozenset()) | names
        for key, info in other.classes.items():
            self.classes.setdefault(key, info)
        self.errors |= other.errors


UNCHECKED = ("unknown", "not-checked")


def flags_for(platform):
    major, minor = sys.version_info[:2]
    return [*FLAGS, f"--platform={platform}", f"--python-version={major}.{minor}"]


def with_roots(options, roots):
    options.mypy_path = [root or "." for root in roots]
    if options.plugins:
        raise ValueError("mypy must run without plugins")
    return options


@contextmanager
def checked_tree(texts, modules):
    """Writes the files where mypy looks for modules of these names, and works there."""
    before = os.getcwd()
    with TemporaryDirectory(prefix="codegraph-python-") as root:
        paths = {}
        for file, text in texts.items():
            suffix = "/__init__" if file.rsplit("/", 1)[-1].startswith("__init__.") else ""
            path = f"{modules[file].replace('.', '/')}{suffix}.{file.rpartition('.')[2]}"
            paths[file] = file if f"/{file}".endswith(f"/{path}") else path
            Path(root, paths[file]).parent.mkdir(parents=True, exist_ok=True)
            Path(root, paths[file]).write_text(text, encoding="utf-8", newline="\n")
        os.chdir(root)
        try:
            yield paths
        finally:
            os.chdir(before)


def sources_for(modules, paths):
    return [BuildSource(paths[file], module, None) for file, module in modules.items()]


def parse_errors(lines, paths):
    """mypy's errors as (file, line, code, message). Notes explain an error and are left out."""
    files = {path: file for file, path in paths.items()}
    found = []
    for line in lines:
        match = ERROR.match(line)
        if match:
            path, message = match["file"].replace("\\", "/"), SUGGESTION.sub("", match["message"])
            found.append((files.get(path, path), int(match["line"]), match["code"] or "", message))
    return found


class View:
    """The result of one mypy run."""

    def __init__(self, result, modules, paths, stars):
        self.types = result.types
        self.files = {module: file for file, module in modules.items()}
        self.aside = {module.removeprefix(ASIDE) for module in self.files if module.startswith(ASIDE)}
        self.modules = result.files
        self.known = {}
        self.seen = set()
        self.evidence = Evidence()
        self.evidence.errors = set(parse_errors(result.errors, paths))
        for module in stars & result.files.keys():
            names = result.files[module].names.items()
            self.evidence.stars[module] = frozenset(name for name, node in names if node.module_public and name[0] != "_")
        homes = {}
        for file, module in modules.items():
            collector = NameAndMemberCollector()
            if module in result.files:
                result.files[module].accept(collector)
                self.add_classes(module, result.files[module].names)
            homes.update((id(node), file) for node in [*collector.name_exprs, *collector.member_exprs])
            self.evidence.members[file] = {
                self.place(node): self.owners(self.types.get(node.expr)) for node in collector.member_exprs
            }
            self.evidence.names[file] = {
                self.place(node): {self.declared(node.node, file)}
                for node in collector.name_exprs
                if node.node and not self.is_leaked(node, module)
            }
            self.evidence.callees[file] = {}
        for node in self.types:
            file = homes.get(id(self.first_name(node)))
            if file and isinstance(node, SuperExpr):
                self.evidence.members[file][self.place(node)] = self.parents(node)
            if file and isinstance(node, CallExpr) and any(node.arg_names):
                self.evidence.callees[file][self.place(node)] = self.callable(self.types.get(node.callee))
            if file and isinstance(node, CallExpr) and getattr(node.callee, "name", "") in ABOUT_AN_ARGUMENT:
                self.evidence.members[file][self.place(node)] = self.owners(self.types.get(node.args[0]))

    def is_leaked(self, node, module):
        """mypy shows every file the modules that its stub of `builtins` imports, such as `sys`."""
        return isinstance(node.node, MypyFile) and node.kind == GDEF and node.name not in self.modules[module].names

    def add_classes(self, module, names):
        """Every class of a module, also those that no expression uses. mypy lists local ones beside the others."""
        for symbol in names.values():
            info = symbol.node
            if isinstance(info, TypeInfo) and info.module_name == module and (id(info) not in self.seen):
                self.seen.add(id(info))
                self.class_type(info)
                self.add_classes(module, info.names)

    @staticmethod
    def first_name(node):
        """A name inside a call, which tells the file that the call is in."""
        while isinstance(node, (CallExpr, SuperExpr, IndexExpr)):
            node = node.callee if isinstance(node, CallExpr) else node.call if isinstance(node, SuperExpr) else node.base
        return node

    @staticmethod
    def place(node):
        return node.end_line, node.end_column

    def parents(self, node):
        """`super().name` looks in the classes after its own, or after the first argument of `super`."""
        if not node.info:
            return [UNCHECKED]
        info = self.class_type(node.info)
        first = self.owners(self.types.get(node.call.args[0])) if node.call.args else [("class", info)]
        return [("super", (info, first[0][1]))] if first[0][0] == "class" else [("unknown", "no-type")]

    def class_type(self, info):
        if info.fullname in self.known and self.known[info.fullname][0] is info:
            return self.known[info.fullname][1]
        file = self.files.get(info.module_name)
        found = ClassType((file, info.defn.line) if file else info.fullname)
        self.known[info.fullname] = info, found
        if file:
            self.evidence.classes[found.key] = found
        else:
            found.names = frozenset(info.names)
        found.is_dataclass = "dataclass" in info.metadata
        inherited = any(base.type.fallback_to_any for base in info.bases)
        written = len(info.defn.base_type_exprs)
        found.is_open = info.fallback_to_any and (not inherited or written > len(info.bases))
        found.mro = [self.class_type(base) if base is not info else found for base in info.mro]
        return found

    def owners(self, kind):
        """Whose member `x.name` is, for an x of this type."""
        kind = get_proper_type(kind)
        if kind is None:
            return [UNCHECKED]
        if isinstance(kind, AnyType):
            return [("unknown", "any-receiver")]
        if isinstance(kind, Instance):
            return [("instance", self.class_type(kind.type))]
        if isinstance(kind, TypeType):
            return [("class", owner) if form == "instance" else (form, owner) for form, owner in self.owners(kind.item)]
        if isinstance(kind, FunctionLike):
            return [("class", self.class_type(kind.type_object()))] if kind.is_type_obj() else [("function", None)]
        if isinstance(kind, TupleType):
            return self.owners(kind.partial_fallback)
        if isinstance(kind, (LiteralType, TypedDictType)):
            return self.owners(kind.fallback)
        if isinstance(kind, TypeVarType):
            return [("unknown", "type-variable")] if kind.values else self.owners(kind.upper_bound)
        if isinstance(kind, ParamSpecType):
            return [OUTSIDE]
        if isinstance(kind, UnionType):
            items = [item for item in map(get_proper_type, kind.items) if not isinstance(item, NoneType)]
            return list(dict.fromkeys(owner for item in items for owner in self.owners(item)))
        return [("unknown", "none-receiver" if isinstance(kind, NoneType) else "no-type")]

    def callable(self, kind):
        """The definitions that a call can run, for the names of its keyword arguments."""
        kind = get_proper_type(kind)
        if isinstance(kind, Overloaded):
            return list(dict.fromkeys(found for item in kind.items for found in self.callable(item)))
        if isinstance(kind, CallableType):
            names = frozenset(name for name in kind.arg_names if name)
            if kind.is_type_obj():
                return [("constructor", self.class_type(kind.type_object()), names)]
            place = self.function(kind.definition)
            return [("function", place, names)] if place else [("function", None, names)]
        if isinstance(kind, Instance):
            if kind.type.fullname == "functools.partial":
                return [("unknown", "partial", frozenset())]
            method = kind.type.get_method("__call__")
            place = self.function(method) if method else None
            return [("function", place, frozenset())] if place else [("unknown", "no-callable", frozenset())]
        if isinstance(kind, TypeType) and isinstance(get_proper_type(kind.item), Instance):
            return [("constructor", self.class_type(get_proper_type(kind.item).type), frozenset())]
        if isinstance(kind, UnionType):
            return list(dict.fromkeys(found for item in kind.items for found in self.callable(item)))
        reason = "any-callee" if isinstance(kind, AnyType) else "not-checked" if kind is None else "no-callable"
        return [("unknown", reason, frozenset())]

    def function(self, node):
        """The place of a function definition, or OUTSIDE."""
        if isinstance(node, Decorator):
            node = node.func
        if isinstance(node, OverloadedFuncDef):
            node = node.impl or node.items[0]
            node = node.func if isinstance(node, Decorator) else node
        if not isinstance(node, FuncDef):
            return None
        module = node.info.module_name if node.info else self.module_of(node.fullname)
        if module is None:  # A function inside a function has no module in its name.
            return ("local", node.line)
        file = self.files.get(module)
        return (file, node.line) if file else OUTSIDE

    def module_of(self, fullname):
        name = fullname
        while "." in name:
            name = name.rpartition(".")[0]
            if name in self.modules:
                return name
        return None

    def declared(self, node, file):
        """The file and line where mypy says a name is declared; None if that is outside the project."""
        module = node.fullname if isinstance(node, MypyFile) else self.module_of(node.fullname or "")
        if module in self.aside or any(name.startswith(f"{node.fullname}.") for name in self.files):
            return (file, -1)  # mypy's own stub instead of the project's source, or a package without a file
        if isinstance(node, MypyFile):
            return (self.files[node.fullname], 0) if node.fullname in self.files else None
        if isinstance(node, Decorator):
            node = node.func
        if isinstance(node, OverloadedFuncDef):
            node = node.items[0]
            node = node.func if isinstance(node, Decorator) else node
        if isinstance(node, TypeInfo):
            home = self.files.get(node.module_name)
            return (home, node.defn.line) if home else None
        info = getattr(node, "info", None)
        module = info.module_name if info else self.module_of(node.fullname or "")
        home = self.files.get(module) if module else file
        return (home, node.line) if home else None


def gather(texts, modules, roots, stars=frozenset()):
    """Checks a project. `modules` maps each file to the module name that mypy gives it."""
    evidence = Evidence()
    with checked_tree(texts, modules) as paths:
        for platform in PLATFORMS:
            _, options = process_options([*flags_for(platform), "--no-incremental"], require_targets=False)
            with_roots(options, roots).export_types = True
            options.preserve_asts = True
            evidence.add(View(build(sources_for(modules, paths), options), modules, paths, stars).evidence)
    return evidence
