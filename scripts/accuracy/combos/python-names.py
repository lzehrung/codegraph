"""Compares the tables of `python-library.mjs` with what this Python has, and names whatever only one side has."""

import ast
import builtins
import collections
import copy
import copyreg
import dataclasses
import functools
import importlib
import inspect
import json
import pickle
import re
import sys
import types

# Whoever writes a special method finds its name in one of these.
ASKING = [copy, copyreg, dataclasses, functools, inspect, pickle]

# Only the C code of `object.__reduce_ex__` asks for these.
ASKED_IN_C = {"__getnewargs__", "__getnewargs_ex__"}

# They say something about a class, and nothing of what one of its values holds.
OF_CLASSES = {
    "__abstractmethods__",
    "__class_getitem__",
    "__dict__",
    "__firstlineno__",
    "__module__",
    "__slots__",
    "__static_attributes__",
    "__weakref__",
}


def is_error(value):
    return isinstance(value, type) and issubclass(value, BaseException)


def methods(kind):
    found = set(dir((getattr(builtins, kind, None) or getattr(collections, kind))())) - set(dir(object)) - OF_CLASSES
    return {name for name in found if not name.startswith("_") or name.startswith("__")}


def functions(module):
    if module != "builtins" and hasattr(sys.modules.get(module), "__all__"):
        return set(sys.modules[module].__all__)
    loaded = importlib.import_module(module)
    named = {name for name in dir(loaded) if not name.startswith("_") and callable(getattr(loaded, name))}
    return {name for name in named if module != "builtins" or not is_error(getattr(loaded, name))}


def special():
    found = {name for has in (object, type, special, types) for name in dir(has)}
    found.update(ASKED_IN_C, *(re.findall(r"\b__[a-z_0-9]+__\b", inspect.getsource(module)) for module in ASKING))
    return {name for name in found if name.startswith("__") and name.endswith("__")}

def literal_form(source):
    node = ast.parse(source, mode="eval").body
    if isinstance(node, ast.Constant):
        return f"Constant.{type(node.value).__name__}"
    return type(node).__name__


def method_form(lines, read):
    tree = ast.parse("\n".join([*lines, read]))
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    for node, use in parents.items():
        if not isinstance(node, ast.Attribute) or node.attr != "check":
            continue
        if isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Name) and node.value.func.id == "super":
            return "own class alias" if any(
                isinstance(n, ast.Assign) and isinstance(n.value, ast.Name) and n.value.id == "check"
                for n in ast.walk(tree)
            ) else "super receiver"
        if isinstance(node.value, ast.Name) and node.value.id == "a":
            return "instance callback"
        if not isinstance(node.value, ast.Name) or node.value.id != "A":
            continue
        if isinstance(use, ast.Assign) and use.value is node:
            if isinstance(parents.get(use), ast.ClassDef):
                return "class binding"
            return "attribute binding" if isinstance(use.targets[0], ast.Attribute) else "variable binding"
        if isinstance(use, ast.Call):
            if use.func is not node:
                return "argument binding" if isinstance(use.func, ast.Name) and use.func.id == "MethodType" else "argument callback"
            first = use.args[0]
            if isinstance(first, ast.Name):
                return "base receiver"
            return "own receiver" if isinstance(first, ast.Call) and isinstance(first.func, ast.Name) and first.func.id == "A" else "explicit receiver"
    return None


def written_errors(written):
    # Constants share one AST node; use Python's actual constant value types rather than string prefixes.
    consts = {literal_form(source) for source in ("0", "0.0", "0j", "''", "b''", "False", "None", "...")}
    literals = consts | {kind.__name__ for kind in ast.expr.__subclasses__()
                         if kind.__name__.endswith("Comp") or kind in
                         (ast.GeneratorExp, ast.JoinedStr, ast.List, ast.Tuple, ast.Dict, ast.Set, ast.Lambda)}
    found = {literal_form(source) for source in written["literals"].values()}
    errors = [f"missing literal AST form {kind}" for kind in sorted(literals - found)]
    errors += [f"{kind} is not {literal_form(source)}" for kind, source in written["literals"].items()
               if kind != literal_form(source)]
    errors += [f"{kind} is not {method_form(*source)}" for kind, source in written["methods"].items()
               if kind != method_form(*source)]
    return errors



listed = json.load(sys.stdin)
sides = [(kind, set(names), methods(kind)) for kind, names in listed["kinds"].items()]
sides += [(module, set(names), functions(module)) for module, names in listed["modules"].items()]
sides.append(("ast.operator", set(listed["operators"]), {each.__name__ for each in ast.operator.__subclasses__()}))
sides.append(("special", set(listed["special"]), special()))
wrong = [f"{side}.{name} is not listed" for side, names, has in sides for name in sorted(has - names)]
wrong += [f"{side}.{name} is unknown to Python {sys.version_info.major}.{sys.version_info.minor}"
          for side, names, has in sides for name in sorted(names - has)]
wrong.extend(written_errors(listed["written"]))
sys.exit("\n".join(wrong) or None)
