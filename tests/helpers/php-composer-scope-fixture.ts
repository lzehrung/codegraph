import path from "node:path";
import { expect } from "vitest";
import { previewRenameWithSession } from "../../src/agent/rename-preview.js";
import { createAgentSession } from "../../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../../src/agent/workspace-symbols.js";
import type { DetailedSymbolGraph } from "../../src/graphs/symbol-graph-detailed.js";
import { buildSymbolGraphDetailed, findReferences, goToDefinition } from "../../src/index.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import { normalizePath } from "../../src/util/paths.js";
import { columnOf } from "../languages/callable-consumer-fixtures.js";
import { referenceDoubtSite } from "./coverage-witness.js";
import { byEngine } from "./engine.js";

/**
 * Consumer answers for a PHP project under Composer manifests, written as project-relative `file:line` strings so a test
 * compares whole answers: go-to-definition, references with their coverage, detailed-graph edges, and a rename preview.
 */
export type PhpScopeProject = {
  root: string;
  /** Project-relative path -> source text. */
  sources: Readonly<Record<string, string>>;
};

export type PhpScopeSite = { file: string; line: number; token: string };

function relativeLine(root: string, file: string, line: number): string {
  return `${normalizePath(path.relative(root, file))}:${line}`;
}

function siteLocation(project: PhpScopeProject, site: PhpScopeSite): { file: string; line: number; column: number } {
  const source = project.sources[site.file];
  if (source === undefined) throw new Error(`No fixture file ${site.file}`);
  return {
    file: path.join(project.root, site.file),
    line: site.line,
    column: columnOf(source.split("\n"), site.line, site.token),
  };
}

/** The `file:line` of the declaration go-to-definition reaches from `site`, or its status. */
export async function phpGotoAnswer(
  index: ProjectIndex,
  project: PhpScopeProject,
  site: PhpScopeSite,
): Promise<string> {
  const result = await goToDefinition(index, siteLocation(project, site));
  if (result.status !== "ok") return result.status;
  return relativeLine(project.root, result.definition.file, result.definition.range.start.line);
}

export type PhpReferencesAnswer = {
  state: string;
  reasons: readonly string[];
  affected: string[];
  sites: string[];
  unaccountedOccurrence?: string;
};

/** The references of the declaration at `site`: their sorted `file:line` sites and the coverage they claim. */
export async function phpReferencesAnswer(
  index: ProjectIndex,
  project: PhpScopeProject,
  site: PhpScopeSite,
): Promise<PhpReferencesAnswer> {
  const result = await findReferences(index, siteLocation(project, site));
  if (result.status !== "ok") throw new Error(`Expected references of ${site.file}:${site.line}`);
  const coverage = result.referenceCoverage;
  const doubt = referenceDoubtSite(coverage, project.root);
  return {
    state: coverage.state,
    reasons: coverage.state === "partial" ? (coverage.reasons ?? []) : [],
    affected: (coverage.state === "partial" ? (coverage.affectedFiles ?? []) : [])
      .map((file) => normalizePath(path.relative(project.root, file)))
      .sort(),
    sites: result.references
      .map((reference) => relativeLine(project.root, reference.file, reference.range.start.line))
      .sort(),
    ...(doubt && { unaccountedOccurrence: doubt }),
  };
}

const detailedGraphs = new WeakMap<ProjectIndex, Promise<DetailedSymbolGraph>>();

/** Each `label file#name` edge of `labels` that the detailed graph records from the declarations named `caller`. */
export async function phpEdgesFrom(
  index: ProjectIndex,
  project: PhpScopeProject,
  caller: string,
  labels: readonly string[] = ["calls", "instantiates", "uses"],
): Promise<string[]> {
  let pending = detailedGraphs.get(index);
  if (!pending) detailedGraphs.set(index, (pending = buildSymbolGraphDetailed(index)));
  const graph = await pending;
  const edges: string[] = [];
  for (const edge of graph.edges) {
    if (!edge.label || !labels.includes(edge.label) || graph.nodes.get(edge.from)?.name !== caller) continue;
    const target = graph.nodes.get(edge.to);
    if (!target) continue;
    edges.push(`${edge.label} ${normalizePath(path.relative(project.root, target.file))}#${target.name}`);
  }
  return edges.sort();
}

