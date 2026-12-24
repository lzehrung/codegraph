import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireRegularInput, sourceFiles } from "./schema.mjs";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const ANSWERS = path.join(REPO, "tests/accuracy/go/answers");
const EDGE = "tests/edge-corpus/go";
const SAMPLES = "tests/samples";
const CASES = "tests/accuracy/go/cases";
const LOCKS = ["go.mod", "go.sum"];

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function projectDirs(dir) {
  return git(REPO, "ls-files", "-z", "--", dir)
    .split("\0")
    .filter((file) => file.endsWith("/go.mod"))
    .map((file) => path.posix.dirname(file));
}

function sample(id, dir, include) {
  return { id, dir: `${SAMPLES}/${dir}`, include, synthetic: true, tags: [""] };
}

export function projects(pinnedDir) {
  const pins = JSON.parse(fs.readFileSync(path.join(REPO, "scripts/benchmarks/corpus.json"), "utf8"));
  const pin = pins.find(({ id }) => id === "gin");
  const gin = path.resolve(pinnedDir, pin.id);
  if (git(gin, "rev-parse", "HEAD") !== pin.commit || git(gin, "status", "--porcelain", "--untracked-files=all")) {
    throw new Error("Gin must be a clean checkout of the commit in scripts/benchmarks/corpus.json.");
  }
  const realProjects = [EDGE, SAMPLES, CASES].flatMap(projectDirs).map((dir) => {
    const id = dir.slice("tests/".length).replaceAll("/", "-");
    const tags = [""];
    if (dir.endsWith("/build-tag-variables")) tags.push("small");
    if (dir === `${CASES}/relations`) tags.push("alternate");
    return { id, dir, tags };
  });
  return [
    {
      id: "gin",
      root: gin,
      commit: pin.commit,
      tracked: git(gin, "ls-files", "-z").split("\0").filter(Boolean),
      tags: ["", "appengine", "go_json", "jsoniter", "nomsgpack", "sonic"],
    },
    ...realProjects,
    // The original navigation samples intentionally mix packages and legacy
    // relative imports. Include an unmodified whole-tree attempt and also check
    // independent, physically valid source sets without rewriting their imports.
    sample("sample-go", "go"),
    sample("sample-go-main-core", "go", ["contracts.go", "embedding.go", "range-variables.go"]),
    sample("sample-go-helpers", "go", ["helpers.go"]),
    sample("sample-go-unicode-regressions", "go/.regressions"),
    sample("sample-go-unicode-provider", "go/.regressions", ["unicodepkg.go"]),
    sample("sample-go-monorepo", "complex-monorepo/packages/go-lib"),
  ].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function inputRevision(project) {
  if (project.commit) return project.commit;
  const rev = git(REPO, "log", "-1", "--format=%H", "--", project.dir);
  if (!/^[\da-f]{40}$/.test(rev)) throw new Error(`Commit the fixture source first: ${project.dir}.`);
  return rev;
}

export function copyInput(src, dst, files) {
  for (const file of files) {
    const source = path.join(src, file);
    requireRegularInput(source);
    const target = path.join(dst, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

export async function withTempTree(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-go-answers-"));
  try {
    return await callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function withProject(project, callback) {
  const original = project.root ?? path.join(REPO, project.dir);
  if (!project.synthetic && !project.tracked) return callback(original);
  return withTempTree(async (root) => {
    copyInput(original, root, project.tracked ?? project.include ?? sourceFiles(original));
    if (project.synthetic) {
      fs.writeFileSync(path.join(root, "go.mod"), `module example.test/${project.id}\n\ngo 1.27.0\n`);
    }
    return callback(root);
  });
}

export function lockFiles(root) {
  return LOCKS.filter((file) => fs.existsSync(path.join(root, file)));
}

export function inputDigest(root, files) {
  const hash = createHash("sha256");
  for (const file of [...files, ...lockFiles(root)].sort()) {
    const text = fs.readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n");
    hash.update(JSON.stringify([file, text])).update("\n");
  }
  return hash.digest("hex");
}
