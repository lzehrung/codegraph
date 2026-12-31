import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { mkTmpDirSync } from "../helpers/filesystem.js";

const LOST = path.resolve("scripts/accuracy/shared/lost.mjs");
const LESS = path.resolve("scripts/accuracy/shared/less.mjs");
const dist = path.resolve("dist");

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

/** The built package with some answers replaced. */
function changedDist(overrides: string) {
  const built = (file: string) => JSON.stringify(pathToFileURL(path.join(dist, file)).href);
  const reExport = (file: string) => `export * from ${built(file)};\n`;
  return write(mkTmpDirSync("cg-lost-dist-"), {
    "package.json": '{ "type": "module" }',
    "index.js": `import * as real from ${built("index.js")};\n${reExport("index.js")}${overrides}`,
    "languages.js": reExport("languages.js"),
    "indexer/parsed-cache.js": reExport("indexer/parsed-cache.js"),
  });
}

function run(script: string, args: string[]) {
  const done = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", windowsHide: true });
  return { status: done.status, out: done.stdout, error: done.stderr };
}

const lost = (...args: string[]) => run(LOST, args);

describe("lost answers between two builds", () => {
  it("counts gained, moved and lost names of the code, and no name in a string or comment", () => {
    // Lines 10 and 11 hold no code: only the old side "answers" there, so asking them would count as lost.
    const changed = changedDist(`
export async function goToDefinition(index, request) {
  const side = process.env.LOST_SIDE;
  const at = (line) => ({ status: "ok", definition: { file: request.file, localName: "x", range: { start: { line, column: 5 } } } });
  if (request.line >= 10) return side === "old" ? at(1) : { status: "not_found", reason: "no code here" };
  if (side === "new" && request.line === 7) return { status: "not_found", reason: "stubbed miss" };
  if (side === "new" && request.line === 8) return at(1);
  if (side === "new" && request.line === 9) return at(4);
  return real.goToDefinition(index, request);
}
`);
    const root = write(mkTmpDirSync("cg-lost-root-"), {
      "a.py":
        'def total():\n    return 1\n\ndef count():\n    return 2\n\ntotal()\ncount()\nmissing()\n"total"\n# total\n',
    });
    const sides = [changed, changed, root, "--old-env", "LOST_SIDE=old", "--new-env", "LOST_SIDE=new"];

    const run = lost(...sides, "--fail-above", "0");
    expect(run.error).toBe("");
    expect(run.out).toContain("names 5\n");
    expect(run.out).toContain("same 2 gained 1 elsewhere 1 lost 1\n");
    expect(run.out).toContain("lost 1 .py: stubbed miss\n  a.py:7:1 total -> a.py:1:5 | total()\n");
    expect(run.out).toContain("a.py:8:1 count -> a.py:4:5, now a.py:1:5 | count()");
    expect(run.status).toBe(1);

    const allowed = lost(...sides, "--fail-above", "1");
    expect(allowed.status).toBe(0);
    expect(allowed.out).toBe(run.out);
  });

  it("names the harmless gaps of complete lists apart from the others, and reads one language on request", () => {
    const changed = changedDist(`
export async function findReferences(index, request) {
  return { status: "ok", referenceCoverage: { state: "complete" }, references: [] };
}
`);
    const root = write(mkTmpDirSync("cg-lost-root-"), {
      "a.py": "def total():\n    return 1\n",
      "b.py": "from a import total\ntotal()\n",
      "c.js": "const size = 1;\nexport const box = { size };\n",
    });

    const both = lost(changed, changed, root, "--lists");
    expect(both.error).toBe("");
    // The module `a` and `total`.
    expect(both.out).toContain("harmless, name in its own import clause: 2\n");
    expect(both.out).toContain("harmless, object or pattern shorthand: 1\n");
    expect(both.out).toContain("contradictions 1\n");
    expect(both.out).toContain("b.py:2:1 total -> a.py:1:5 misses it | total()");

    const oneLanguage = lost(changed, changed, root, "--lists", "--language", "js");
    expect(oneLanguage.out).toContain("contradictions 0\n  harmless, object or pattern shorthand: 1\n");
    expect(oneLanguage.out).not.toContain("import clause");
  });

  it("reports an empty project and a missing build", () => {
    const root = mkTmpDirSync("cg-lost-root-");
    expect(lost(dist, dist, root).out).toContain("names 0\nsame 0 gained 0 elsewhere 0 lost 0\n");

    const missing = path.join(root, "no-dist");
    const run = lost(dist, missing, root);
    expect(run.status).toBe(2);
    expect(run.error).toContain(`No built package at ${missing}: index.js is missing.`);
  });
});