/** Whether the rename is safe, its sorted `file:line` edits, and each unsafe site as `reason: why`. */
export type PhpRenameAnswer = { safe: boolean; edits: string[]; unsafe: string[] };

/** A rename preview of the declaration named `name` at `file:line`, from a fresh agent session over the project. */
export async function phpRenameAnswer(
  root: string,
  declaration: { file: string; line: number; name: string },
  newName: string,
): Promise<PhpRenameAnswer> {
  const session = createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
  try {
    const symbols = await workspaceSymbolsWithSession(session, { root, query: declaration.name });
    const symbol = symbols.symbols.find(
      (candidate) =>
        candidate.name === declaration.name &&
        candidate.location.file === declaration.file &&
        candidate.location.range.start.line === declaration.line,
    );
    if (!symbol) throw new Error(`No symbol ${declaration.name} at ${declaration.file}:${declaration.line}`);
    const preview = await previewRenameWithSession(session, { root, handle: symbol.handle, newName });
    return {
      safe: preview.safe,
      edits: preview.edits.map((edit) => `${edit.file}:${edit.range.start.line}`).sort(),
      unsafe: preview.unsafeSites
        .map(({ reason, provenance, location }) =>
          reason === "unaccounted_occurrence"
            ? `${reason}:${location.file}:${location.range.start.line}:${location.range.start.column}`
            : `${reason}: ${provenance.reason ?? ""}`,
        )
        .sort(),
    };
  } finally {
    session.invalidate();
  }
}

const composerJson = (autoload: Readonly<Record<string, unknown>>): string => `${JSON.stringify({ autoload })}\n`;

const STORE = "src/Lib/Cache/Store.php";
const ORDER = "src/Lib/Cache/Order.php";
/** Composer looks for the whole name below a PSR-0 directory. Only the older rules leave the prefix out. */
const RELIC = byEngine("a PHP class beside the place of the autoloader", "legacy0/Relic.php", "legacy0/Old_/Relic.php");

/**
 * A monorepo laid out like Laravel's framework. The root composer.json maps `Lib\` by PSR-4, a helper file, and a
 * classmap directory; each package's own composer.json maps only its own namespace. `Store` in the Cache package uses a
 * class and a function of the Support package and a classmap class that only the root maps, beside a same-named `Arr`
 * of its own package and a class that only a test stub declares.
 *
 * `Order` reads the manifests above its own in order. A composer.json between the packages and the root maps `Shared\`
 * and a classmap class to other copies than the root does, and the nearer copy wins; it maps `Gone\` to a directory
 * without the class, which the root's then answers. The root alone maps `Old_\` by PSR-0. The root's PSR-4 path for
 * `Lib\Support\Renamed` holds a file that declares another class, so that name stays unresolved.
 */
