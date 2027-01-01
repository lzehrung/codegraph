import fs from "node:fs";
import path from "node:path";
import { tsImport } from "tsx/esm/api";
import { judgeSources, runSwiftJudge } from "../../maintainer/compile-corpus.mjs";
import { swiftPlaces } from "../combos/swift-places.mjs";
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

export const ANSWERS = path.join(REPO, "tests/accuracy/swift/answers");
const cases = "tests/accuracy/swift/cases";
const edge = "tests/edge-corpus/swift";
const samples = "tests/samples";
const swift = (file) => file.endsWith(".swift");
const sorted = (files) => Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));

function fixtures() {
  const projects = [{ id: "handwritten", files: readFixture(cases, trackedFiles(cases, swift)) }];
  for (const [dir, group] of [
    [edge, "edge"],
    [`${samples}/graph-navigation-parity`, "graph"],
  ]) {
    const byProject = Map.groupBy(trackedFiles(dir, swift), (file) => file.slice(0, file.lastIndexOf("/")));
    for (const [folder, files] of byProject) {
      const suffix = folder.slice(dir.length + 1);
      if (group === "graph" && !suffix.startsWith("swift-")) continue;
      projects.push({ id: `${group}-${suffix.replaceAll("/", "-")}`, files: readFixture(folder, files) });
    }
  }
  const dir = `${samples}/swift`;
  projects.push({ id: "samples", files: readFixture(dir, trackedFiles(dir, swift)) });
  return projects;
}

let loadMatrix;
async function matrix() {
  const { swiftCells } = await tsImport("../../../tests/call-form-matrix/languages/swift.ts", import.meta.url);
  const { swiftScenarios } = await tsImport("../../../tests/call-form-matrix/scenarios/swift.ts", import.meta.url);
  return swiftCells
    .map(({ id, files }) => ({ id: `matrix-${id.replace(/^swift\//, "")}`, files }))
    .concat(
      Object.entries(swiftScenarios).flatMap(([id, { files }]) =>
        files
          ? [
              {
                id: `scenario-${id}`,
                files: Object.fromEntries(
                  Object.entries(files).map(([file, text]) => [file, text.replace(/@\[[\w-]+\]/g, "")]),
                ),
              },
            ]
          : [],
      ),
    );
}

function fromPin(directory, pin) {
  const search = pin.census && new RegExp(pin.census);
  const supplies = (file) => pin.shim && file.startsWith(`${pin.shim}/`) && /\.(?:h|modulemap)$/.test(file);
  const all = [
    ...pinnedFiles(
      directory,
      pin,
      (file) =>
        file === "Package.swift" ||
        supplies(file) ||
        (swift(file) && (search ? search.test(file) : pin.modules.some((module) => file.startsWith(module.path)))),
    ),
  ];
  const files = Object.fromEntries(
    all.filter(([file]) => swift(file) && file !== "Package.swift").map(([file, blob]) => [file, normalizedText(blob)]),
  );
  const support = Object.fromEntries(
    all.filter(([file]) => supplies(file)).map(([file, blob]) => [file, normalizedText(blob)]),
  );
  const modules = pin.modules.map(({ name, path: prefix, only, version = "5" }) => {
    const filter = only && new RegExp(only);
    const members = Object.keys(files).filter(
      (file) => file.startsWith(prefix) && (!filter || filter.test(file.slice(prefix.length))),
    );
    if (!members.length) throw new Error(`No files for ${pin.id}/${name}`);
    return { name, files: members.sort(), version };
  });
  // SwiftPM's manifest is editor input, not a source of any compiled module.
  const indexedSupport = Object.fromEntries(
    all.filter(([file]) => file === "Package.swift").map(([file, blob]) => [file, normalizedText(blob)]),
  );
  return { ...pin, files, support, indexedSupport, modules };
}

export async function projects(directory, only = "all") {
  const result = [];
  const requested = (group, id) => ["all", group, id].includes(only);
  if (directory !== "-") {
    const custom = process.env.SWIFT_CORPUS;
    const corpus = custom ? JSON.parse(fs.readFileSync(custom, "utf8")) : pins;
    for (const pin of corpus) if (requested("real", pin.id)) result.push(fromPin(directory, pin));
  }
  if (!result.length || only === "all") {
    const small = [];
    if (["all", "small", "handwritten", "samples"].includes(only) || /^(?:edge|graph)-/.test(only)) {
      small.push(...fixtures());
    }
    if (["all", "small"].includes(only) || /^(?:matrix|scenario)-/.test(only)) {
      small.push(...(await (loadMatrix ??= matrix())));
    }
    for (const project of small) if (requested("small", project.id)) result.push(project);
  }
  for (const project of swiftPlaces()) if (requested("programs", project.id)) result.push(project);
  return result;
}

export function projectInput({ id, files, support = {}, modules, run = false, expected, numerics = false, shim }) {
  const source = sorted(files);
  return {
    id,
    files: source,
    support: sorted(support),
    modules: modules ?? [{ name: "Fixture", files: Object.keys(source), version: "5" }],
    run,
    expected,
    numerics,
    shim,
  };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", ...judgeSources("swift")].map((file) =>
        normalizedText(fs.readFileSync(new URL(file, import.meta.url))),
      ),
    ),
  );
export function runJudge(action, projects) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects }));
    const answer = await runSwiftJudge(root, import.meta.dirname, { signal: AbortSignal.timeout(16 * 60_000) });
    if (!answer.tools.swift.startsWith("Swift version 6.4.4 ") || answer.result.length !== projects.length) {
      throw new Error("Unexpected Swift judge version or response size");
    }
    return answer;
  });
}
