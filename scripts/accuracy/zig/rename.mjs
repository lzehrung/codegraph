import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const key = (at) => at.join(":");
const falseSafe = (why, detail = {}) => ({ verdict: "falseSafe", why, ...detail });
const undecided = (why) => ({ verdict: "unknown", why });
const equivalent = { verdict: "equivalent" };

function invoke(zig, args, root) {
  const result = spawnSync(zig, args, {
    cwd: root,
    env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: "/work/zig-cache" },
    encoding: "utf8",
    timeout: 25_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (!Number.isInteger(result.status)) throw new Error(`Zig exited with ${result.signal}`);
  return result;
}

export function compileProject(project, root, zig, execute = false) {
  const errors = [];
  for (const file of project.roots) {
    const named = Object.entries(project.modules);
    const force = !execute && !project.run;
    // A suite is synthetic and never executes a corpus build/test script.
    // Reach every root declaration Zig can analyze without generic arguments.
    const target = path.join(root, file);
    const text = force && fs.readFileSync(target, "utf8");
    if (force) fs.writeFileSync(target, `${text}\ntest { @import("std").testing.refAllDecls(@This()); }\n`);
    try {
      const args = ["test", "--color", "off", "-fno-reference-trace", "--cache-dir", "/work/zig-test-cache"];
      if (!execute) args.push("-fno-emit-bin");
      for (const [name] of named) args.push("--dep", name);
      args.push(`-Mroot=${file}`);
      for (const [name, source] of named) args.push(`-M${name}=${source}`);
      const { status, stderr } = invoke(zig, args, root);
      if (status) {
        const found = [...stderr.matchAll(/^([^\n]+?):(\d+):(\d+): error: ([^\n]+)/gm)];
        for (const [, file, line, column, message] of found)
          errors.push({ file, line: Number(line), column: Number(column), message });
        if (!found.length) errors.push({ file, message: stderr.trim().slice(0, 300) || `Zig exit ${status}` });
      }
    } finally {
      if (force) fs.writeFileSync(target, text);
    }
  }
  return errors;
}

// Removing the method declaration must give errors at the checked calls. A
// call not reached by the compiler is not independent corroboration.
export function differential(project, root, zig, data) {
  const candidates = data.sites.filter((s) => s.declares && s.name === "measure");
  const questions = data.sites.filter((s) => s.role !== "decl" && s.name === "measure");
  const witnesses = new Map();
  let checked = 0;
  for (const decl of candidates) {
    const [i, line, col] = decl.at;
    const file = data.files[i];
    const full = path.join(root, file);
    const text = project.files[file];
    const rows = text.split("\n");
    const row = rows[line - 1];
    rows[line - 1] = `${row.slice(0, col - 1)}codegraphTruthSentinel${row.slice(col - 1 + decl.name.length)}`;
    fs.writeFileSync(full, rows.join("\n"));
    try {
      for (const error of compileProject(project, root, zig)) {
        if (!error.message.includes("'measure'")) continue;
        const file = data.files.indexOf(error.file.replace(/^\.\//, ""));
        const question = questions.find((q) => q.at[0] === file && q.at[1] === error.line);
        if (!question) continue;
        const at = key(question.at);
        if (!witnesses.has(at)) witnesses.set(at, []);
        witnesses.get(at).push(decl.at);
      }
    } finally {
      fs.writeFileSync(full, text);
    }
  }
  const disagreements = [];
  for (const question of questions) {
    const proof = witnesses.get(key(question.at));
    if (!proof) continue;
    checked++;
    if (proof.length !== 1 || (question.targets.length && key(question.targets[0]) !== key(proof[0]))) {
      disagreements.push([question.at, question.targets, proof]);
      Object.assign(question, { unknown: true, reason: "compiler-disagrees", targets: [] });
    } else {
      delete question.unknown;
      delete question.reason;
      question.targets = proof;
    }
  }
  return { checked, disagreements };
}

function textualEdits(edits, files, data) {
  const lines = new Map();
  for (const edit of edits) {
    const [i, line, col] = edit.start;
    const file = data.files[i];
    if (!file || line !== edit.end[1] || i !== edit.end[0] || edit.after.includes("\n")) return;
    if (!lines.has(file)) lines.set(file, files[file].split("\n"));
    const rows = lines.get(file);
    const text = rows[line - 1];
    if (text?.slice(col - 1, edit.end[2] - 1) !== edit.before) return;
    rows[line - 1] = text.slice(0, col - 1) + edit.after + text.slice(edit.end[2] - 1);
  }
  return Object.fromEntries([...lines].map(([file, rows]) => [file, rows.join("\n")]));
}

export async function applyRenames(project, root, zig, before, rebind) {
  const byPosition = new Map(before.sites.map((site) => [key(site.at), site]));
  const byDeclaration = new Map();
  const unknownNames = new Set();
  const names = new Set(before.sites.map(({ name }) => name));
  const strings = new Set(before.strings);
  for (const site of before.sites) {
    if (site.unknown) unknownNames.add(site.name);
    if (site.module) continue;
    for (const at of site.targets) {
      const position = key(at);
      let uses = byDeclaration.get(position);
      if (!uses) byDeclaration.set(position, (uses = new Map()));
      uses.set(key(site.at), site);
    }
  }
  const baseline = compileProject(project, root, zig, project.run);
  const canCompile = !baseline.length && project.roots.length;

  function inspect({ at, name, next, edits }) {
    const declaration = byPosition.get(key(at));
    if (!declaration?.declares) return undecided("no referee declaration");
    const edited = new Map(edits.map((edit) => [key(edit.start), edit]));
    const uses = byDeclaration.get(key(at)) ?? new Map();
    for (const [place, use] of uses) {
      const edit = edited.get(place);
      if (edit) continue;
      if (use.name === name) return falseSafe("omitted compiler or ZLS use", { binding: use.at });
    }
    for (const [place, edit] of edited) {
      const site = byPosition.get(place);
      if (site && !site.unknown && !uses.has(place)) return falseSafe("edits another binding", { binding: edit.start });
    }
    if (unknownNames.has(name) || strings.has(name)) return undecided("unresolved use or reflection string");
    if (!/^[a-zA-Z_]\w*$/.test(next)) return undecided("non-identifier spelling");
    return equivalent;
  }

  async function check(group) {
    const edits = group
      .flatMap((item) => item.edits)
      .sort((a, b) => b.start[0] - a.start[0] || b.start[1] - a.start[1] || b.start[2] - a.start[2]);
    const modified = textualEdits(edits, project.files, before);
    if (!modified) return falseSafe("invalid or overlapping edit");
    for (const [file, text] of Object.entries(modified)) fs.writeFileSync(path.join(root, file), text);
    try {
      if (!canCompile) {
        for (const file of Object.keys(modified)) {
          const prior = before.errors[file];
          if (prior?.parseErrors || prior?.lines?.length) continue;
          const result = invoke(zig, ["ast-check", "--color", "off", file], root);
          if (result.status && !/unused |never mutated|pointless /.test(result.stderr))
            return falseSafe("new AST error", { errors: [{ file, message: result.stderr.trim().slice(0, 250) }] });
        }
        if (group.some(({ next }) => names.has(next))) return undecided("collision with unavailable compiler root");
        return undecided("compiler root unavailable or already fails");
      }
      const errors = compileProject(project, root, zig, project.run);
      if (errors.length) return falseSafe("new compiler error", { errors: errors.slice(0, 6) });
      if (group.some(({ next }) => names.has(next))) {
        const after = await rebind({ ...project.files, ...modified });
        const at = new Map(after.sites.map((site) => [key(site.at), site]));
        const shifted = ([file, line, col]) => [
          file,
          line,
          col +
            edits.reduce((delta, edit) => {
              const [i, row, end] = edit.end;
              return i === file && row === line && end <= col ? delta + edit.after.length - edit.before.length : delta;
            }, 0),
        ];
        for (const site of before.sites) {
          if (site.unknown || !site.targets.length) continue;
          const current = at.get(key(shifted(site.at)));
          if (!current || current.unknown) return undecided("unavailable binding after collision");
          if (!current.targets.some((p) => key(p) === key(shifted(site.targets[0]))))
            return falseSafe("binding changed after compiling", { binding: site.at });
        }
      }
      return equivalent;
    } finally {
      for (const file of Object.keys(modified)) fs.writeFileSync(path.join(root, file), project.files[file]);
    }
  }

  async function isolate(group) {
    const result = await check(group);
    if (result.verdict !== "falseSafe" || group.length === 1) return group.map(() => result);
    const half = group.length >> 1;
    return [...(await isolate(group.slice(0, half))), ...(await isolate(group.slice(half)))];
  }

  const results = [];
  for (const group of project.renames) {
    const inspected = group.map(inspect);
    const checked = await isolate(group);
    results.push(
      checked.map((verdict, i) =>
        inspected[i].verdict === "falseSafe" || verdict.verdict === "equivalent" ? inspected[i] : verdict,
      ),
    );
  }
  return results;
}