describe("answers while nobody can read one file", () => {
  const uses = ["kept", "doubted", "missing", "moved", "guessed", "denied", "other_part", "gone", "value.member"];
  const files = {
    "a.py": "def total():\n    return 1\n",
    "kit.py": "def total():\n    return 2\n",
    "use.py": uses.map((name) => `${name}()\n`).join(""),
  };
  // Each line of use.py means `kit.py:1:5`, and the last two mean something in a.py.
  const changed = `
const not = (reason) => ({ status: "not_found", reason });
const place = (index, name, line) => {
  const file = [...index.byFile.values()].map((module) => module.file).find((each) => each.endsWith(name));
  return file && { file, range: { start: { line, column: 5 } } };
};
export async function goToDefinition(index, { file, line, column }) {
  const at = (name, line, confidence = "high") =>
    ({ status: "ok", definition: place(index, name, line), provenance: { confidence } });
  if (!file.endsWith("use.py") || (line === 9 && column === 1)) return not("nobody asks for it");
  const isWhole = !!index.byFile.values().find((module) => module.file.endsWith("a.py"))?.locals.length;
  if (isWhole) return line < 8 ? at("kit.py", 1) : at("a.py", 1);
  return [
    at("kit.py", 1), at("kit.py", 1, "low"), not("stubbed miss"), at("kit.py", 7), at("kit.py", 7, "low"),
    not("Declared outside the project"), at("kit.py", 8), not("stubbed miss"), at("kit.py", 7),
  ][line - 1];
}
// The second part of the thing has the use on line 7 as well.
export async function findReferences(index, { line }) {
  const range = { start: { line: 7, column: 1 } };
  return { status: "ok", references: line === 8 ? [{ ...place(index, "use.py", 7), range }] : [] };
}
`;

  it("tells apart what stays, what becomes a guess, and what contradicts the whole project", () => {
    const root = write(mkTmpDirSync("cg-less-root-"), files);
    const args = [changedDist(changed), root, "--files", "1"];
    const { status, out, error } = run(LESS, [...args, "--fail-above", "2"]);
    expect(error).toBe("");
    expect(out).toContain("files hidden 1\ncertain 2 likely 1 open 1 guessed 1 lost 1 denied 1 wrong 2\n");
    expect(out).toContain("  lost use.py:3:1 missing -> kit.py:1:5, now stubbed miss without a.py | missing()\n");
    expect(out).toContain("  denied use.py:6:1 denied -> kit.py:1:5, now Declared outside the project without a.py |");
    expect(out).toContain("  wrong use.py:4:1 moved -> kit.py:1:5, now kit.py:7:5 without a.py | moved()\n");
    expect(status).toBe(1);
    expect(run(LESS, [...args, "--fail-above", "3"]).status).toBe(0);
    // The project itself stays as it is.
    expect(fs.readdirSync(root).sort()).toEqual(["a.py", "kit.py", "use.py"]);
  });

  it("asks the real engine, which cannot read the hidden file", () => {
    const root = write(mkTmpDirSync("cg-less-root-"), {
      "go.mod": "module m\n",
      "a.go": "package m\n\nfunc total() int { return 1 }\n",
      "b.go": "package m\n\nfunc run() int { return total() + run() }\n",
    });
    const { status, out, error } = run(LESS, [dist, root, "--language", "go", "--fail-above", "0"]);
    expect(error).toBe("");
    // `run` and its use stay certain. Nobody knows where `total` is.
    expect(out).toContain("files hidden 1\ncertain 2 likely 0 open 1 guessed 0 lost 0 denied 0 wrong 0\n");
    expect(status).toBe(0);
  });
});
