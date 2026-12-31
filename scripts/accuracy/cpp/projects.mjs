import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tsImport } from "tsx/esm/api";
import { compileCppJudge } from "../../maintainer/compile-corpus.mjs";
import { cppPlaces } from "../combos/cpp-places.mjs";
import { git, REPO, requireRegularInput, textDigest, withTempTree } from "../shared/projects.mjs";
import pins from "./corpus.json" with { type: "json" };

export const CASES = "tests/accuracy/cpp/cases";
export const ANSWERS = path.join(REPO, "tests/accuracy/cpp/answers");
export const isSource = (file) => /\.(?:c|h|cc|cpp|cxx|hpp|hh|ipp)$/.test(file);
const normalize = (text) => text.replaceAll("\r\n", "\n");
const tracked = (dir) => git(REPO, "ls-files", "-z", "--", dir).split("\0").filter(isSource);

function fixture(id, dir, files, language) {
  return {
    id,
    language,
    files: Object.fromEntries(
      files.map((file) => {
        const source = path.join(REPO, file);
        requireRegularInput(source);
        return [file.slice(dir.length + 1), normalize(fs.readFileSync(source, "utf8"))];
      }),
    ),
  };
}

function grouped(dir, key) {
  return [...Map.groupBy(tracked(dir), key)].map(([root, files]) => {
    const language = root === "c" || dir.endsWith("/c") || root.endsWith("-c") ? "c" : "cpp";
    return fixture(`${path.basename(dir)}-${root.replaceAll("/", "-")}`, `${dir}/${root}`, files, language);
  });
}

async function matrix() {
  const [{ cCells }, { cppCells }] = await Promise.all([
    tsImport("../../../tests/call-form-matrix/languages/c.ts", import.meta.url),
    tsImport("../../../tests/call-form-matrix/languages/cpp.ts", import.meta.url),
  ]);
  return [...cCells, ...cppCells].flatMap(({ id, files, moved, language }) => {
    const project = { id: `matrix-${id.replaceAll("/", "-")}`, files, language };
    return moved ? [project, { ...project, id: `${project.id}-moved`, files: moved.files }] : [project];
  });
}

export function pinnedProject(directory, pin) {
  const { id, commit, roots = ["."], omit = [], version } = pin;
  const checkout = path.join(directory, id);
  const repository = fs.existsSync(checkout) ? checkout : `${checkout}.git`;
  if (git(repository, "rev-parse", "--verify", `${commit}^{commit}`) !== commit)
    throw new Error(`Missing pinned commit for ${id}`);
  const entries = git(repository, "ls-tree", "-rz", commit, "--", ...roots)
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return [entry.slice(tab + 1), ...entry.slice(0, tab).split(" ")];
    })
    .filter(([file]) => isSource(file) && !omit.some((prefix) => file.startsWith(prefix)));
  if (!entries.length || entries.length > 450) throw new Error(`Unexpected source count for ${id}: ${entries.length}`);
  for (const [file, mode, type] of entries) {
    if (type !== "blob" || !["100644", "100755"].includes(mode)) throw new Error(`Non-regular corpus source ${file}`);
  }
  const blobs = execFileSync("git", ["-C", repository, "cat-file", "--batch"], {
    input: `${entries.map(([, , , sha]) => sha).join("\n")}\n`,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  let cursor = 0;
  const files = Object.fromEntries(
    entries.map(([file, , , sha]) => {
      const end = blobs.indexOf(10, cursor);
      const header = blobs.subarray(cursor, end).toString("ascii");
      const size = Number(header.split(" ").at(-1));
      if (end < 0 || !header.startsWith(`${sha} blob `) || !Number.isSafeInteger(size) || blobs[end + 1 + size] !== 10)
        throw new Error(`Invalid source blob for ${file}`);
      cursor = end + size + 2;
      return [file, normalize(blobs.toString("utf8", end + 1, cursor - 1))];
    }),
  );
  const support = {};
  if (version) {
    const [major, minor, patch] = version;
    support["include/tesseract/version.h"] = [
      "#pragma once",
      `#define TESSERACT_MAJOR_VERSION ${major}`,
      `#define TESSERACT_MINOR_VERSION ${minor}`,
      `#define TESSERACT_MICRO_VERSION ${patch}`,
      `#define TESSERACT_VERSION ${(major << 16) | (minor << 8) | patch}`,
      `#define TESSERACT_VERSION_STR "${version.join(".")}"`,
      "",
    ].join("\n");
  }
  return { ...pin, files, support };
}

export async function projects(directory, only = "all") {
  const selected = (id, group) => only === "all" || only === id || only === group;
  const result = [];
  if (selected("handwritten", "small")) {
    const entries = fs.readdirSync(path.join(REPO, CASES), { recursive: true, withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile() && isSource(entry.name))
      .map((entry) => path.relative(REPO, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
    result.push(fixture("handwritten", CASES, files, "cpp"));
  }
  if (only === "all" || only === "small" || /^(c-|cpp-|sample|graph-navigation-parity|matrix)/.test(only)) {
    for (const language of ["c", "cpp"]) {
      const dir = `tests/edge-corpus/${language}`;
      result.push(
        ...grouped(dir, (file) => {
          const parts = file.slice(dir.length + 1).split("/");
          return parts.slice(0, ["header-receivers", "receiver-guards"].includes(parts[0]) ? 2 : 1).join("/");
        }),
      );
    }
    const dir = "tests/samples";
    result.push(
      ...grouped(dir, (file) => file.slice(dir.length + 1).split("/")[0]).filter(({ id }) =>
        /^samples-(c|cpp)$/.test(id),
      ),
    );
    const graph = `${dir}/graph-navigation-parity`;
    result.push(...grouped(graph, (file) => file.slice(graph.length + 1).split("/")[0]));
    result.push(...(await matrix()));
  }
  if (only === "all" || only === "programs" || only.startsWith("program-")) result.push(...cppPlaces());
  if (directory !== "-") {
    result.push(...pins.filter(({ id }) => selected(id, "real")).map((pin) => pinnedProject(directory, pin)));
  }
  return result
    .filter(({ id, commit, run }) => selected(id, commit ? "real" : run ? "programs" : "small"))
    .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function projectInput({
  id,
  files,
  language,
  commit,
  flags = [],
  excludeUnits = [],
  support = {},
  run = false,
}) {
  return {
    id,
    files: Object.fromEntries(
      Object.entries(files)
        .filter(([file]) => isSource(file))
        .sort(([a], [b]) => (a < b ? -1 : Number(a > b))),
    ),
    language,
    flags,
    excludeUnits,
    support,
    run,
    standaloneHeaders: !commit,
  };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", "judge.cpp", "judge.py"].map((file) => fs.readFileSync(new URL(file, import.meta.url), "utf8")),
    ),
  );

export function runJudge(action, entries) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects: entries }));
    const answer = await compileCppJudge(root, import.meta.dirname);
    if (answer.result.length !== entries.length || !answer.tools.clang.startsWith("Debian clang version 19.1.7 "))
      throw new Error("Unexpected Clang judge response.");
    return answer;
  });
}
