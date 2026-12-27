import fs from "node:fs";
import path from "node:path";
import { git, REPO } from "../shared/projects.mjs";
import { SOURCE_FILE } from "./judge.mjs";

export const ANSWERS = path.join(REPO, "tests/accuracy/typescript/answers");
const PROGRAMS = path.join(REPO, "tests/accuracy/typescript/programs.json");
const EDGE = "tests/edge-corpus/typescript";
const SAMPLES = "tests/samples";
const CASES = "tests/accuracy/typescript/cases";
// Directories whose children are separate scenarios.
const GROUPS = [
  CASES,
  EDGE,
  `${EDGE}/receiver-guards`,
  `${SAMPLES}/benchmarks`,
  `${SAMPLES}/frameworks/angularjs`,
  `${SAMPLES}/graph-navigation-parity`,
  `${SAMPLES}/pathological`,
];
// Sample scenarios written in TypeScript or JavaScript. Other samples with a
// few scripts (astro, html, styles) are not scored.
const SCENARIOS = [
  "chunking",
  "complex-monorepo",
  "impact-suggestions",
  "javascript",
  "json-imports",
  "language-regressions",
  "monorepo",
  "svelte",
  "tsx",
  "typescript",
  "vue",
].map((name) => `${SAMPLES}/${name}`);
// Path aliases that each scenario's own configuration or package names intend.
// Kept explicit: the judge does not read project configuration.
const OPTIONS = {
  [`${SAMPLES}/typescript`]: { baseUrl: ".", paths: { "@/*": ["./*"], "@utils/*": ["./utils*"] } },
  [`${SAMPLES}/monorepo`]: {
    baseUrl: ".",
    paths: {
      "@acme/pkg-a": ["packages/pkg-a/src/index.ts"],
      "@acme/pkg-b": ["packages/pkg-b/src/index.js"],
      "@acme/pkg-ts-consumer": ["packages/pkg-ts-consumer/src/index.ts"],
      "@utils/*": ["packages/pkg-a/src/*"],
      "@local/*": ["packages/pkg-ts-consumer/src/*"],
    },
  },
  [`${SAMPLES}/complex-monorepo`]: {
    baseUrl: ".",
    paths: {
      "@complex/shared-types": ["packages/shared-types/src/index"],
      "@complex/shared-types/*": ["packages/shared-types/src/*"],
      "@complex/core-logic": ["packages/core-logic/src/index"],
      "@complex/core-logic/*": ["packages/core-logic/src/*"],
      "@complex/shadowed": ["packages/core-logic/src/auth"],
      "@complex/utils/runtime": ["packages/utils/src/runtime/index.ts"],
      "@complex/utils/types": ["packages/utils/src/types.ts"],
      "web-local/*": ["packages/web-app/src/*"],
      react: ["packages/shared-types/src/index"],
    },
  },
};
const PINS = "scripts/accuracy/corpus.json";
/** Files that the engine indexes and the judge does not read. Nobody parses the script in a page. */
const PAGE = /\.astro$/;
const isInput = (file) => SOURCE_FILE.test(file) || PAGE.test(file) || file.endsWith(".json");

function trackedFiles(root, directory) {
  return git(root, "ls-files", "-z", "--", directory).split("\0").filter(Boolean);
}

function fixture(dir) {
  const files = trackedFiles(REPO, dir).map((file) => file.slice(dir.length + 1));
  return {
    id: dir.slice("tests/".length).replaceAll("/", "-"),
    dir,
    root: path.join(REPO, dir),
    files: files.filter(isInput),
    options: OPTIONS[dir] ?? {},
  };
}

function fixtureDirs() {
  const grouped = GROUPS.flatMap((group) => {
    const children = trackedFiles(REPO, group)
      .filter((file) => file.slice(group.length + 1).includes("/"))
      .map((file) => `${group}/${file.slice(group.length + 1).split("/")[0]}`);
    return [...new Set(children)];
  });
  const groups = new Set(GROUPS);
  return [...grouped.filter((dir) => !groups.has(dir)), ...SCENARIOS];
}

// Package self-imports resolve to the source they are built from.
function sourcePaths(name, exports, toSource) {
  const paths = {};
  for (const [key, value] of Object.entries(exports)) {
    const source = toSource(value);
    if (source) paths[key === "." ? name : `${name}${key.slice(1)}`] = [source];
  }
  return paths;
}