export const PHP_NESTED_MANIFEST_FILES: Readonly<Record<string, string>> = {
  "composer.json": composerJson({
    "psr-4": { "Lib\\": "src/Lib/", "Shared\\": "shared/", "Gone\\": "gone/" },
    "psr-0": { Old_: "legacy0/" },
    files: ["src/Lib/Support/helpers.php"],
    classmap: ["legacy/"],
  }),
  "src/Lib/composer.json": composerJson({
    "psr-4": { "Shared\\": "Shared/", "Gone\\": "Gone/" },
    classmap: ["classmap/"],
  }),
  "src/Lib/Support/composer.json": composerJson({ "psr-4": { "Lib\\Support\\": "" } }),
  "src/Lib/Support/Arr.php": [
    "<?php",
    "namespace Lib\\Support;",
    "class Arr",
    "{",
    "    public static function first(array $items) { return $items[0]; }",
    "}",
    "",
  ].join("\n"),
  "src/Lib/Support/helpers.php": "<?php\nnamespace Lib\\Support;\nfunction helper() { return 1; }\n",
  "src/Lib/Support/Renamed.php": "<?php\nnamespace Lib\\Support;\nclass Different {}\n",
  "src/Lib/Cache/composer.json": composerJson({ "psr-4": { "Lib\\Cache\\": "" } }),
  "src/Lib/Cache/Arr.php": [
    "<?php",
    "namespace Lib\\Cache;",
    "class Arr",
    "{",
    "    public static function first(array $items) { return null; }",
    "}",
    "",
  ].join("\n"),
  [STORE]: [
    "<?php",
    "namespace Lib\\Cache;",
    "use Lib\\Support\\Arr;",
    "use Legacy\\OldThing;",
    "use Pusher\\Pusher;",
    "use function Lib\\Support\\helper;",
    "class Store",
    "{",
    "    public function head(array $items) { return Arr::first($items); }",
    "    public function make() { return new Arr(); }",
    "    public function typed(Arr $arr): void {}",
    "    public function old() { return new OldThing(); }",
    "    public function push() { return new Pusher(); }",
    "    public function help() { return helper(); }",
    "}",
    "",
  ].join("\n"),
  [ORDER]: [
    "<?php",
    "namespace Lib\\Cache;",
    "use Shared\\Thing;",
    "use Gone\\Item;",
    "use Legacy\\Old;",
    "use Old_\\Relic;",
    "use Lib\\Support\\Renamed;",
    "class Order",
    "{",
    "    public function thing() { return new Thing(); }",
    "    public function item() { return new Item(); }",
    "    public function old() { return new Old(); }",
    "    public function relic() { return new Relic(); }",
    "    public function renamed() { return new Renamed(); }",
    "}",
    "",
  ].join("\n"),
  "src/Lib/Shared/Thing.php": "<?php\nnamespace Shared;\nclass Thing {}\n",
  "shared/Thing.php": "<?php\nnamespace Shared;\nclass Thing {}\n",
  "gone/Item.php": "<?php\nnamespace Gone;\nclass Item {}\n",
  "src/Lib/Gone/Other.php": "<?php\nnamespace Gone;\nclass Other {}\n",
  "src/Lib/classmap/Old.php": "<?php\nnamespace Legacy;\nclass Old {}\n",
  "legacy/Old.php": "<?php\nnamespace Legacy;\nclass Old {}\n",
  [RELIC]: "<?php\nnamespace Old_;\nclass Relic {}\n",
  "legacy/OldThing.php": "<?php\nnamespace Legacy;\nclass OldThing {}\n",
  "tests/Fixtures/PusherStub.php": "<?php\nnamespace Pusher;\nclass Pusher {}\n",
};

/**
 * goto from each use in `Store`: the root's PSR-4, `files`, and classmap entries answer; the stub never does. From each
 * use in `Order`: the nearer manifest's PSR-4 and classmap copies, the root for a name the nearer one maps to no file and
 * for its PSR-0 entry, and nothing for a path whose file declares another class.
 */
