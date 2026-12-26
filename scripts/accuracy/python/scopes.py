"""Python's lexical rules for one file: each identifier token, and the bindings that can reach it.

Python has no declarations. What a name means depends on the assignments, definitions and imports that ran before it,
so this module walks each body in the order in which Python runs it. `symtable`, the scope analysis of the Python
compiler, checks the result in `scope_conflicts`.
"""

import ast
from bisect import bisect_left
from collections import Counter, defaultdict, deque
import io
import keyword
import re
import symtable
import tokenize
from unicodedata import normalize

UNBOUND = "unbound"  # Stands in a set of reaching bindings for "nothing has bound the name yet".
PLAIN = {"parameter", "write", "note"}  # Bindings of one variable. A definition or an import stands for itself.
COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
STRING_LOOKUPS = {"getattr", "setattr", "hasattr", "delattr"}
STRING_GETTERS = {"attrgetter", "methodcaller"}
OPENING = re.compile(r"[uUrR]?(\"\"\"|'''|\"|')")


class Site:
    """An identifier token, or a name inside a quoted annotation."""

    def __init__(self, line, column, text, quoted=False):
        self.line = line
        self.column = column
        self.text = text
        self.quoted = quoted
        self.index = -1
        self.kind = None  # name, attribute, keyword, pattern, module or imported
        self.name = None  # the name that Python looks up: normalized, and mangled inside a class
        self.scope = None
        self.owner = None  # the scope that holds the name
        self.binding = None  # what this token binds
        self.reach = frozenset()  # the bindings that a read can see
        self.reads = False
        self.node = None
        self.path = None  # (level, parts) of the module that this token names or imports from


class Binding:
    """One place that gives a name a value. `source` says what an import binds."""

    def __init__(self, kind, name, scope, site, node, source=None):
        self.kind = kind  # definition, class, type, type-parameter, import, parameter, write or note
        self.name = name
        self.scope = scope
        self.site = site
        self.node = node
        self.source = source
        self.value = None  # the expression of a simple `name = value`
        self.floating = False  # bound by a function through `global` or `nonlocal`, at an unknown time
        self.extends = frozenset()  # the getter behind a setter, the overloads behind an implementation

    @property
    def place(self):
        return self.scope.module.file, self.site.index


class Star:
    """`from m import *` over the bindings that were there before: m may or may not replace them."""

    def __init__(self, path, previous):
        self.path = path
        self.previous = previous


class Child:
    """The submodule that a package binds in itself when its `__init__.py` first imports from it."""

    def __init__(self, path):
        self.path = path


class Scope:
    def __init__(self, kind, node, parent, name=""):
        self.kind = kind  # module, function, class, comprehension or type-parameters
        self.node = node
        self.parent = parent
        self.name = name
        self.module = parent.module if parent else self
        self.klass = parent.klass if parent else None  # the class whose name mangles `__x`
        self.names = set()
        self.globals = set()
        self.nonlocals = set()
        self.bindings = defaultdict(list)
        self.exit = None  # what is bound when the body has run
        self.children = []
        self.seen = {}
        if parent:
            parent.children.append(self)

    def owner_of(self, name):
        """The scope in which Python looks `name` up from here."""
        if name in self.globals:
            return self.module
        if name in self.names and name not in self.nonlocals:
            return self
        child, scope = self, self.parent
        while scope:
            # Only a type parameter list can see the names of the class body around it.
            hidden = scope.kind == "class" and (child is not self or child.kind != "type-parameters")
            if not hidden:
                if name in scope.globals:
                    return self.module
                if name in scope.names and name not in scope.nonlocals:
                    return scope
            child, scope = scope, scope.parent
        return self.module


def mangled(name, klass):
    if not klass or not name.startswith("__") or name.endswith("__"):
        return name
    owner = klass.lstrip("_")
    return f"_{owner}{name}" if owner else name


