"""Evidence for lexical bindings, not Python runtime dispatch or import resolution."""

import ast
from bisect import bisect_left
from collections import defaultdict
from functools import lru_cache
from io import StringIO
import json
from pathlib import Path, PurePosixPath
import sys
import tokenize
from unicodedata import normalize


class Scope:
    def __init__(self, kind, parent=None, type_params=()):
        self.kind = kind
        self.parent = parent
        self.module = parent.module if parent else self
        self.binders = set()
        self.globals = set()
        self.nonlocals = set()
        self.type_params = {param.name for param in type_params}

    def resolve(self, name, role):
        if name in self.type_params:
            return None
        if name in self.globals:
            return self.module, name
        nonlocal_name = name in self.nonlocals
        if not nonlocal_name and name in self.binders:
            # Class bodies have execution-order-dependent reads, not function-local lookup.
            if self.kind == "class" and role == "load":
                return None
            return self, name
        scope = self.parent
        while scope:
            if name in scope.type_params:
                return None
            if scope.kind == "class":
                if name == "__class__":
                    return None  # Implicit class cell in a method.
            elif not nonlocal_name and name in scope.globals:
                return self.module, name
            elif name in scope.binders and name not in scope.globals and name not in scope.nonlocals:
                if not nonlocal_name or scope.kind == "function":
                    return scope, name
            scope = scope.parent
        return None


class Statement:
    __slots__ = ("suite", "parent", "order", "kind", "target_reads")

    def __init__(self, node, suite, parent, order):
        self.suite = suite
        self.parent = parent
        self.order = order
        self.kind = type(node)
        self.target_reads = False

    def reaching_order(self, read_path, completes):
        current = self
        while (read := read_path.get(current.suite)) is None:
            current = current.parent
        if current.order < read.order:
            return current.order, completes and current is self
        if current is read:
            if current is self and (not completes or current.target_reads):
                return current.order, False  # A store may precede another target's evaluation.
            if current is not self and current.kind is not ast.If:
                return current.order, False  # Other clauses may execute before the read.
        # A completed store is not visible in its own statement (e.g. the RHS).
        # A later statement or the other branch of an if may reach a read on the next iteration.
        loop = current if current is read else current.parent
        while loop:
            if loop.kind in (ast.For, ast.AsyncFor, ast.While):
                return loop.order, False
            loop = loop.parent
        return None


