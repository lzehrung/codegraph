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


listed = json.load(sys.stdin)
sides = [(kind, set(names), methods(kind)) for kind, names in listed["kinds"].items()]
sides += [(module, set(names), functions(module)) for module, names in listed["modules"].items()]
sides.append(("ast.operator", set(listed["operators"]), {each.__name__ for each in ast.operator.__subclasses__()}))
sides.append(("special", set(listed["special"]), special()))
wrong = [f"{side}.{name} is not listed" for side, names, has in sides for name in sorted(has - names)]
wrong += [f"{side}.{name} is unknown to Python {sys.version_info.major}.{sys.version_info.minor}"
          for side, names, has in sides for name in sorted(names - has)]
sys.exit("\n".join(wrong) or None)
