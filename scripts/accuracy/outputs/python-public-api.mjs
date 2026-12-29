#!/usr/bin/env node
// Compare API listings to the installed Python's star imports. Only use the interpreter's own library.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [dist, scratch, ...extra] = process.argv.slice(2);
if (!dist || !scratch || extra.length) throw new Error("Usage: python-public-api.mjs <dist> <scratch-directory>");
const root = path.resolve(scratch, "stdlib");
const run = (script, args) => {
  const child = spawnSync("python3", ["-I", "-S", "-B", "-c", script, ...args], {
    cwd: scratch,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 90_000,
    windowsHide: true,
  });
  if (child.status !== 0) throw child.error ?? new Error(child.stderr);
  return JSON.parse(child.stdout);
};
fs.mkdirSync(scratch, { recursive: true });
const installed = run("import json, sysconfig; print(json.dumps(sysconfig.get_path('stdlib')))", []);
// Skip installers, demos, GUI tools, tests, and site-packages. The runtime probe below is narrower still.
const omitted = new Set([
  "__pycache__",
  "antigravity.py",
  "ensurepip",
  "idlelib",
  "lib2to3",
  "site-packages",
  "test",
  "tests",
  "this.py",
  "tkinter",
  "turtledemo",
  "venv",
]);
if (!fs.existsSync(root)) {
  fs.cpSync(installed, root, {
    recursive: true,
    filter: (file) => {
      if (file === installed) return true;
      if (omitted.has(path.basename(file))) return false;
      const info = fs.lstatSync(file);
      return info.isDirectory() || (info.isFile() && file.endsWith(".py"));
    },
  });
}
const oraclePath = path.join(scratch, "python-exports-isolated.json");
if (!fs.existsSync(oraclePath)) {
  // These packages only define facilities at import; executable entry points are excluded.
  const oracle = run(
    `import json, pathlib, subprocess, sys
root = pathlib.Path(sys.argv[1])
packages = set("asyncio collections concurrent ctypes email encodings html http importlib json logging multiprocessing re tomllib unittest urllib wsgiref xml xmlrpc zipfile".split())
modules = set("argparse ast base64 calendar cmath codecs contextlib contextvars copy csv dataclasses datetime decimal difflib enum fractions functools glob gzip heapq inspect io ipaddress itertools linecache math mimetypes numbers operator pathlib pickle platform pprint random reprlib secrets selectors shlex statistics string struct textwrap threading traceback types typing uuid warnings weakref".split())
answers = {}
skipped = {}
probe = """
import sys
namespace = {}
try:
    exec('from ' + sys.argv[1] + ' import *', namespace)
except (Exception, SystemExit) as error:
    result = {'error': type(error).__name__}
else:
    result = {'names': sorted(name for name in namespace if name != '__builtins__')}
import json
print(json.dumps(result))
"""
for file in sorted(root.rglob('*.py')):
    relative = file.relative_to(root)
    if file.name == '__main__.py':
        continue
    if len(relative.parts) == 1 and file.stem not in modules:
        continue
    if len(relative.parts) > 1 and relative.parts[0] not in packages:
        continue
    name = '.'.join(relative.with_suffix('').parts).removesuffix('.__init__')
    if not all(part.isidentifier() for part in name.split('.')):
        continue
    run = subprocess.run([sys.executable, '-I', '-S', '-B', '-c', probe, name],
                         capture_output=True, text=True, timeout=5, check=True)
    result = json.loads(run.stdout)
    if 'error' in result:
        skipped[name] = result['error']
    else:
        answers[relative.as_posix()] = result['names']
print(json.dumps({'version': sys.version.split()[0], 'answers': answers, 'skipped': skipped}))`,
    [root],
  );
  fs.writeFileSync(oraclePath, `${JSON.stringify(oracle, null, 2)}\n`);
}
const { version, answers, skipped } = JSON.parse(fs.readFileSync(oraclePath, "utf8"));
if (Object.keys(answers).length < 150) throw new Error("Expected at least 150 importable standard library modules");
const api = await import(pathToFileURL(path.resolve(dist, "index.js")).href);
const index = await api.buildProjectIndex(root, { cache: "off", logLevel: "silent", threads: 2 });
const relative = (file) => path.relative(root, file).replaceAll("\\", "/");
const reports = new Map(api.getApiSurface(index).map((row) => [relative(row.file), row]));
const modules = new Map([...index.byFile.values()].map((mod) => [relative(mod.file), mod]));
function publicNames(file, seen) {
  if (seen.has(file)) return new Set();
  seen.add(file);
  const report = reports.get(file);
  const names = new Set();
  const listed = report?.starNames ?? modules.get(file)?.pythonStarNames;
  for (const entry of report?.exports ?? []) {
    if (entry.kind !== "exportStar") {
      names.add(entry.exportedAs);
      continue;
    }
    for (const name of publicNames(relative(entry.target.file), seen)) {
      if (Array.isArray(listed) ? listed.includes(name) : !name.startsWith("_")) names.add(name);
    }
  }
  seen.delete(file);
  return names;
}
const summary = {
  version,
  modules: Object.keys(answers).length,
  skipped: Object.keys(skipped).length,
  right: 0,
  missing: 0,
  extra: 0,
  completeDifferent: 0,
  completeMissing: 0,
};
const diffs = [];
for (const [file, expected] of Object.entries(answers)) {
  const actual = publicNames(file, new Set());
  const truth = new Set(expected);
  const missing = expected.filter((name) => !actual.has(name));
  const extraNames = [...actual].filter((name) => !truth.has(name)).sort();
  const partial = reports.get(file)?.coverage === "partial";
  summary.right += expected.length - missing.length;
  summary.missing += missing.length;
  summary.extra += extraNames.length;
  if (!missing.length && !extraNames.length) continue;
  if (!partial) {
    summary.completeDifferent++;
    summary.completeMissing += missing.length;
  }
  diffs.push({ file, partial, missing, extra: extraNames });
}
console.log(JSON.stringify({ summary, diffs, skipped }, null, 2));