export async function expectPhpNestedManifestGoto(index: ProjectIndex, root: string): Promise<void> {
  const project = { root, sources: PHP_NESTED_MANIFEST_FILES };
  const answers: Record<string, string> = {};
  for (const [file, line, token] of [
    [STORE, 3, "Arr"],
    [STORE, 9, "Arr"],
    [STORE, 9, "first"],
    [STORE, 10, "Arr"],
    [STORE, 11, "Arr"],
    [STORE, 4, "OldThing"],
    [STORE, 12, "OldThing"],
    [STORE, 6, "helper"],
    [STORE, 14, "helper"],
    [STORE, 5, "Pusher"],
    [STORE, 13, "Pusher"],
    [ORDER, 3, "Thing"],
    [ORDER, 10, "Thing"],
    [ORDER, 4, "Item"],
    [ORDER, 11, "Item"],
    [ORDER, 5, "Old"],
    [ORDER, 12, "Old"],
    [ORDER, 6, "Relic"],
    [ORDER, 13, "Relic"],
    [ORDER, 7, "Renamed"],
    [ORDER, 14, "Renamed"],
  ] as const) {
    answers[`${path.basename(file, ".php")} ${line} ${token}`] = await phpGotoAnswer(index, project, {
      file,
      line,
      token,
    });
  }
  expect(answers).toEqual({
    "Store 3 Arr": "src/Lib/Support/Arr.php:3",
    "Store 9 Arr": "src/Lib/Support/Arr.php:3",
    "Store 9 first": "src/Lib/Support/Arr.php:5",
    "Store 10 Arr": "src/Lib/Support/Arr.php:3",
    "Store 11 Arr": "src/Lib/Support/Arr.php:3",
    "Store 4 OldThing": "legacy/OldThing.php:3",
    "Store 12 OldThing": "legacy/OldThing.php:3",
    "Store 6 helper": "src/Lib/Support/helpers.php:3",
    "Store 14 helper": "src/Lib/Support/helpers.php:3",
    "Store 5 Pusher": "not_found",
    "Store 13 Pusher": "not_found",
    "Order 3 Thing": "src/Lib/Shared/Thing.php:3",
    "Order 10 Thing": "src/Lib/Shared/Thing.php:3",
    "Order 4 Item": "gone/Item.php:3",
    "Order 11 Item": "gone/Item.php:3",
    "Order 5 Old": "src/Lib/classmap/Old.php:3",
    "Order 12 Old": "src/Lib/classmap/Old.php:3",
    "Order 6 Relic": `${RELIC}:3`,
    "Order 13 Relic": `${RELIC}:3`,
    "Order 7 Renamed": "not_found",
    "Order 14 Renamed": "not_found",
  });
}

/**
 * References of the declarations `Store` reaches, of the same-named `Arr` of its own package, and of the test stub that
 * `Store`'s unbound `use` of `Pusher\Pusher` may or may not name.
 */