class Analysis:
    def __init__(self, source, tree):
        self.lines = source.split("\n")
        self.tokens = [token for token in tokenize.generate_tokens(StringIO(source).readline)
                       if token.type == tokenize.NAME]
        self.token_starts = [token.start for token in self.tokens]
        self.occurrences = {}
        self.flow = {}
        self.statement = None
        self.statement_order = 0
        self.keywords = set()
        self.keyword_calls = {}
        self.direct_parameters = {}
        self.attributes = {}
        self.module_paths = set()
        self.module_imports = {}
        self.type_bindings = {}
        self.module_exec = False
        self.groups = defaultdict(dict)
        self.module = Scope("module")
        self.visit(tree, self.module)
        for scope, name, role in self.occurrences.values():
            if role != "load" and role != "directive" and name in scope.globals:
                self.module.binders.add(name)
        for site, (scope, name, role) in self.occurrences.items():
            if binding := scope.resolve(name, role):
                self.groups[binding][site] = role
                self.occurrences[site] = binding, role
            else:
                self.occurrences[site] = None, role

    def text_column(self, line, byte_offset):
        row = self.lines[line - 1]
        return byte_offset if row.isascii() else len(row.encode("utf-8")[:byte_offset].decode("utf-8"))

    def position(self, line, column):
        row = self.lines[line - 1]
        units = column if row.isascii() else len(row[:column].encode("utf-16-le")) // 2
        return line, units + 1

    def start(self, node):
        return self.position(node.lineno, self.text_column(node.lineno, node.col_offset))

    def name_tokens(self, node, before=None):
        start = node.lineno, self.text_column(node.lineno, node.col_offset)
        if before:
            end = before.lineno, self.text_column(before.lineno, before.col_offset)
        else:
            end = node.end_lineno, self.text_column(node.end_lineno, node.end_col_offset)
        for index in range(bisect_left(self.token_starts, start), bisect_left(self.token_starts, end)):
            yield self.tokens[index]

    def name_site(self, node, name, *, last=False, after=None):
        found = None
        previous = None
        for token in self.name_tokens(node):
            if (after is None or previous == after) and normalize("NFKC", token.string) == name:
                found = self.position(*token.start)
                if not last:
                    return found
            previous = token.string
        return found

    def record(self, scope, name, role, site, *, completes=False, execution=None):
        if role not in ("load", "directive"):
            scope.binders.add(name)
        if site:
            self.occurrences[site] = scope, name, role
            self.flow[site] = execution or scope, self.statement, completes

    def reaching_stores(self, origin, binding, role):
        if role != "load" or binding is None or binding[0].kind != "function":
            return None
        group = self.groups[binding]
        stores = [site for site, kind in group.items() if kind not in ("load", "directive")]
        if len(stores) < 2:
            return None
        scope, statement, _ = self.flow[origin]
        if scope is not binding[0]:
            return set(stores), None  # The cell's state at the read is unknown.
        read_path = {}
        while statement:
            read_path[statement.suite] = statement
            statement = statement.parent

        possible = set()
        orders = {}
        cutoff, latest = 0, None
        for site in stores:
            execution, statement, completes = self.flow[site]
            if execution is not scope:
                possible.add(site)  # A nonlocal write can happen through a call.
                continue
            reach = (0, True) if group[site] == "parameter" else statement.reaching_order(read_path, completes)
            if reach is None:
                continue
            order, dominates = reach
            if dominates and order >= cutoff:
                cutoff, latest = order, site
            orders[site] = order
        possible.update(site for site, order in orders.items() if order >= cutoff)
        return possible, latest if len(possible) == 1 else None

    def type_parameters(self, params):
        bindings = {}
        for param in params:
            site = self.name_site(param, param.name)
            if site:
                bindings[param.name] = site
                self.type_bindings[site] = site
        return bindings

    def visit_annotation(self, node, scope, parameters):
        if not parameters:
            self.visit(node, scope)
            return

        def mark(expression):
            if isinstance(expression, ast.Name) and expression.id in parameters:
                self.type_bindings[self.start(expression)] = parameters[expression.id]
            elif not isinstance(expression, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                for child in ast.iter_child_nodes(expression):
                    mark(child)

        mark(node)

    def arguments(self, args, outer, inner, type_parameters=None):
        optional = [arg for arg in (args.vararg, args.kwarg) if arg]
        for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, *optional]:
            self.record(inner, arg.arg, "parameter", self.start(arg))
            if arg.annotation:
                self.visit_annotation(arg.annotation, outer, type_parameters)
        for value in [*args.defaults, *args.kw_defaults]:
            if value is not None:
                self.visit(value, outer)

    def visit_suite(self, body, scope, *, new_scope=False):
        suite = object()
        previous = self.statement
        parent = None if new_scope else previous
        for node in body:
            self.statement_order += 1
            self.statement = Statement(node, suite, parent, self.statement_order)
            self.visit(node, scope)
        self.statement = previous

    def visit(self, node, scope, *, completes=False):
        if isinstance(node, ast.Name):
            role = "load" if isinstance(node.ctx, ast.Load) else "store"
            self.record(scope, node.id, role, self.start(node), completes=completes)
            return
        if completes and isinstance(node, (ast.Attribute, ast.Subscript)):
            self.statement.target_reads = True
        if completes and isinstance(node, (ast.Tuple, ast.List, ast.Starred)):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, ast.expr):
                    self.visit(child, scope, completes=True)
            return
        if isinstance(node, ast.NamedExpr):
            owner = scope
            while owner.kind == "comprehension":
                owner = owner.parent
            self.record(owner, node.target.id, "store", self.start(node.target), execution=scope)
            self.visit(node.value, scope)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for decorator in node.decorator_list:
                self.visit(decorator, scope)
            params = getattr(node, "type_params", ())
            parameters = self.type_parameters(params)
            if isinstance(node, ast.ClassDef):
                self.record(scope, node.name, "definition", self.name_site(node, node.name, after="class"),
                            completes=True)
                inner = Scope("class", scope, params)
                for expression in [*node.bases, *node.keywords]:
                    self.visit_annotation(expression, scope, parameters)
            else:
                site = self.name_site(node, node.name, after="def")
                self.record(scope, node.name, "definition", site, completes=True)
                if site and not node.decorator_list:
                    self.direct_parameters[site] = {
                        arg.arg: self.start(arg) for arg in [*node.args.args, *node.args.kwonlyargs]
                    }
                inner = Scope("function", scope, params)
                self.arguments(node.args, scope, inner, parameters)
                if node.returns:
                    self.visit_annotation(node.returns, scope, parameters)
            self.visit_suite(node.body, inner, new_scope=True)
            return
        if isinstance(node, ast.Lambda):
            inner = Scope("function", scope)
            self.arguments(node.args, scope, inner)
            self.visit(node.body, inner)
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            inner = Scope("comprehension", scope)
            for index, generator in enumerate(node.generators):
                self.visit(generator.iter, inner if index else scope)
                self.visit(generator.target, inner)
                for test in generator.ifs:
                    self.visit(test, inner)
            for expression in ([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]):
                self.visit(expression, inner)
            return
        if isinstance(node, (ast.Global, ast.Nonlocal)):
            names = scope.globals if isinstance(node, ast.Global) else scope.nonlocals
            names.update(node.names)
            for name in node.names:
                self.record(scope, name, "directive", self.name_site(node, name))
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            if isinstance(node, ast.ImportFrom):
                for token in self.name_tokens(node, before=node.names[0]):
                    if token.string not in ("from", "import"):
                        self.module_paths.add(self.position(*token.start))
            for alias in node.names:
                if alias.name == "*":
                    continue
                name = alias.asname or alias.name.split(".")[0]
                site = self.name_site(alias, name, after="as") if alias.asname else self.start(alias)
                self.record(scope, name, "import", site, completes=True)
                if isinstance(node, ast.Import) and site:
                    self.module_imports[site] = (alias.name, bool(alias.asname))
                    for token in self.name_tokens(alias):
                        if token.string == "as":
                            break
                        part = self.position(*token.start)
                        if part != site:
                            self.module_paths.add(part)
            return
        if isinstance(node, ast.ExceptHandler) and node.name:
            self.record(scope, node.name, "store", self.name_site(node, node.name, after="as"))
        if isinstance(node, (ast.MatchAs, ast.MatchStar)) and node.name:
            self.record(scope, node.name, "store", self.name_site(node, node.name, last=True))
        if isinstance(node, ast.MatchMapping) and node.rest:
            self.record(scope, node.rest, "store", self.name_site(node, node.rest, last=True))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if scope.kind == "module" and node.func.id == "exec":
                self.module_exec = True
            for keyword in node.keywords:
                if keyword.arg:
                    self.keyword_calls[self.start(keyword)] = (self.start(node.func), keyword.arg)
        if isinstance(node, ast.keyword) and node.arg:
            self.keywords.add(self.start(node))
        if isinstance(node, ast.Attribute):
            site = self.name_site(node, node.attr, last=True)
            if site:
                self.attributes[site] = node
        if hasattr(ast, "TypeAlias") and isinstance(node, ast.TypeAlias):
            self.visit(node.name, scope, completes=True)
            parameters = self.type_parameters(node.type_params)
            if parameters:
                self.visit_annotation(node.value, scope, parameters)
            return  # Other names in its value use a separate annotation scope.
        for field, value in ast.iter_fields(node):
            completes_store = (
                field in ("target", "targets")
                and isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign))
                and node.value is not None
            )
            if isinstance(value, ast.AST):
                self.visit(value, scope, completes=completes_store)
            elif isinstance(value, list) and value:
                if isinstance(value[0], ast.stmt):
                    self.visit_suite(value, scope)
                else:
                    for child in value:
                        if isinstance(child, ast.AST):
                            self.visit(child, scope, completes=completes_store)


