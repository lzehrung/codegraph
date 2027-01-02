import fs from "node:fs";
import path from "node:path";
import { tsImport } from "tsx/esm/api";
import { judgeSources, runZigJudge } from "../../maintainer/compile-corpus.mjs";
import { zigPlaces } from "../combos/zig-places.mjs";
import {
  normalizedText,
  pinnedFiles,
  readFixture,
  REPO,
  textDigest,
  trackedFiles,
  withTempTree,
} from "../shared/projects.mjs";
import pins from "./corpus.json" with { type: "json" };

export const ANSWERS = path.join(REPO, "tests/accuracy/zig/answers");
const isZig = (file) => file.endsWith(".zig");
// The edge areas that only a newer compiler than the stable one reads.
const TOOLCHAINS = { "grammar-forms": "development" };
const fixture = (dir) => readFixture(dir, trackedFiles(dir, isZig));
const compare = ([a], [b]) => (a < b ? -1 : Number(a > b));

function takePin(directory, pin) {
  const pattern = new RegExp(pin.files);
  const files = Object.fromEntries(
    [...pinnedFiles(directory, pin, (file) => pattern.test(file))].map(([file, blob]) => [file, normalizedText(blob)]),
  );
  if (!Object.keys(files).length) throw new Error(`No source for ${pin.id}`);
  return { ...pin, files };
}

async function matrix() {
  const [{ zigCells }, { zigScenarios }] = await Promise.all([
    tsImport("../../../tests/call-form-matrix/languages/zig.ts", import.meta.url),
    tsImport("../../../tests/call-form-matrix/scenarios/zig.ts", import.meta.url),
  ]);
  const cells = zigCells.flatMap(({ id, files, moved, decoy }) => {
    const name = `matrix-${id.replace(/^zig\//, "").replaceAll("/", "-")}`;
    const picked = [{ id: name, files }];
    if (moved) picked.push({ id: `${name}-moved`, files: moved.files });
    if (decoy?.file && Object.keys(files).length > 1 && decoy.file.includes("decoy")) {
      const remaining = Object.fromEntries(Object.entries(files).filter(([file]) => file !== decoy.file));
      picked.push({ id: `${name}-without-decoy`, files: remaining });
    }
    return picked;
  });
  return cells.concat(
    Object.entries(zigScenarios).flatMap(([id, scenario]) => {
      if (!scenario.files) return [];
      const sources = Object.entries(scenario.files);
      const apply = (edits = [], next = "") =>
        Object.fromEntries(
          sources.map(([file, text]) => [
            file,
            text.replace(/@\[(\w[\w-]*)\](@"[^"]+"|\w+)/g, (_, mark, name) => {
              if (!edits.includes(mark)) return name;
              return name.startsWith('@"') ? `@"${next}"` : next;
            }),
          ]),
        );
      return [
        { id: `scenario-${id}`, files: apply() },
        ...(scenario.renames ?? []).flatMap(({ of, to, edits }) =>
          edits?.length ? [{ id: `scenario-${id}-rename-${of}`, files: apply(edits, to) }] : [],
        ),
      ];
    }),
  );
}

export async function projects(directory, only = "all") {
  const choose = (id, group) => ["all", group, id].includes(only);
  const result = [];
  if (directory !== "-") {
    const override = process.env.ZIG_CORPUS;
    const corpus = override ? JSON.parse(fs.readFileSync(override, "utf8")) : pins;
    result.push(...corpus.filter(({ id }) => choose(id, "real")).map((pin) => takePin(directory, pin)));
  }
  if (choose("handwritten", "small")) {
    const dir = path.join(REPO, "tests/accuracy/zig/cases");
    const files = Object.fromEntries(
      fs
        .readdirSync(dir)
        .filter(isZig)
        .map((file) => [file, normalizedText(fs.readFileSync(path.join(dir, file)))]),
    );
    result.push({ id: "handwritten", files, roots: ["main.zig"] });
  }
  if (
    ["all", "small", "samples", "language-sample", "graph-parity"].includes(only) ||
    /^(edge|matrix|scenario)-/.test(only)
  ) {
    const edge = "tests/edge-corpus/zig";
    const sample = "tests/languages/samples";
    const areas = Map.groupBy(trackedFiles(edge, isZig), (file) => file.slice(edge.length + 1).split("/")[0]);
    const small = [
      ...[...areas].map(([area, files]) => ({
        id: `edge-${area}`,
        files: readFixture(`${edge}/${area}`, files),
        toolchain: TOOLCHAINS[area],
      })),
      { id: "samples", files: fixture("tests/samples/zig") },
      { id: "language-sample", files: readFixture(sample, [`${sample}/zig.sample.zig`]) },
      { id: "graph-parity", files: fixture("tests/samples/graph-navigation-parity/zig-bare-member") },
      {
        id: "scenario-legacy-usingnamespace",
        toolchain: "legacy",
        files: {
          "api.zig": 'pub usingnamespace @import("leaf.zig");\n',
          "leaf.zig": "pub fn value() i32 { return 7; }\n",
          "main.zig": 'const api = @import("api.zig");\ntest { if (api.value() != 7) return error.Value; }\n',
        },
      },
      ...(await matrix()),
    ];
    result.push(...small.filter(({ id }) => choose(id, "small")));
  }
  if (["all", "programs"].includes(only) || only.startsWith("program-"))
    result.push(...[...zigPlaces()].filter(({ id }) => choose(id, "programs")));
  return result.sort((a, b) => compare([a.id], [b.id]));
}

export function projectInput({ id, files, support = {}, roots, modules = {}, toolchain = "stable", run = false }) {
  const source = Object.fromEntries(
    Object.entries(files)
      .filter(([file]) => isZig(file))
      .sort(compare),
  );
  const keys = Object.keys(source);
  return {
    id,
    files: source,
    support,
    roots: roots ?? [keys.includes("main.zig") ? "main.zig" : keys[0]],
    modules,
    toolchain,
    run,
  };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", ...judgeSources("zig")].map((file) =>
        normalizedText(fs.readFileSync(new URL(file, import.meta.url))),
      ),
    ),
  );

export function runJudge(action, projects, before) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects, before }));
    const answer = await runZigJudge(root, import.meta.dirname, { signal: AbortSignal.timeout(8 * 60_000) });
    if (
      answer.result.length !== projects.length ||
      !answer.tools.versions.startsWith("0.17.1 / 0.18.0-dev.1151+8dfb7a7cc / 0.14.1")
    )
      throw new Error("Unexpected Zig judge toolchain or response size");
    return answer;
  });
}