export async function expectPhpNestedManifestReferences(index: ProjectIndex, root: string): Promise<void> {
  const project = { root, sources: PHP_NESTED_MANIFEST_FILES };
  const complete = (sites: string[]): PhpReferencesAnswer => ({ state: "complete", reasons: [], affected: [], sites });
  const references = async (file: string, line: number, token: string): Promise<PhpReferencesAnswer> =>
    await phpReferencesAnswer(index, project, { file, line, token });
  expect(await references("src/Lib/Support/Arr.php", 3, "Arr")).toEqual(
    complete([
      "src/Lib/Cache/Store.php:10",
      "src/Lib/Cache/Store.php:11",
      "src/Lib/Cache/Store.php:3",
      "src/Lib/Cache/Store.php:9",
      "src/Lib/Support/Arr.php:3",
    ]),
  );
  expect(await references("src/Lib/Support/Arr.php", 5, "first")).toEqual(
    complete(["src/Lib/Cache/Store.php:9", "src/Lib/Support/Arr.php:5"]),
  );
  expect(await references("legacy/OldThing.php", 3, "OldThing")).toEqual(
    complete(["legacy/OldThing.php:3", "src/Lib/Cache/Store.php:12", "src/Lib/Cache/Store.php:4"]),
  );
  expect(await references("src/Lib/Support/helpers.php", 3, "helper")).toEqual(
    complete(["src/Lib/Cache/Store.php:14", "src/Lib/Cache/Store.php:6", "src/Lib/Support/helpers.php:3"]),
  );
  // The nearest package's own `Arr` is never the class `Store` imports.
  expect(await references("src/Lib/Cache/Arr.php", 3, "Arr")).toEqual(complete(["src/Lib/Cache/Arr.php:3"]));
  expect(await references("src/Lib/Cache/Arr.php", 5, "first")).toEqual(complete(["src/Lib/Cache/Arr.php:5"]));
  // No manifest maps `Pusher\` and nothing requires the stub, so the `use` binds nothing: whether `new Pusher()` names
  // the stub is unproven.
  const stub = ["tests/Fixtures/PusherStub.php:3"];
  expect(await references("tests/Fixtures/PusherStub.php", 3, "Pusher")).toEqual({
    state: "partial",
    reasons: ["unresolved_import"],
    affected: ["src/Lib/Cache/Store.php"],
    ...byEngine<Partial<PhpReferencesAnswer>>(
      "the reason of an open PHP list",
      { sites: ["src/Lib/Cache/Store.php:13", ...stub] },
      { sites: stub, unaccountedOccurrence: "src/Lib/Cache/Store.php:5:12" },
    ),
  });
  // The copies `Order` reaches through the nearer manifest have its uses; the root's copies have none.
  expect(await references("src/Lib/Shared/Thing.php", 3, "Thing")).toEqual(
    complete(["src/Lib/Cache/Order.php:10", "src/Lib/Cache/Order.php:3", "src/Lib/Shared/Thing.php:3"]),
  );
  expect(await references("shared/Thing.php", 3, "Thing")).toEqual(complete(["shared/Thing.php:3"]));
  expect(await references("src/Lib/classmap/Old.php", 3, "Old")).toEqual(
    complete(["src/Lib/Cache/Order.php:12", "src/Lib/Cache/Order.php:5", "src/Lib/classmap/Old.php:3"]),
  );
  expect(await references("legacy/Old.php", 3, "Old")).toEqual(complete(["legacy/Old.php:3"]));
  expect(await references("gone/Item.php", 3, "Item")).toEqual(
    complete(["gone/Item.php:3", "src/Lib/Cache/Order.php:11", "src/Lib/Cache/Order.php:4"]),
  );
  expect(await references(RELIC, 3, "Relic")).toEqual(
    complete([`${RELIC}:3`, "src/Lib/Cache/Order.php:13", "src/Lib/Cache/Order.php:6"]),
  );
  // The file on the root's path for `Lib\Support\Renamed` declares another class, which `Order` never uses.
  expect(await references("src/Lib/Support/Renamed.php", 3, "Different")).toEqual(
    complete(["src/Lib/Support/Renamed.php:3"]),
  );
}

/**
 * The detailed-graph edges from each method of `Store` and `Order`: none reaches the decoy `Arr`, the stub, or the
 * root's copies that the nearer manifest outranks. The file graph follows the PSR-4 and PSR-0 paths of the manifests
 * above, nearest first, and keeps an external edge for a classmap class and for a path that declares another class.
 */
export async function expectPhpNestedManifestGraph(index: ProjectIndex, root: string): Promise<void> {
  const project = { root, sources: PHP_NESTED_MANIFEST_FILES };
  const edges: Record<string, string[]> = {};
  for (const caller of ["head", "make", "typed", "old", "push", "help", "thing", "item", "relic", "renamed"]) {
    edges[caller] = await phpEdgesFrom(index, project, caller);
  }
  expect(edges).toEqual({
    head: ["calls src/Lib/Support/Arr.php#first", "uses src/Lib/Support/Arr.php#Arr"],
    make: ["instantiates src/Lib/Support/Arr.php#Arr", "uses src/Lib/Support/Arr.php#Arr"],
    typed: ["uses src/Lib/Support/Arr.php#Arr"],
    // `Store::old` and `Order::old` share the name.
    old: [
      "instantiates legacy/OldThing.php#OldThing",
      "instantiates src/Lib/classmap/Old.php#Old",
      "uses legacy/OldThing.php#OldThing",
      "uses src/Lib/classmap/Old.php#Old",
    ],
    push: [],
    help: ["calls src/Lib/Support/helpers.php#helper", "uses src/Lib/Support/helpers.php#helper"],
    thing: ["instantiates src/Lib/Shared/Thing.php#Thing", "uses src/Lib/Shared/Thing.php#Thing"],
    item: ["instantiates gone/Item.php#Item", "uses gone/Item.php#Item"],
    relic: [`instantiates ${RELIC}#Relic`, `uses ${RELIC}#Relic`],
    renamed: [],
  });
  const orderFile = path.join(root, ORDER);
  const fileEdges = index.graph.edges
    .filter((edge) => normalizePath(edge.from) === normalizePath(orderFile))
    .map(
      (edge) =>
        `${edge.raw} -> ${edge.to.type === "file" ? normalizePath(path.relative(root, edge.to.path)) : "external"}`,
    )
    .sort();
  expect(fileEdges).toEqual([
    "Gone\\Item -> gone/Item.php",
    `Legacy\\Old -> ${byEngine("the file where a PHP class should be", "external", "src/Lib/classmap/Old.php")}`,
    "Lib\\Support\\Renamed -> external",
    `Old_\\Relic -> ${RELIC}`,
    "Shared\\Thing -> src/Lib/Shared/Thing.php",
  ]);
}

