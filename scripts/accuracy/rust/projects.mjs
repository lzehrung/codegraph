import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";
import { compileRustJudge, RUST_JUDGE_IMAGE } from "../../maintainer/compile-corpus.mjs";
import { git, REPO, requireRegularInput, textDigest, withTempTree } from "../shared/projects.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SAMPLES = "tests/samples";
const EDGE = "tests/edge-corpus/rust";
export const CASES = "tests/accuracy/rust/cases";
export const ANSWERS = path.join(REPO, "tests/accuracy/rust/answers");
export const TOOLCHAIN = RUST_JUDGE_IMAGE;
const PIN_FILE = path.join(HERE, "corpus.json");
export const MANIFEST = '[package]\nname = "probe"\nversion = "0.0.0"\nedition = "2024"\n';

const keep = (file) => file.endsWith(".rs") || /(?:^|\/)(?:Cargo\.toml|Cargo\.lock)$/.test(file);
const relevant = (root, ...dirs) =>
  git(root, "ls-files", "-z", "--", ...dirs)
    .split("\0")
    .filter(keep)
    .sort();
const within = (file, dir) => file.startsWith(`${dir}/`);
const normalize = (text) => text.replaceAll("\r\n", "\n");

function read(root, files) {
  return Object.fromEntries(
    files.map((file) => {
      const target = path.join(root, file);
      requireRegularInput(target);
      return [file, normalize(fs.readFileSync(target, "utf8"))];
    }),
  );
}

function fixture(dir, tracked, id = dir.replace(/^tests\//, "").replaceAll("/", "-")) {
  return {
    id,
    files: read(
      path.join(REPO, dir),
      tracked.filter((file) => within(file, dir)).map((file) => file.slice(dir.length + 1)),
    ),
  };
}

function sampleRoots(tracked) {
  // Preserve module siblings and their nested files instead of making every .rs its own crate.
  const roots = new Set();
  for (const file of tracked.filter((file) => file.endsWith(".rs"))) {
    const parts = path.posix.dirname(file).split("/");
    const manifest = parts.findLastIndex((_, i) => tracked.includes(`${parts.slice(0, i + 1).join("/")}/Cargo.toml`));
    const src = parts.lastIndexOf("src");
    const root = Math.max(2, manifest >= 0 ? manifest : src > 2 ? src - 1 : parts.length - 1);
    roots.add(parts.slice(0, root + 1).join("/"));
  }
  // The regression sources are separate entry points; do not feed them to the sample's main crate as if it owned them.
  return [...roots].sort();
}

async function matrix() {
  const { rustCells } = await tsImport("../../../tests/call-form-matrix/languages/rust.ts", import.meta.url);
  return rustCells.flatMap((cell) => {
    const original = { id: `matrix-${cell.id.replaceAll("/", "-")}`, files: cell.files, cell };
    if (!cell.moved) return [original];
    return [original, { id: `${original.id}-moved`, files: cell.moved.files, cell }];
  });
}

function pinProjects(pinned) {
  const pins = JSON.parse(fs.readFileSync(PIN_FILE, "utf8")).filter(({ language }) => language === "rust");
  return pins.map(({ id, commit }) => {
    const root = path.resolve(pinned, id);
    if (git(root, "rev-parse", "HEAD") !== commit || git(root, "status", "--porcelain", "--untracked-files=all")) {
      throw new Error(`${id} must be a clean checkout at ${commit}.`);
    }
    const files = read(root, relevant(root));
    return { id, files, commit, missing: true };
  });
}

export async function projects(pinned, { includeMatrix = true } = {}) {
  const samples = relevant(REPO, SAMPLES);
  const roots = sampleRoots(samples);
  const edge = relevant(REPO, EDGE);
  const edgeRoots = new Set(
    edge
      .filter((file) => file.endsWith(".rs"))
      .map((file) => {
        const parts = file.slice(EDGE.length + 1).split("/");
        return `${EDGE}/${parts.slice(0, parts[0] === "receiver-guards" ? 2 : 1).join("/")}`;
      }),
  );
  const handwritten = fs
    .readdirSync(path.join(REPO, CASES), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(REPO, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .filter(keep)
    .sort();
  return [
    ...roots.map((dir) =>
      fixture(
        dir,
        samples.filter((file) => !roots.some((nested) => within(nested, dir) && within(file, nested))),
      ),
    ),
    ...[...edgeRoots].map((dir) => fixture(dir, edge)),
    fixture(CASES, handwritten, "handwritten"),
    ...(includeMatrix ? await matrix() : []),
    ...(pinned ? pinProjects(pinned) : []),
  ].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function projectInput({ id, files, missing = false, features = [] }) {
  return {
    id,
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : Number(a > b)))),
    missing,
    features,
  };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify([
      RUST_JUDGE_IMAGE,
      ...["bindings.py", "judge.py", "model.py"].map((file) => [file, fs.readFileSync(path.join(HERE, file), "utf8")]),
    ]),
  );
export const renameSha = () => textDigest(fs.readFileSync(path.join(HERE, "renames.py"), "utf8"));

export function runJudge(action, entries, options) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects: entries }));
    const output = await compileRustJudge(root, HERE, { signal: AbortSignal.timeout(9 * 60_000), ...options });
    if (
      output.result.length !== entries.length ||
      !output.tools.analyzer.startsWith("rust-analyzer 1.100.0 ") ||
      !output.tools.rustc.startsWith("rustc 1.100.0 ")
    )
      throw new Error("Unexpected Rust judge response.");
    return output;
  });
}

export function withSource(input, callback) {
  return withTempTree(async (root) => {
    for (const [file, text] of Object.entries(input.files)) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    return callback(root);
  });
}