class Binders(ast.NodeVisitor):
    """Collects the names that one scope binds, without the scopes inside it."""

    def __init__(self, scope):
        self.scope = scope
        self.nested = False

    def add(self, name):
        self.scope.names.add(mangled(name, self.scope.klass))

    def visit_Name(self, node):
        if not isinstance(node.ctx, ast.Load) and not self.nested:
            self.add(node.id)

    def visit_NamedExpr(self, node):
        self.add(node.target.id)
        self.visit(node.value)

    def visit_AnnAssign(self, node):
        if node.simple or node.value:  # `(x): int` declares nothing
            self.generic_visit(node)

    def header(self, node):
        for part in getattr(node, "decorator_list", []):
            self.visit(part)
        for part in [*node.args.defaults, *filter(None, node.args.kw_defaults)]:
            self.visit(part)

    def visit_FunctionDef(self, node):
        self.add(node.name)
        self.header(node)

    visit_AsyncFunctionDef = visit_FunctionDef
    visit_Lambda = header

    def visit_ClassDef(self, node):
        self.add(node.name)
        for part in [*node.decorator_list, *node.bases, *node.keywords]:
            self.visit(part)

    def comprehension(self, node):
        nested, self.nested = self.nested, True
        self.generic_visit(node)
        self.nested = nested

    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = comprehension

    def visit_Import(self, node):
        for alias in node.names:
            if alias.name != "*":
                self.add((alias.asname or alias.name).split(".")[0])

    visit_ImportFrom = visit_Import

    def visit_ExceptHandler(self, node):
        if node.name:
            self.add(node.name)
        self.generic_visit(node)

    visit_MatchAs = visit_MatchStar = visit_ExceptHandler

    def visit_MatchMapping(self, node):
        if node.rest:
            self.add(node.rest)
        self.generic_visit(node)

    def visit_TypeAlias(self, node):
        self.visit(node.name)

    def visit_Global(self, node):
        self.scope.globals.update(mangled(name, self.scope.klass) for name in node.names)

    def visit_Nonlocal(self, node):
        self.scope.nonlocals.update(mangled(name, self.scope.klass) for name in node.names)


class Frame:
    """The bindings of a scope whose body is running. A state maps a name to what can reach it; None is the rest."""

    def __init__(self, scope):
        self.scope = scope
        self.state = {None: frozenset({UNBOUND})}
        self.ends = []
        self.loops = []
        self.raising = []  # the union of all states inside each `try` body around the current statement


def joined(*states):
    live = [state for state in states if state is not None]
    if not live:
        return None
    result = dict(live[0])
    for other in live[1:]:
        for name in result.keys() | other.keys():
            result[name] = result.get(name, result[None]) | other.get(name, other[None])
    return result


def copied(state):
    return None if state is None else dict(state)


def parameters(args):
    return [*args.posonlyargs, *args.args, *filter(None, [args.vararg]), *args.kwonlyargs, *filter(None, [args.kwarg])]


def last_name(node):
    """`c` of `a.b.c`, which is how decorators and typing forms are recognized."""
    return node.attr if isinstance(node, ast.Attribute) else getattr(node, "id", None)


class ClassFacts:
    def __init__(self, node, site, scope):
        self.node = node
        self.site = site
        self.scope = scope
        self.writes = defaultdict(list)  # `self.x = ...` in its methods
        self.shared = defaultdict(list)  # `cls.x = ...`


