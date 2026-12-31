import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";
import { CSHARP_IMAGE, compileCsharp } from "../../maintainer/compile-corpus.mjs";
import { git, REPO, requireRegularInput, textDigest, withTempTree } from "../shared/projects.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { formSources } from "./forms.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const EDGE = "tests/edge-corpus/csharp";
const SAMPLES = "tests/samples";
const MATRIX = "tests/call-form-matrix";
export const CASES = "tests/accuracy/csharp/cases";
const REPROS = "tests/accuracy/csharp/repros";
export const FORMS = "scripts/accuracy/csharp/forms.mjs";
export const ANSWERS = path.join(REPO, "tests/accuracy/csharp/answers");
const SDK_USINGS = [
  "System",
  "System.Collections.Generic",
  "System.IO",
  "System.Linq",
  "System.Net.Http",
  "System.Threading",
  "System.Threading.Tasks",
];
const FRAMEWORK = [
  "NET",
  "NETCOREAPP",
  "NET10_0",
  "NET5_0_OR_GREATER",
  "NET6_0_OR_GREATER",
  "NET7_0_OR_GREATER",
  "NET8_0_OR_GREATER",
  "NET9_0_OR_GREATER",
  "NET10_0_OR_GREATER",
  "NETCOREAPP1_0_OR_GREATER",
  "NETCOREAPP1_1_OR_GREATER",
  "NETCOREAPP2_0_OR_GREATER",
  "NETCOREAPP2_1_OR_GREATER",
  "NETCOREAPP2_2_OR_GREATER",
  "NETCOREAPP3_0_OR_GREATER",
  "NETCOREAPP3_1_OR_GREATER",
];
const NOMINAL = { defines: [], otherDefines: ["DEBUG"], usings: [] };
const using = (names) => [...new Set(names)].map((name) => `global using ${name};`);
// These are the checked-in net10.0 Release views (and an older target's symbols for
// the conditional census). Read project settings; do not evaluate corpus MSBuild.
const PIN_VIEWS = {
  humanizer: {
    language: "preview",
    nullable: true,
    missingInputs: true,
    defines: ["TRACE", ...FRAMEWORK],
    otherDefines: ["TRACE", "NET48", "NETFRAMEWORK"],
    usings: using([
      ...SDK_USINGS.filter((name) => name !== "System.Net.Http"),
      "CharSpan = System.ReadOnlySpan<System.Char>",
    ]),
  },
  ncalc: {
    nullable: true,
    missingInputs: true,
    defines: ["TRACE", ...FRAMEWORK],
    otherDefines: ["TRACE", "NETSTANDARD", "NETSTANDARD2_0", "NETSTANDARD2_0_OR_GREATER"],
    usings: using([
      ...SDK_USINGS,
      "System.Text",
      "System.Collections",
      "System.Collections.Concurrent",
      "System.Globalization",
    ]),
  },
};

const listed = (root, ...paths) =>
  git(root, "ls-files", "-z", "--", ...paths)
    .split("\0")
    .filter(Boolean);
const tracked = (root, dir) => listed(root, dir).filter((file) => file.endsWith(".cs"));
const byName = (a, b) => (a < b ? -1 : Number(a > b));

function fixture(dir, paths, settings = {}) {
  return {
    id: dir.slice("tests/".length).replaceAll("/", "-"),
    dir,
    root: path.join(REPO, dir),
    files: paths
      .filter((file) => file.startsWith(`${dir}/`))
      .map((file) => file.slice(dir.length + 1))
      .sort(byName),
    view: { ...NOMINAL, ...settings },
  };
}

function grouped(directory, paths, group) {
  return [...new Set(paths.map(group))].map((name) => fixture(`${directory}/${name}`, paths));
}

async function matrixProjects() {
  const { csharpScenarios } = await tsImport("../../../tests/call-form-matrix/scenarios/csharp.ts", import.meta.url);
  return Object.entries(csharpScenarios).flatMap(([id, scenario]) => {
    if (typeof scenario === "string") return [];
    const sources = Object.entries(scenario.files)
      .filter(([file]) => file.endsWith(".cs"))
      .sort(([a], [b]) => byName(a, b))
      .map(([file, text]) => ({ file, text: text.replaceAll(/@\[[\w-]+\]/g, "").replaceAll("\r\n", "\n") }));
    if (!sources.length) throw new Error(`No C# files in scenario ${id}.`);
    return [
      {
        id: `matrix-${id}`,
        dir: MATRIX,
        files: sources.map(({ file }) => file),
        sources,
        view: { ...NOMINAL, exe: scenario.proof === "run" },
      },
    ];
  });
}