def loc(file, site):
    return f"{file}:{site[0]}:{site[1]}"


def module_receiver(analysis, origin):
    node = analysis.attributes.get(origin)
    if not node or not isinstance(node.value, ast.Name) or analysis.module_exec:
        return None
    receiver, _ = analysis.occurrences.get(analysis.start(node.value), (None, None))
    group = analysis.groups.get(receiver, {})
    binders = [site for site, role in group.items() if role not in ("load", "directive")]
    if len(binders) != 1 or binders[0] not in analysis.module_imports:
        return None
    module, aliased = analysis.module_imports[binders[0]]
    first, _, suffix = module.partition(".")
    if not aliased and suffix and suffix.split(".")[0] == node.attr:
        return first, node.attr, True  # The direct import names this submodule.
    return module if aliased else first, node.attr, False


def module_member_verdict(analyze, site, module, name):
    candidate_file, *coords = site
    parts = tuple(module.split("."))
    module_file = (*parts[:-1], f"{parts[-1]}.py")
    package_file = (*parts, "__init__.py")
    file_parts = PurePosixPath(candidate_file).parts
    if file_parts[-len(module_file):] != module_file and file_parts[-len(package_file):] != package_file:
        return "unknown"
    candidate = analyze(candidate_file)
    if isinstance(candidate, str) or candidate.module_exec:
        return "unknown"
    group = candidate.groups.get((candidate.module, name), {})
    binders = [key for key, role in group.items() if role not in ("load", "directive")]
    position = tuple(coords)
    if position in binders:
        return "right"
    # A known module binding or a name always bound to a module import cannot point
    # to a same-named instance attribute or other nested declaration in that file.
    if len(binders) == 1 or (binders and all(key in candidate.module_imports for key in binders)):
        return "wrong"
    return "unknown"