/**
 * A rename of the imported `Arr` edits every use in `Store`; one of the decoy edits only its declaration; one of the stub
 * that an unbound `use` spells is unsafe.
 */
export async function expectPhpNestedManifestRenames(root: string): Promise<void> {
  expect(await phpRenameAnswer(root, { file: "src/Lib/Support/Arr.php", line: 3, name: "Arr" }, "Items")).toEqual({
    safe: false,
    edits: [
      "src/Lib/Cache/Store.php:10",
      "src/Lib/Cache/Store.php:11",
      "src/Lib/Cache/Store.php:3",
      "src/Lib/Cache/Store.php:9",
      "src/Lib/Support/Arr.php:3",
    ],
    unsafe: [
      'unsupported_syntax: The public type must have the same name as its source file. Rename the file to "src/Lib/Support/Items.php" too.',
    ],
  });
  expect(await phpRenameAnswer(root, { file: "src/Lib/Cache/Arr.php", line: 3, name: "Arr" }, "Items")).toEqual({
    safe: false,
    edits: ["src/Lib/Cache/Arr.php:3"],
    unsafe: [
      'unsupported_syntax: The public type must have the same name as its source file. Rename the file to "src/Lib/Cache/Items.php" too.',
    ],
  });
  expect(
    await phpRenameAnswer(root, { file: "tests/Fixtures/PusherStub.php", line: 3, name: "Pusher" }, "Notifier"),
  ).toEqual({
    safe: false,
    ...byEngine(
      "the reason of an open PHP list",
      {
        edits: ["src/Lib/Cache/Store.php:13", "tests/Fixtures/PusherStub.php:3"],
        unsafe: ["unresolved_reference: Reference coverage is partial (unresolved_import)."],
      },
      {
        edits: ["tests/Fixtures/PusherStub.php:3"],
        unsafe: ["unaccounted_occurrence:src/Lib/Cache/Store.php:5:12"],
      },
    ),
  });
  // A rename of the copy `Order` reaches edits its uses; one of the root's copy edits only its declaration.
  expect(await phpRenameAnswer(root, { file: "src/Lib/Shared/Thing.php", line: 3, name: "Thing" }, "Piece")).toEqual({
    safe: false,
    edits: ["src/Lib/Cache/Order.php:10", "src/Lib/Cache/Order.php:3", "src/Lib/Shared/Thing.php:3"],
    unsafe: [
      'unsupported_syntax: The public type must have the same name as its source file. Rename the file to "src/Lib/Shared/Piece.php" too.',
    ],
  });
  expect(await phpRenameAnswer(root, { file: "shared/Thing.php", line: 3, name: "Thing" }, "Piece")).toEqual({
    safe: false,
    edits: ["shared/Thing.php:3"],
    unsafe: [
      'unsupported_syntax: The public type must have the same name as its source file. Rename the file to "shared/Piece.php" too.',
    ],
  });
}
