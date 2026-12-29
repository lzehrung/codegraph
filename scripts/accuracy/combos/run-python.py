"""Runs many small programs one after the other in this process, each from files of its own, and says what each one prints.

It takes them as JSON from its input, and says nothing of a program that stops with a mistake. Only for programs that this
repository makes.
"""

import contextlib
import io
import json
import os
import runpy
import sys
import tempfile

sys.dont_write_bytecode = True


def run(root, program):
    # The engine never sees what stands outside of the project.
    for file, content in {**program["files"], **program.get("outside", {})}.items():
        path = os.path.join(root, file)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf8", newline="\n") as out:
            out.write(content)
    known, printed = set(sys.modules), io.StringIO()
    sys.path.insert(0, root)
    try:
        with contextlib.redirect_stdout(printed):
            runpy.run_path(os.path.join(root, program["entry"]), run_name="__main__")
        return printed.getvalue()
    except Exception:
        return None
    finally:
        sys.path.remove(root)
        for name in set(sys.modules) - known:
            if (getattr(sys.modules[name], "__file__", None) or "").startswith(root):
                del sys.modules[name]
        sys.path_importer_cache.clear()


with tempfile.TemporaryDirectory() as directory:
    programs = json.load(sys.stdin)
    print(json.dumps([run(os.path.join(directory, str(at)), program) for at, program in enumerate(programs)]))