class Analysis(ast.NodeVisitor):
    def __init__(self, path, text):
        self.file = path
        self.text = text
        self.lines = text.split("\n")
        self.tree = ast.parse(text)
        self.tokens = []
        self.sites = []
        self.starts = {}
        self.ends = {}
        previous = ""
        for token in tokenize.generate_tokens(io.StringIO(text).readline):
            if token.type == tokenize.NAME and previous != "!":  # `!r` in an f-string is a conversion
                word = keyword.iskeyword(token.string)
                site = None if word else self.add_site(*token.start, token.string)
                self.tokens.append((token.start, token.string, site))
            previous = token.string
        self.classes = {}
        self.functions = {}
        self.loads = []  # the modules that import statements load, as (level, parts)
        self.children = {}
        self.stars = set()
        self.strings = []
        self.lookups = []  # calls of getattr(receiver, name) and its relatives
        self.annotating = False
        future = [node for node in self.tree.body if isinstance(node, ast.ImportFrom) and node.module == "__future__"]
        # Annotations that never run see every name of their scope.
        self.lazy = path.endswith(".pyi") or any(alias.name == "annotations" for node in future for alias in node.names)
        self.branches = any(isinstance(node, ast.NamedExpr) for node in ast.walk(self.tree))
        self.docstrings = {
            id(node.body[0].value)
            for node in ast.walk(self.tree)
            if isinstance(node, (ast.Module, ast.ClassDef, *FUNCTIONS)) and ast.get_docstring(node, clean=False) is not None
        }
        self.queue = deque()
        self.queued = set()
        self.module = self.scope = Scope("module", self.tree, None, "top")
        self.module.file = path
        Binders(self.module).generic_visit(self.tree)
        self.frames = [Frame(self.module)]
        self.block(self.tree.body)
        self.module.exit = self.frames.pop().state
        while self.queue:
            self.scope, action = self.queue.popleft()
            self.frames = []
            action()
        self.sites = [site for site in self.sites if site.kind or not keyword.issoftkeyword(site.text)]
        self.sites.sort(key=lambda site: (site.line, site.column))
        for index, site in enumerate(self.sites):
            site.index = index
            if not site.kind:
                raise ValueError(f"{path}:{site.line}:{site.column + 1}: nothing explains the name {site.text}")
        self.attach_writes()

    # Positions. The syntax tree counts UTF-8 bytes, tokens count characters and the answers count UTF-16 units.

    def add_site(self, line, column, text, quoted=False):
        site = Site(line, column, text, quoted)
        self.sites.append(site)
        self.starts[line, column] = site
        self.ends[line, column + len(text)] = site
        return site

    def column(self, line, offset):
        text = self.lines[line - 1]
        return offset if text.isascii() else len(text.encode()[:offset].decode())

    def position(self, site):
        before = self.lines[site.line - 1][: site.column]
        return site.line, (len(before) if before.isascii() else len(before.encode("utf-16-le")) // 2) + 1

    def character(self, line, units):
        """The character at a column that is counted in UTF-16 units from 0."""
        text = self.lines[line - 1]
        return units if text.isascii() else len(text.encode("utf-16-le")[: units * 2].decode("utf-16-le"))

    def start(self, node):
        return node.lineno, self.column(node.lineno, node.col_offset)

    def end(self, node):
        return node.end_lineno, self.column(node.end_lineno, node.end_col_offset)

    def token_at(self, position):
        return bisect_left(self.tokens, position, key=lambda token: token[0])

    def after(self, position, word):
        """The identifier that follows the keyword `word`, at or after a position."""
        index = self.token_at(position)
        while self.tokens[index][1] != word:
            index += 1
        return self.tokens[index + 1][2]

    def last_before(self, position):
        return self.tokens[self.token_at(position) - 1][2]

    # Bindings and reads.

    def frame_of(self, scope):
        return next((frame for frame in reversed(self.frames) if frame.scope is scope), None)

    def bound(self, owner, name):
        frame = self.frame_of(owner)
        state = frame.state if frame else owner.exit
        return frozenset() if state is None else state.get(name, state[None])

    def assign(self, owner, name, found):
        frame = self.frame_of(owner)
        if frame and frame.state is not None:
            frame.state[name] = found
            for union in frame.raising:
                union[name] = union.get(name, union[None]) | found

    def look_up(self, name):
        owner = self.scope.owner_of(name)
        found = self.bound(owner, name)
        if owner.kind == "class" and UNBOUND in found:
            # A class body falls back to the globals, never to the function around it.
            found = found - {UNBOUND} | self.bound(self.module, name)
        return owner, found

    def read(self, site, text, node):
        name = mangled(normalize("NFKC", text), self.scope.klass)
        site.owner, found = self.look_up(name)
        if not (site.quoted or (self.annotating and self.lazy)):  # `symtable` keeps those apart
            self.scope.seen[name] = site.owner
        site.kind, site.name, site.scope, site.node, site.reads = "name", name, self.scope, node, True
        site.reach |= found
        return found

    def bind(self, site, text, kind, node, source=None):
        scope = self.scope
        while scope.kind == "comprehension" and isinstance(node, ast.NamedExpr):
            scope = scope.parent
        name = mangled(normalize("NFKC", text), scope.klass)
        owner = scope.owner_of(name)
        scope.seen[name] = owner
        if not site.binding:
            site.binding = Binding(kind, name, owner, site, node, source)
            site.binding.floating = not self.frame_of(owner)
            owner.bindings[name].append(site.binding)
        site.kind = site.kind or "name"
        site.name, site.scope, site.owner = name, scope, owner
        site.node = site.node or node
        if kind != "note":  # An annotation without a value binds nothing.
            self.assign(owner, name, frozenset({site.binding}))
        return site.binding

    # Statements, in the order in which Python runs them.

    def block(self, statements):
        for statement in statements:
            self.visit(statement)

    @property
    def state(self):
        return self.frames[-1].state

    @state.setter
    def state(self, state):
        self.frames[-1].state = state

    def later(self, action):
        self.queue.append((self.scope, action))

    def visit_FunctionDef(self, node):
        site = self.after(self.start(node), "def")
        extends = set()
        for decorator in node.decorator_list:
            self.visit(decorator)
            if isinstance(decorator, ast.Attribute) and decorator.attr in ("setter", "getter", "deleter"):
                if last_name(decorator.value) == node.name:
                    extends |= self.bound(self.scope.owner_of(mangled(node.name, self.scope.klass)), node.name)
        self.defaults(node.args)
        self.open_type_parameters(node)
        for arg in parameters(node.args):
            self.annotation(arg.annotation)
        self.annotation(node.returns)
        scope = self.function_scope(node, node.name)
        self.close_type_parameters(node)
        name = mangled(normalize("NFKC", node.name), self.scope.klass)
        previous = self.bound(self.scope.owner_of(name), name)
        extends |= {item for item in previous if isinstance(item, Binding) and self.is_overload(item.node)}
        binding = self.bind(site, node.name, "definition", node)
        binding.extends = frozenset(item for item in extends if isinstance(item, Binding) and item is not binding)
        self.functions[node.lineno] = scope

    visit_AsyncFunctionDef = visit_FunctionDef

    @staticmethod
    def is_overload(node):
        return any(last_name(decorator) == "overload" for decorator in getattr(node, "decorator_list", []))

    def visit_Lambda(self, node):
        self.defaults(node.args)
        self.function_scope(node, "lambda")

    def defaults(self, args):
        for value in [*args.defaults, *filter(None, args.kw_defaults)]:
            self.visit(value)

    def function_scope(self, node, name):
        known = next((child for child in self.scope.children if child.node is node and child.kind == "function"), None)
        if known:
            return known
        scope = Scope("function", node, self.scope, name)
        body = node.body if isinstance(node.body, list) else [node.body]
        binders = Binders(scope)
        for statement in body:
            binders.visit(statement)
        for arg in parameters(node.args):
            binders.add(arg.arg)
        self.later(lambda: self.run_function(scope, node.args, body))
        return scope

    def run_function(self, scope, args, body):
        self.scope = scope
        frame = Frame(scope)
        self.frames = [frame]
        for arg in parameters(args):
            self.bind(self.starts[self.start(arg)], arg.arg, "parameter", arg)
        self.block(body)
        scope.exit = joined(*frame.ends, frame.state)

    def visit_ClassDef(self, node):
        site = self.after(self.start(node), "class")
        for decorator in node.decorator_list:
            self.visit(decorator)
        self.open_type_parameters(node)
        for base in node.bases:
            self.visit(base)
        self.keywords(node)
        outer = self.scope
        scope = next((child for child in outer.children if child.node is node and child.kind == "class"), None)
        if not scope:
            scope = Scope("class", node, outer, node.name)
            scope.klass = node.name
            binders = Binders(scope)
            for statement in node.body:
                binders.visit(statement)
            self.classes[node.lineno] = ClassFacts(node, site, scope)
        self.scope = scope
        self.frames.append(Frame(scope))
        self.block(node.body)
        scope.exit = self.frames.pop().state
        self.scope = outer
        self.close_type_parameters(node)
        self.bind(site, node.name, "class", node)

    def open_type_parameters(self, node):
        if not node.type_params:
            return
        known = [child for child in self.scope.children if child.node is node and child.kind == "type-parameters"]
        scope = known[0] if known else Scope("type-parameters", node, self.scope, last_name(node.name) or node.name)
        self.scope = scope
        self.frames.append(Frame(scope))
        for param in node.type_params:
            scope.names.add(mangled(param.name, scope.klass))
        for param in node.type_params:
            site = self.tokens[self.token_at(self.start(param))][2]
            self.bind(site, param.name, "type-parameter", param)
            for part in (getattr(param, "bound", None), getattr(param, "default_value", None)):
                if part:
                    self.later(lambda part=part: self.annotate(part))

    def close_type_parameters(self, node):
        if node.type_params:
            self.scope.exit = self.frames.pop().state
            self.scope = self.scope.parent

    def visit_TypeAlias(self, node):
        self.open_type_parameters(node)
        self.later(lambda: self.annotate(node.value))
        self.close_type_parameters(node)
        self.bind(self.starts[self.start(node.name)], node.name.id, "type", node)

    def visit_Assign(self, node):
        self.visit(node.value)
        for target in node.targets:
            self.visit(target)
            if isinstance(target, ast.Name):
                self.site_of(target).binding.value = node.value

    def visit_AnnAssign(self, node):
        self.annotation(node.annotation)
        if node.value:
            aliased = last_name(node.annotation) == "TypeAlias"
            (self.annotate if aliased else self.visit)(node.value)
        if isinstance(node.target, ast.Name) and not node.value:
            site = self.starts[self.start(node.target)]
            if node.simple:
                self.bind(site, node.target.id, "note", node)
            else:
                self.read(site, node.target.id, node.target)
        else:
            self.visit(node.target)

    def visit_AugAssign(self, node):
        if isinstance(node.target, ast.Name):
            self.read(self.starts[self.start(node.target)], node.target.id, node.target)
        self.visit(node.value)
        self.visit(node.target)

    def visit_NamedExpr(self, node):
        self.visit(node.value)
        self.bind(self.starts[self.start(node.target)], node.target.id, "write", node)

    def visit_Name(self, node):
        site = self.starts[self.start(node)]
        if isinstance(node.ctx, ast.Store):
            self.bind(site, node.id, "write", node)
            return
        self.read(site, node.id, node)
        if isinstance(node.ctx, ast.Del):
            self.assign(site.owner, site.name, frozenset({UNBOUND}))

    def visit_Return(self, node):
        self.generic_visit(node)
        self.frames[-1].ends.append(self.state)
        self.state = None

    def visit_Raise(self, node):
        self.generic_visit(node)
        self.state = None

    def visit_Break(self, node):
        self.frames[-1].loops[-1][0].append(self.state)
        self.state = None

    def visit_Continue(self, node):
        self.frames[-1].loops[-1][1].append(self.state)
        self.state = None

    def visit_If(self, node):
        self.visit(node.test)
        before = copied(self.state)
        self.block(node.body)
        after, self.state = self.state, before
        self.block(node.orelse)
        self.state = joined(after, self.state)

    def visit_For(self, node):
        self.visit(node.iter)
        self.loop(node, lambda: self.visit(node.target), endless=False)

    visit_AsyncFor = visit_For

    def visit_While(self, node):
        endless = isinstance(node.test, ast.Constant) and bool(node.test.value)
        self.loop(node, lambda: self.visit(node.test), endless)

    def loop(self, node, head, endless):
        # Two rounds are enough: what the first one binds can reach every read of the second.
        entry = copied(self.state)
        breaks = []
        for _ in range(2):
            self.state = copied(entry)
            continues = []
            self.frames[-1].loops.append((breaks, continues))
            head()
            self.block(node.body)
            self.frames[-1].loops.pop()
            entry = joined(entry, self.state, *continues)
        self.state = None if endless else copied(entry)
        self.block(node.orelse)
        self.state = joined(self.state, *breaks)

    def visit_Try(self, node):
        frame = self.frames[-1]
        anywhere = copied(frame.state) or {None: frozenset()}
        inside = dict(anywhere)
        frame.raising.append(anywhere)
        frame.raising.append(inside)
        self.block(node.body)
        frame.raising.pop()
        self.block(node.orelse)
        ends = [frame.state]
        for handler in node.handlers:
            frame.state = dict(inside)
            if handler.type:
                self.visit(handler.type)
            if handler.name:
                site = self.after(self.end(handler.type), "as")
                self.bind(site, handler.name, "write", handler)
            self.block(handler.body)
            if handler.name:
                self.assign(site.owner, site.name, frozenset({UNBOUND}))
            ends.append(frame.state)
        frame.raising.pop()
        frame.state = joined(*ends)
        if node.finalbody:
            normal = copied(frame.state)
            frame.state = joined(anywhere, frame.state)
            self.block(node.finalbody)
            frame.state = normal
            if normal is not None:
                self.block(node.finalbody)

    visit_TryStar = visit_Try

    def visit_With(self, node):
        for item in node.items:
            self.visit(item.context_expr)
            if item.optional_vars:
                self.visit(item.optional_vars)
        # `suppress` is the one common context manager that continues after an error in its body.
        calls = [item.context_expr.func for item in node.items if isinstance(item.context_expr, ast.Call)]
        if any(last_name(call) == "suppress" for call in calls) and self.state is not None:
            union = dict(self.state)
            self.frames[-1].raising.append(union)
            self.block(node.body)
            self.frames[-1].raising.pop()
            self.state = joined(self.state, union)
        else:
            self.block(node.body)

    visit_AsyncWith = visit_With

    def visit_Match(self, node):
        self.visit(node.subject)
        before, ends = self.state, []
        for case in node.cases:
            self.state = copied(before)
            self.visit(case.pattern)
            if case.guard:
                self.visit(case.guard)
            self.block(case.body)
            ends.append(self.state)
            pattern = case.pattern
            if isinstance(pattern, ast.MatchAs) and not pattern.pattern and not case.guard:
                before = None
        self.state = joined(before, *ends)

    def visit_MatchAs(self, node):
        if node.pattern:
            self.visit(node.pattern)
        if node.name:
            self.bind(self.ends[self.end(node)], node.name, "write", node)

    def visit_MatchStar(self, node):
        if node.name:
            self.bind(self.ends[self.end(node)], node.name, "write", node)

    def visit_MatchMapping(self, node):
        self.generic_visit(node)
        if node.rest:
            self.bind(self.last_before(self.end(node)), node.rest, "write", node)

    def visit_MatchClass(self, node):
        self.visit(node.cls)
        for pattern in node.patterns:
            self.visit(pattern)
        for key, pattern in zip(node.kwd_attrs, node.kwd_patterns):
            site = self.last_before(self.start(pattern))
            site.kind, site.name, site.node, site.scope = "pattern", key, node, self.scope
            self.visit(pattern)

    def visit_MatchOr(self, node):
        before, ends = self.state, []
        for pattern in node.patterns:
            self.state = copied(before)
            self.visit(pattern)
            ends.append(self.state)
        self.state = joined(*ends)

    def visit_Global(self, node):
        index = self.token_at(self.start(node)) + 1
        for offset, text in enumerate(node.names):
            self.read(self.tokens[index + offset][2], text, node)

    visit_Nonlocal = visit_Global

    def visit_Import(self, node):
        for alias in node.names:
            parts = alias.name.split(".")
            index = self.token_at(self.start(alias))
            sites = [self.tokens[index + offset][2] for offset in range(len(parts))]
            for offset, site in enumerate(sites):
                site.kind, site.path, site.scope = "module", (0, parts[: offset + 1]), self.scope
            self.load(0, parts, alias)
            if alias.asname:
                site = self.tokens[index + len(parts) + 1][2]
                self.bind(site, alias.asname, "import", alias, ("module", 0, parts))
            else:
                self.bind(sites[0], parts[0], "import", alias, ("module", 0, parts[:1]))

    def visit_ImportFrom(self, node):
        parts = node.module.split(".") if node.module else []
        index = self.token_at(self.start(node)) + 1
        for offset in range(len(parts)):
            site = self.tokens[index + offset][2]
            site.kind, site.path, site.scope = "module", (node.level, parts[: offset + 1]), self.scope
        self.load(node.level, parts, node)
        for alias in node.names:
            if alias.name == "*":
                self.star((node.level, parts))
                continue
            self.loads.append((node.level, [*parts, alias.name]))
            index = self.token_at(self.start(alias))
            site = self.tokens[index][2]
            site.kind, site.name, site.path, site.scope = "imported", alias.name, (node.level, parts), self.scope
            source = ("member", node.level, parts, normalize("NFKC", alias.name))
            if alias.asname:
                self.bind(self.tokens[index + 2][2], alias.asname, "import", alias, source)
            else:
                self.bind(site, alias.name, "import", alias, source)

    def load(self, level, parts, node):
        self.loads.append((level, parts))
        folder, _, name = self.file.rpartition("/")
        own = [folder.rpartition("/")[2]]
        child = parts[:1] if level == 1 else parts[1:2] if not level and parts[:1] == own else []
        if child and name.startswith("__init__."):
            known = self.children.get(child[0])
            if not known:
                known = self.children[child[0]] = node, Child((1, child))
            if known[0] is node:  # Only the first import of a submodule sets the name.
                self.assign(self.module, child[0], frozenset({known[1]}))

    def star(self, path):
        self.stars.add(path[0] * "." + ".".join(path[1]))
        frame = self.frames[-1]
        if frame.state is None:
            return
        frame.state = {name: frozenset({Star(path, found)}) for name, found in frame.state.items()}
        for union in frame.raising:
            for name in union.keys() | frame.state.keys():
                union[name] = union.get(name, union[None]) | frame.state.get(name, frame.state[None])

    # Expressions. Other node types only visit their children.

    def visit_Attribute(self, node):
        self.visit(node.value)
        site = self.ends[self.end(node)]
        name = mangled(normalize("NFKC", node.attr), self.scope.klass)
        site.kind, site.name, site.node, site.scope = "attribute", name, node, self.scope

    def visit_Call(self, node):
        annotating, self.annotating = self.annotating, False
        callee = last_name(node.func)
        self.visit(node.func)
        for index, arg in enumerate(node.args):
            typed = (callee == "cast" and index == 0) or (callee == "TypeVar" and index > 0)
            (self.annotate if typed else self.visit)(arg)
        self.keywords(node, typed={"bound"} if callee == "TypeVar" else ())
        is_lookup = callee in STRING_LOOKUPS and isinstance(node.func, ast.Name) and len(node.args) > 1
        if is_lookup or callee in STRING_GETTERS:
            self.lookups.append(node)
        self.annotating = annotating

    def keywords(self, node, typed=()):
        for item in node.keywords:
            if item.arg:
                site = self.starts[self.start(item)]
                site.kind, site.name, site.node, site.scope = "keyword", normalize("NFKC", item.arg), node, self.scope
            (self.annotate if item.arg in typed else self.visit)(item.value)

    def comprehension(self, node):
        first = node.generators[0]
        self.visit(first.iter)
        outer = self.scope
        scope = next((child for child in outer.children if child.node is node), None)
        if not scope:
            scope = Scope("comprehension", node, outer, type(node).__name__)
            for part in ast.walk(ast.Tuple([item.target for item in node.generators], ast.Store())):
                if isinstance(part, ast.Name) and isinstance(part.ctx, ast.Store):
                    scope.names.add(mangled(part.id, scope.klass))
        self.scope = scope
        self.frames.append(Frame(scope))
        for item in node.generators:
            if item is not first:
                self.visit(item.iter)
            self.visit(item.target)
            for test in item.ifs:
                self.visit(test)
        for part in [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]:
            self.visit(part)
        scope.exit = self.frames.pop().state
        self.scope = outer

    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = comprehension

    def visit_BoolOp(self, node):
        self.visit(node.values[0])
        for value in node.values[1:]:
            self.maybe(value)

    def visit_IfExp(self, node):
        self.visit(node.test)
        self.maybe(node.body)
        self.maybe(node.orelse)

    def maybe(self, node):
        before = copied(self.state) if self.branches and self.frames else None
        self.visit(node)
        if before is not None:
            self.state = joined(before, self.state)

    def visit_Subscript(self, node):
        form = last_name(node.value) if self.annotating else None
        self.visit(node.value)
        if form == "Literal":
            self.plainly(node.slice)
        elif form == "Annotated" and isinstance(node.slice, ast.Tuple):
            self.visit(node.slice.elts[0])
            for part in node.slice.elts[1:]:
                self.plainly(part)
        else:
            self.visit(node.slice)

    def plainly(self, node):
        annotating, self.annotating = self.annotating, False
        self.visit(node)
        self.annotating = annotating

    def visit_Constant(self, node):
        if not isinstance(node.value, str) or id(node) in self.docstrings:
            return
        if self.annotating:
            self.quoted(node)
        elif id(node) not in self.queued:
            self.queued.add(id(node))
            self.strings.append(node)

    # Annotations. A quoted one, or any one under `from __future__ import annotations`, sees every name of its scope.

    def annotation(self, node):
        if node and self.lazy:
            if id(node) not in self.queued:
                self.queued.add(id(node))
                self.later(lambda: self.annotate(node))
        elif node:
            self.annotate(node)

    def annotate(self, node):
        annotating, self.annotating = self.annotating, True
        self.visit(node)
        self.annotating = annotating

    def text_of(self, node):
        """A string as it stands in the source: its line, the column after the opening quote, and the text."""
        line, start = self.start(node)
        raw = self.lines[line - 1][start : self.end(node)[1]]
        opening = OPENING.match(raw)
        text = raw[opening.end() : -len(opening[1])]
        # The names in escapes, joined strings or several lines have no place of their own.
        return (line, start + opening.end(), text) if line == node.end_lineno and text == node.value else None

    def quoted(self, node):
        text = self.text_of(node)
        if id(node) in self.queued or not text:
            return
        self.queued.add(id(node))
        line, start, content = text
        base = start + len(content) - len(content.lstrip())
        content = content.strip()
        try:
            tree = ast.parse(content, mode="eval").body
        except SyntaxError:
            return
        offset = len(self.lines[line - 1][:base].encode())
        for part in ast.walk(tree):
            if hasattr(part, "lineno"):
                part.lineno = part.end_lineno = line
                part.col_offset += offset
                part.end_col_offset += offset
        for token in tokenize.generate_tokens(io.StringIO(content).readline):
            if token.type == tokenize.NAME and not keyword.iskeyword(token.string):
                self.add_site(line, base + token.start[1], token.string, quoted=True)
        self.later(lambda: self.annotate(tree))

    # Attributes that methods create.

    def site_of(self, node):
        """The identifier that a name or attribute expression ends with."""
        if isinstance(node, ast.Name):
            return self.starts[self.start(node)]
        return self.ends[self.end(node)] if isinstance(node, ast.Attribute) else None

    def receiver_class(self, node):
        """The class whose instance (or class object) `node` is, if it is the first parameter of a method."""
        if not isinstance(node, ast.Name):
            return None, False
        reach = [item for item in self.site_of(node).reach if item != UNBOUND]
        if len(reach) != 1 or not isinstance(reach[0], Binding) or reach[0].kind != "parameter":
            return None, False
        parameter, function = reach[0], reach[0].scope
        if parameter.node.annotation:
            return None, False
        args = function.node.args
        first = [*args.posonlyargs, *args.args][:1]
        owner = function.parent
        if owner.kind == "type-parameters":
            owner = owner.parent
        is_method = owner.kind == "class" and isinstance(function.node, FUNCTIONS) and first == [parameter.node]
        if not is_method or len(function.bindings[parameter.name]) != 1:
            return None, False
        decorators = {last_name(decorator) for decorator in function.node.decorator_list}
        if "staticmethod" in decorators or function.node.name == "__new__":
            return None, False
        shared = "classmethod" in decorators or function.node.name in ("__init_subclass__", "__class_getitem__")
        return self.classes[owner.node.lineno], shared

    def attach_writes(self):
        for site in self.sites:
            if site.kind == "attribute" and isinstance(site.node.ctx, ast.Store):
                facts, shared = self.receiver_class(site.node.value)
                if facts:
                    (facts.shared if shared else facts.writes)[site.name].append(site)


def scope_conflicts(analysis):
    """Where the Python compiler puts a name in another scope than this module does."""
    conflicts = []
    comprehensions = {"ListComp": "listcomp", "SetComp": "setcomp", "DictComp": "dictcomp", "GeneratorExp": "genexpr"}

    def tables(table):
        for child in table.get_children():
            if str(child.get_type()) in ("function", "class"):
                yield child
            else:
                yield from tables(child)

    def compare(scope, table):
        for name, owner in scope.seen.items():
            symbol = table.lookup(name) if name in table.get_identifiers() else None
            mine = "local" if owner is scope else "global" if owner.kind == "module" else "free"
            if not symbol:
                theirs = "missing"
            elif symbol.is_free():
                theirs = "free"
            else:
                theirs = "global" if symbol.is_global() else "local"
            if mine != theirs:
                conflicts.append((analysis.file, scope.name, scope.node.lineno, name, mine, theirs))
        match(scope, table)

    def match(scope, table):
        groups = defaultdict(list)
        for child in tables(table):
            groups[str(child.get_type()), child.get_name(), child.get_lineno()].append(child)

        def pair(scope):
            for child in scope.children:
                kind = "class" if child.kind == "class" else "function"
                group = groups[kind, comprehensions.get(child.name, child.name), getattr(child.node, "lineno", 0)]
                if group and child.kind != "type-parameters":
                    compare(child, group.pop(0))
                elif child.kind in ("type-parameters", "comprehension"):
                    pair(child)  # The compiler merges most comprehensions into the scope around them.
                else:
                    conflicts.append((analysis.file, child.name, child.node.lineno, "", "scope", "missing"))

        pair(scope)
        for key, rest in groups.items():
            conflicts.extend((analysis.file, key[1], key[2], "", "missing", "scope") for _ in rest)

    match(analysis.module, symtable.symtable(analysis.text, analysis.file, "exec"))
    return conflicts


def read_text(path):
    with open(path, "rb") as file:
        data = file.read()
    encoding, _ = tokenize.detect_encoding(io.BytesIO(data).readline)
    return data.decode(encoding).replace("\r\n", "\n")


if __name__ == "__main__":
    import sys

    totals = Counter()
    for name in sys.argv[1:]:
        analysis = Analysis(name, read_text(name))
        totals.update(site.kind for site in analysis.sites)
        for conflict in scope_conflicts(analysis):
            print(*conflict)
    print(dict(totals))