def keyword_parameter(analysis, origin):
    call = analysis.keyword_calls.get(origin)
    if not call or analysis.module_exec:
        return None
    callee, label = call
    binding, _ = analysis.occurrences.get(callee, (None, None))
    group = analysis.groups.get(binding, {})
    binders = [site for site, role in group.items() if role not in ("load", "directive")]
    if len(binders) == 1:
        return analysis.direct_parameters.get(binders[0], {}).get(label)
    return None


def verdicts(query, analysis, analyze):
    file, *origin = query["origin"]
    origin = tuple(origin)
    binding, role = analysis.occurrences.get(origin, (None, None))
    type_binding = analysis.type_bindings.get(origin)
    formal = keyword_parameter(analysis, origin)
    module_path = origin in analysis.module_paths
    receiver = module_receiver(analysis, origin)
    attribute = origin in analysis.attributes
    if binding is None and not (type_binding or module_path or attribute or origin in analysis.keywords):
        return {"status": "unmapped", "reason": "No Python lexical binding at the target position."}
    group = analysis.groups.get(binding, {})
    read_stores = analysis.reaching_stores(origin, binding, role)
    scope = binding[0] if binding else None
    expected = {site for site, role in group.items() if role != "directive"}
    parameter = "parameter" in group.values()
    imported = "import" in group.values()
    local_variable = not (parameter or imported or "definition" in group.values())

    def judge(site):
        other_file, *coords = site
        coords = tuple(coords)
        if other_file != file:
            if scope and scope.kind in ("function", "comprehension") and local_variable:
                return "wrong"  # A different file cannot name this lexical local.
            source = analyze(other_file)
            if not isinstance(source, str):
                module_access = module_receiver(source, coords)
                if module_access and not module_access[2]:
                    return module_member_verdict(analyze, query["origin"], *module_access[:2])
            return "unknown"
        if not scope:
            return "unknown"
        if coords in analysis.type_bindings:
            return "wrong"  # Annotation-scope type parameters are not lexical value uses.
        if coords in expected:
            return "right"
        other, other_role = analysis.occurrences.get(coords, (None, None))
        if other and other != binding and other_role != "import" and not imported:
            return "wrong"
        if coords in analysis.keywords and not parameter and scope.kind != "class":
            return "wrong"
        if coords in analysis.attributes and scope.kind in ("function", "comprehension"):
            return "wrong"
        return "unknown"

    def sites(values):
        if values is None:
            return None
        correct, wrong = set(), set()
        present = set()
        for value in values:
            verdict = judge(value)
            current = loc(value[0], value[1:])
            if verdict == "right":
                correct.add(current)
            elif verdict == "wrong":
                wrong.add(current)
            if value[0] == file:
                present.add(tuple(value[1:]))
        return {"correct": sorted(correct), "wrong": sorted(wrong),
                "missing": sorted(loc(file, site) for site in expected - present)}

    def goto(value, stores=None):
        if not value:
            if stores is not None:
                return "withheld"
            return "missing" if scope or type_binding or formal or module_path or receiver else "unknown"
        site = value["site"]
        exact = type_binding or formal
        if exact:
            return "right" if site[0] == file and tuple(site[1:]) == exact else "wrong"
        if value.get("kind") not in (None, "module", "namespace"):
            if module_path or (receiver and receiver[2]):
                candidate = analyze(site[0])
                if not isinstance(candidate, str) and tuple(site[1:]) not in candidate.module_imports:
                    return "wrong"
            if receiver and not receiver[2]:
                member = module_member_verdict(analyze, site, *receiver[:2])
                if member != "unknown":
                    return member
        if site[0] != file:
            return "unknown"  # Site proof is about refs/edits, not the direction of goto below.
        verdict = judge(site)
        if verdict == "right":
            # A use is not a definition, even if it reads the correct binding.
            if group[tuple(site[1:])] == "load":
                return "wrong"
            if stores is not None:
                possible, proven = stores
                coords = tuple(site[1:])
                if coords == proven:
                    return "right"
                return "ambiguous" if coords in possible else "wrong"
            return "right"
        if verdict == "unknown" and origin in analysis.keywords and site[0] == file:
            candidate, _ = analysis.occurrences.get(tuple(site[1:]), (None, None))
            if candidate and candidate[0].kind in ("function", "comprehension"):
                if "parameter" not in analysis.groups[candidate].values():
                    return "wrong"
        return verdict

    def side(answer):
        return {"goto": goto(answer["goto"], read_stores) if "goto" in answer else "unknown",
                "refsTarget": goto(answer["refsTarget"]) if "refsTarget" in answer else "unknown",
                "renameTarget": goto(answer["renameTarget"]) if "renameTarget" in answer else "unknown",
                "refs": sites(answer["refs"]), "rename": sites(answer["rename"])}

    result = {"status": "ok", "base": side(query["base"]), "head": side(query["head"])}
    if attribute and not receiver:
        result["reason"] = "Python member receiver is not a proven module alias."
    return result


def main():
    root = Path(sys.argv[1]).resolve()

    @lru_cache(maxsize=None)
    def analyze(relative):
        file = (root / relative).resolve()
        if not file.is_relative_to(root):
            return "Source is outside the project."
        try:
            with tokenize.open(file) as handle:
                source = handle.read()
            return Analysis(source, ast.parse(source))
        except (OSError, SyntaxError, UnicodeError, tokenize.TokenError, RecursionError) as error:
            return f"Python source could not be analyzed: {type(error).__name__}."

    def evidence(query):
        analysis = analyze(query["origin"][0])
        if isinstance(analysis, str):
            return {"status": "unmapped", "reason": analysis}
        return verdicts(query, analysis, analyze)

    json.dump([evidence(query) for query in json.load(sys.stdin)], sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