/** What `forms.mjs` makes. One of the programs has statements outside of any type, which only an executable can have. */
function formProject() {
  const sources = formSources();
  const files = sources.map(({ file }) => file);
  return { id: "forms", dir: FORMS, files, sources, view: { ...NOMINAL, exe: true }, isApart: true };
}

export async function projects(pinned, { matrix = true, repros = false } = {}) {
  if (repros) {
    return grouped(REPROS, tracked(REPO, REPROS), (file) => file.slice(REPROS.length + 1).split("/")[0]).map(
      (project) =>
        project.dir === `${REPROS}/conditional`
          ? { ...project, view: { ...NOMINAL, defines: FRAMEWORK, otherDefines: [] } }
          : project,
    );
  }
  const samples = tracked(REPO, SAMPLES);
  const roots = [...new Set(samples.map((file) => path.posix.dirname(file)))];
  const edge = tracked(REPO, EDGE);
  const cases = tracked(REPO, CASES);
  const small = [
    ...roots.flatMap((dir) => {
      const files = samples.filter((file) => path.posix.dirname(file) === dir);
      if (!dir.endsWith("/.regressions")) return [fixture(dir, files)];
      // The ambiguous and verbatim probes are separate source selections.
      return files.map((file) => {
        const project = fixture(dir, [file]);
        return { ...project, id: `${project.id}-${path.posix.basename(file, ".cs")}` };
      });
    }),
    ...grouped(EDGE, edge, (file) => {
      const parts = file.slice(EDGE.length + 1).split("/");
      return parts[0] === "receiver-guards" ? parts.slice(0, 2).join("/") : parts[0];
    }),
    ...grouped(CASES, cases, (file) => file.slice(CASES.length + 1).split("/")[0]),
    ...(matrix ? [formProject(), ...(await matrixProjects())] : []),
  ];
  const implicit = small.find(({ dir }) => dir === `${CASES}/sdk`);
  if (implicit) implicit.view = { ...NOMINAL, usings: using(SDK_USINGS) };
  if (!pinned) return small.sort((a, b) => byName(a.id, b.id));
  const pins = JSON.parse(fs.readFileSync(path.join(REPO, "scripts/accuracy/corpus.json"), "utf8"));
  const real = Object.entries(PIN_VIEWS).flatMap(([id, view]) => {
    const pin = pins.find((entry) => entry.id === id);
    const root = path.resolve(pinned, id);
    if (git(root, "rev-parse", "HEAD") !== pin.commit || git(root, "status", "--porcelain", "--untracked-files=all"))
      throw new Error(`${id} must be a clean checkout of its pinned commit.`);
    const files = tracked(root, "src")
      .filter((file) => pin.include.some((glob) => path.posix.matchesGlob(file, glob)))
      .sort(byName);
    if (!files.length) throw new Error(`No C# files selected for ${id}.`);
    // The engine reads these as in the checkout of a user. The compiler gets the settings above.
    const support = listed(root, "*.csproj", "*.props", "*.targets");
    return [{ id, root, commit: pin.commit, files, support, view }];
  });
  return [...small, ...real].sort((a, b) => byName(a.id, b.id));
}

export function projectInput(project) {
  const sources =
    project.sources ??
    project.files.map((file) => {
      const absolute = path.join(project.root, file);
      requireRegularInput(absolute);
      return { file, text: fs.readFileSync(absolute, "utf8").replaceAll("\r\n", "\n") };
    });
  return { id: project.id, sources, view: project.view };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify([
      CSHARP_IMAGE,
      ...fs
        .readdirSync(HERE)
        .sort()
        .filter((file) => /\.(cs|csproj)$/.test(file))
        .map((file) => [file, fs.readFileSync(path.join(HERE, file), "utf8")]),
    ]),
  );

/** What a list of each declaration may hold and must not lack. Names that can stand for one more get it as an alternate. */
export function declarationRecords(sites) {
  const declarations = sites
    .filter(({ role, targets }) => role === "decl" && targets.length)
    .map(({ at, targets }) => ({
      at,
      optional: targets.filter((target) => positionKey(target) !== positionKey(at)),
      dropped: [],
    }));
  const records = new Map(declarations.map((record) => [positionKey(record.at), record]));
  for (const site of sites) {
    for (const target of site.optionalTargets) {
      records.get(positionKey(target))?.dropped.push(site.at);
      const key = positionKey(target);
      if (!site.targets.some((place) => positionKey(place) === key)) site.alternates.push(target);
    }
  }
  return declarations;
}

export function runJudge(request, judge = HERE) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify(request));
    return compileCsharp(root, judge, { signal: AbortSignal.timeout(9 * 60_000) });
  });
}

export function withSource(project, input, callback) {
  if (project.root) return callback(project.root);
  return withTempTree(async (root) => {
    for (const { file, text } of input.sources) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    return callback(root);
  });
}