function honoOptions(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const paths = sourcePaths("hono", manifest.exports, (value) => {
    const types = value?.types;
    if (!types?.startsWith("./dist/types/")) return undefined;
    return types.replace("./dist/types/", "src/").replace(/\.d\.ts$/, "");
  });
  return { jsx: "react-jsx", jsxImportSource: "hono/jsx", baseUrl: ".", paths };
}

function zodOptions(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "packages/zod/package.json"), "utf8"));
  const paths = sourcePaths("zod", manifest.zshy.exports, (value) =>
    typeof value === "string" && value.endsWith(".ts") ? value.replace("./", "packages/zod/") : undefined,
  );
  const lib = ["esnext", "dom", "dom.iterable"];
  return { lib, baseUrl: ".", paths, exactOptionalPropertyTypes: true, experimentalDecorators: true };
}

const PINNED = [
  { id: "hono", source: ["src"], support: ["package.json", "tsconfig*.json"], options: honoOptions },
  {
    id: "zod",
    source: ["packages/zod/src"],
    support: ["package.json", "tsconfig.json", ".configs", "packages/zod/package.json", "packages/zod/tsconfig.json"],
    options: zodOptions,
  },
  // Plain CommonJS (ISC licence): most files export one function, and the index publishes all of them by their names.
  {
    id: "semver",
    url: "https://github.com/npm/node-semver.git",
    commit: "a25789b09b1192fa8414c35f2cd679ae2e1d5192",
    source: ["index.js", "preload.js", "bin", "classes", "functions", "internal", "ranges"],
    support: ["package.json"],
    options: () => ({ checkJs: true }),
  },
  // Vue components.
  {
    id: "vitepress",
    url: "https://github.com/vuejs/vitepress.git",
    commit: "82705dd4c47e349ca05fab497283b5fa618f43b7",
    source: ["src", "types", "docs/.vitepress", "docs/components", "template"],
    support: ["package.json", "tsconfig.json", "tsconfig.base.json"],
    options: () => ({
      baseUrl: ".",
      paths: {
        vitepress: ["./src/client/index.ts"],
        "vitepress/theme": ["./types/default-theme.d.ts"],
        "@siteData": ["./src/client/shims.d.ts"],
        "@theme/index": ["./src/client/shims.d.ts"],
        "@localSearchIndex": ["./src/client/shims.d.ts"],
      },
    }),
  },
];

export const isPinned = (id) => PINNED.some((spec) => spec.id === id);

function pinnedProject(pinnedDir, spec) {
  const pins = JSON.parse(fs.readFileSync(path.join(REPO, PINS), "utf8"));
  const { commit } = spec.commit ? spec : pins.find(({ id }) => id === spec.id);
  const root = path.resolve(pinnedDir, spec.id);
  if (git(root, "rev-parse", "HEAD") !== commit || git(root, "status", "--porcelain", "--untracked-files=all")) {
    throw new Error(`${spec.id} must be a clean checkout of ${commit}.`);
  }
  const files = [...spec.source, ...spec.support].flatMap((entry) => trackedFiles(root, entry)).filter(isInput);
  return { id: spec.id, root, commit, files: [...new Set(files)], options: spec.options(root) };
}

/** Fixture scenarios of this repository, plus the pinned projects when given: all of them, or only the one that is asked for. */
export function projects(pinnedDir, only) {
  const wanted = PINNED.filter(({ id }) => pinnedDir && (!only || id === only));
  const pinned = wanted.map((spec) => pinnedProject(pinnedDir, spec));
  // Grouped sample directories also hold scenarios in other languages.
  const fixtures = fixtureDirs()
    .map(fixture)
    .filter((project) => project.files.some((file) => SOURCE_FILE.test(file)));
  return [...pinned, ...fixtures].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

/** Programs of a few lines, one for each way in which a name can be needed where nothing spells it as a reference. */
export function programs() {
  return JSON.parse(fs.readFileSync(PROGRAMS, "utf8")).map(({ id, options, files }) => ({
    id,
    options: { lib: ["esnext", "dom", "dom.iterable"], checkJs: true, ...options },
    texts: new Map(Object.entries(files)),
  }));
}

/** Files the engine indexes: sources and imported JSON, not configuration. */
export function indexedFiles(project) {
  return project.files.filter((file) => !/(^|\/)(package|tsconfig[^/]*)\.json$/.test(file));
}

export function projectTexts(project) {
  return new Map(
    [...project.files].sort().map((file) => [file, fs.readFileSync(path.join(project.root, file), "utf8")]),
  );
}
