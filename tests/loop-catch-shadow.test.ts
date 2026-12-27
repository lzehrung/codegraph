import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { normalizePath } from "../src/util/paths.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { byEngine } from "./helpers/engine.js";
import { snapshotOf } from "./helpers/warm-builds.js";

/**
 * A catch parameter and a `for` loop's variables bind in their own block: a call through one is not a call of the
 * same-named import or parameter, a rename of the import leaves it alone, and a call outside the block still reaches
 * what it reached before. Every form names its binding `helper`, like the import.
 */
type Place = { marker: string; occurrence?: number };
type Declaration = {
  place: Place;
  /** A shorthand pattern (`{ helper }`) keeps its key when renamed: `helper: renamed`. */
  shorthand?: true;
};
type Use = {
  place: Place;
  /** The declaration that binds this use while the declarations are named `helper`; absent: the import. */
  binds?: Place;
  /** False for a read that is not a call (a loop header that assigns the name). */
  call?: false;
};
type Form = {
  /** The function that holds the form; every call in it comes from this caller. */
  caller: string;
  /** The loop variables, catch parameters, and parameters that the form names `helper`. */
  declarations: Declaration[];
  uses: Use[];
};
type Fixture = { main: string; lib: string; files: Record<string, string>; forms: Form[] };

const decl = (marker: string, shorthand?: true): Declaration => ({
  place: { marker },
  ...(shorthand ? { shorthand } : {}),
});
const call = (marker: string, binds?: string, occurrence?: number): Use => ({
  place: { marker, ...(occurrence ? { occurrence } : {}) },
  ...(binds ? { binds: { marker: binds } } : {}),
});

const ECMASCRIPT_FORMS: Form[] = [
  {
    caller: "viaCatch",
    declarations: [decl("decl:catch")],
    uses: [call("use:catch", "decl:catch"), call("outside:catch")],
  },
  {
    caller: "viaCatchPattern",
    declarations: [decl("decl:catchPattern", true)],
    uses: [call("use:catchPattern", "decl:catchPattern"), call("outside:catchPattern")],
  },
  {
    caller: "viaOf",
    declarations: [decl("decl:of")],
    uses: [call("use:of", "decl:of"), call("outside:of")],
  },
  {
    caller: "viaIn",
    declarations: [decl("decl:in")],
    uses: [call("use:in", "decl:in"), call("outside:in")],
  },
  {
    caller: "viaPattern",
    declarations: [decl("decl:pattern", true)],
    uses: [call("use:pattern", "decl:pattern"), call("outside:pattern")],
  },
  {
    // A loop body that is one statement without braces: the loop variable still covers it.
    caller: "viaBareOf",
    declarations: [decl("decl:bareOf")],
    uses: [call("use:bareOf", "decl:bareOf", 2), call("outside:bareOf")],
  },
  {
    caller: "viaBareIn",
    declarations: [decl("decl:bareIn")],
    uses: [call("use:bareIn", "decl:bareIn", 2), call("outside:bareIn")],
  },
  {
    // A `var` binds in the function, so the call after the loop is the loop variable's too.
    caller: "viaVar",
    declarations: [decl("decl:var")],
    uses: [call("use:var", "decl:var"), call("after:var", "decl:var")],
  },
  {
    // Without a declaration keyword the header assigns the import binding and declares nothing.
    caller: "viaAssignment",
    declarations: [],
    uses: [{ ...call("assign"), call: false }, call("use:assign")],
  },
  {
    // A header that assigns an array pattern keeps the parameter it assigns; it declares nothing.
    caller: "viaArrayAssign",
    declarations: [decl("decl:arrayAssign")],
    uses: [
      { ...call("assign:arrayAssign", "decl:arrayAssign"), call: false },
      call("use:arrayAssign", "decl:arrayAssign", 2),
    ],
  },
  {
    // The same header with a keyword declares a new variable, and the parameter is not involved.
    caller: "viaArrayDeclare",
    declarations: [decl("decl:arrayDeclare")],
    uses: [call("use:arrayDeclare", "decl:arrayDeclare", 2), call("outside:arrayDeclare")],
  },
  {
    // The loop variable shadows the parameter inside the loop; the call after the loop is the parameter's.
    caller: "nestedParam",
    declarations: [decl("decl:nestedParam"), decl("decl:nestedLoop")],
    uses: [call("use:nestedLoop", "decl:nestedLoop"), call("after:nestedParam", "decl:nestedParam")],
  },
  {
    // Each call reaches the innermost loop variable that covers it.
    caller: "nestedLoops",
    declarations: [decl("decl:outerLoop"), decl("decl:innerLoop")],
    uses: [
      call("use:outerLoop", "decl:outerLoop"),
      call("use:innerLoop", "decl:innerLoop"),
      call("after:innerLoop", "decl:outerLoop"),
      call("outside:nestedLoops"),
    ],
  },
  {
    // The variable of a plain `for` header covers its loop; after the loop the import answers again.
    caller: "viaFor",
    declarations: [decl("decl:for")],
    uses: [call("use:for", "decl:for"), call("outside:for")],
  },
  {
    // Two loops in one function bind two variables.
    caller: "viaTwoFors",
    declarations: [decl("decl:firstFor"), decl("decl:secondFor")],
    uses: [call("use:firstFor", "decl:firstFor"), call("use:secondFor", "decl:secondFor"), call("outside:twoFors")],
  },
  {
    // A closure in the header and one in the body read the header's variable.
    caller: "viaForClosures",
    declarations: [decl("decl:forClosures")],
    uses: [
      call("use:headerClosure", "decl:forClosures"),
      call("use:bodyClosure", "decl:forClosures"),
      call("outside:forClosures"),
    ],
  },
  {
    // A `let` in the body block is another variable; the header's condition still reads the header's.
    caller: "viaForBodyLet",
    declarations: [decl("decl:forHead"), decl("decl:forBody")],
    uses: [
      { ...call("test:forHead", "decl:forHead", 2), call: false },
      call("use:forBody", "decl:forBody"),
      call("outside:forBody"),
    ],
  },
  {
    caller: "viaBareFor",
    declarations: [decl("decl:bareFor")],
    uses: [call("use:bareFor", "decl:bareFor", 2), call("outside:bareFor")],
  },
  {
    // A `var` header declares in the function, so the call after the loop is the loop variable's too.
    caller: "viaForVar",
    declarations: [decl("decl:forVar")],
    uses: [call("use:forVar", "decl:forVar"), call("after:forVar", "decl:forVar")],
  },
  {
    // A header without a declaration keyword assigns the parameter and declares nothing.
    caller: "viaForAssign",
    declarations: [decl("decl:forAssign")],
    uses: [{ ...call("assign:forAssign", "decl:forAssign"), call: false }, call("after:forAssign", "decl:forAssign")],
  },
  {
    caller: "nestedFors",
    declarations: [decl("decl:outerFor"), decl("decl:innerFor")],
    uses: [
      call("use:outerFor", "decl:outerFor"),
      call("use:innerFor", "decl:innerFor"),
      call("after:innerFor", "decl:outerFor"),
      call("outside:nestedFors"),
    ],
  },
  {
    // A loop at the top of the module binds in the loop, not in the module. Module-level calls have no caller symbol.
    caller: "",
    declarations: [decl("decl:moduleFor")],
    uses: [call("use:moduleFor", "decl:moduleFor"), call("outside:moduleFor")],
  },
];

type ScriptLanguage = "js" | "jsx" | "ts" | "tsx";

function ecmascript(language: ScriptLanguage): Fixture {
  const typed = language === "ts" || language === "tsx";
  const lib = typed ? "lib.ts" : "lib.js";
  const first = typed ? "fns[0]!" : "fns[0]";
  const param = (name: string, type: string): string => (typed ? `${name}: ${type}` : name);
  const main = [
    `import { helper } from "${typed ? "./lib" : "./lib.js"}"; // import`,
    typed ? "declare const fns: Array<() => number>;" : "const fns = [() => 1];",
    "export function viaCatch() {",
    "  try {",
    `    ${first}();`,
    "  } catch (helper) { // decl:catch",
    "    helper(); // use:catch",
    "  }",
    "  return helper(); // outside:catch",
    "}",
    "export function viaCatchPattern() {",
    "  try {",
    `    throw { helper: ${first} };`,
    "  } catch ({ helper }) { // decl:catchPattern",
    "    helper(); // use:catchPattern",
    "  }",
    "  return helper(); // outside:catchPattern",
    "}",
    "export function viaOf() {",
    "  for (const helper of fns) { // decl:of",
    "    helper(); // use:of",
    "  }",
    "  return helper(); // outside:of",
    "}",
    "export function viaIn() {",
    "  for (const helper in fns) { // decl:in",
    "    helper(); // use:in",
    "  }",
    "  return helper(); // outside:in",
    "}",
    "export function viaPattern() {",
    `  for (const { helper } of [{ helper: ${first} }]) { // decl:pattern`,
    "    helper(); // use:pattern",
    "  }",
    "  return helper(); // outside:pattern",
    "}",
    "export function viaBareOf() {",
    "  for (const helper of fns) helper(); // decl:bareOf use:bareOf",
    "  return helper(); // outside:bareOf",
    "}",
    "export function viaBareIn() {",
    "  for (const helper in fns) helper(); // decl:bareIn use:bareIn",
    "  return helper(); // outside:bareIn",
    "}",
    "export function viaVar() {",
    "  for (var helper of fns) { // decl:var",
    "    helper(); // use:var",
    "  }",
    "  return helper(); // after:var",
    "}",
    "export function viaAssignment() {",
    "  for (helper of fns) { // assign",
    "    helper(); // use:assign",
    "  }",
    "  return 0;",
    "}",
    `export function viaArrayAssign(${param("helper", "() => number")}, ${param("input", "Array<[() => number]>")}) { // decl:arrayAssign`,
    "  for ([helper] of input) helper(); // assign:arrayAssign use:arrayAssign",
    "  return 0;",
    "}",
    `export function viaArrayDeclare(${param("input", "Array<[() => number]>")}) {`,
    "  for (const [helper] of input) helper(); // decl:arrayDeclare use:arrayDeclare",
    "  return helper(); // outside:arrayDeclare",
    "}",
    `export function nestedParam(${param("helper", "() => number")}) { // decl:nestedParam`,
    "  for (const helper of fns) { // decl:nestedLoop",
    "    helper(); // use:nestedLoop",
    "  }",
    "  return helper(); // after:nestedParam",
    "}",
    "export function nestedLoops() {",
    "  for (const helper of fns) { // decl:outerLoop",
    "    helper(); // use:outerLoop",
    "    for (const helper of fns) { // decl:innerLoop",
    "      helper(); // use:innerLoop",
    "    }",
    "    helper(); // after:innerLoop",
    "  }",
    "  return helper(); // outside:nestedLoops",
    "}",
    "export function viaFor() {",
    `  for (let helper = ${first}, n = 0; n < 1; n++) { // decl:for`,
    "    helper(); // use:for",
    "  }",
    "  return helper(); // outside:for",
    "}",
    "export function viaTwoFors() {",
    `  for (let helper = ${first}, n = 0; n < 1; n++) { // decl:firstFor`,
    "    helper(); // use:firstFor",
    "  }",
    `  for (let helper = ${first}, n = 0; n < 1; n++) { // decl:secondFor`,
    "    helper(); // use:secondFor",
    "  }",
    "  return helper(); // outside:twoFors",
    "}",
    "export function viaForClosures() {",
    typed ? "  const queue: unknown[] = [];" : "  const queue = [];",
    `  for (let helper = ${first}, // decl:forClosures`,
    "    n = [() => helper()].length; // use:headerClosure",
    "    n < 2; n++) {",
    "    queue.push(() => helper()); // use:bodyClosure",
    "  }",
    "  return helper(); // outside:forClosures",
    "}",
    "export function viaForBodyLet() {",
    `  for (let helper = ${first}; helper; ) { // decl:forHead test:forHead`,
    `    let helper = ${first}; // decl:forBody`,
    "    helper(); // use:forBody",
    "    break;",
    "  }",
    "  return helper(); // outside:forBody",
    "}",
    "export function viaBareFor() {",
    `  for (let helper = ${first}, n = 0; n < 1; n++) helper(); // decl:bareFor use:bareFor`,
    "  return helper(); // outside:bareFor",
    "}",
    "export function viaForVar() {",
    `  for (var helper = ${first}, n = 0; n < 1; n++) { // decl:forVar`,
    "    helper(); // use:forVar",
    "  }",
    "  return helper(); // after:forVar",
    "}",
    `export function viaForAssign(${param("helper", "() => number")}) { // decl:forAssign`,
    `  for (helper = ${first}; fns.length > 9; ) break; // assign:forAssign`,
    "  return helper(); // after:forAssign",
    "}",
    "export function nestedFors() {",
    `  for (let helper = ${first}, n = 0; n < 1; n++) { // decl:outerFor`,
    "    helper(); // use:outerFor",
    `    for (let helper = ${first}, m = 0; m < 1; m++) { // decl:innerFor`,
    "      helper(); // use:innerFor",
    "    }",
    "    helper(); // after:innerFor",
    "  }",
    "  return helper(); // outside:nestedFors",
    "}",
    `for (let helper = ${first}, n = 0; n < 1; n++) { // decl:moduleFor`,
    "  helper(); // use:moduleFor",
    "}",
    "helper(); // outside:moduleFor",
    "",
  ].join("\n");
  const source = typed
    ? "export function helper(): number { return 1; }\n"
    : "export function helper() { return 1; }\n";
  return {
    main: `main.${language}`,
    lib,
    files: { [`main.${language}`]: main, [lib]: source },
    forms: ECMASCRIPT_FORMS,
  };
}

/** A Vue or Svelte component whose script is the TypeScript fixture. */
function component(language: "vue" | "svelte"): Fixture {
  const script = ecmascript("ts");
  const main = ['<script lang="ts">', script.files[script.main]!, "</script>", ""].join("\n");
  const files = { [`main.${language}`]: main, [script.lib]: script.files[script.lib]! };
  return { ...script, main: `main.${language}`, files };
}

const buildOptions = { cache: "off" as const, threads: 1, useNativeWorkers: false };

type Site = { file: string; line: number; column: number };
type Answer = { goto?: string; edges?: string[]; state?: string; sites?: string[] };
const key = (site: Site): string => `${normalizePath(site.file)}:${site.line}:${site.column}`;

/** The markers a line's trailing comment names; one comment can name several places on its line. */
const markersOf = (text: string): string[] => (text.split("// ")[1] ?? "").trim().split(/\s+/);

function siteOf(file: string, source: string, place: Place): Site {
  const lines = source.split("\n");
  const line = lines.findIndex((text) => markersOf(text).includes(place.marker)) + 1;
  if (!line) throw new Error(`${file}: no marker ${place.marker}`);
  let column = -1;
  for (let seen = 0; seen < (place.occurrence ?? 1); seen += 1) column = lines[line - 1]!.indexOf("helper", column + 1);
  if (column < 0) throw new Error(`${file}: no helper at ${place.marker}`);
  return { file, line, column: column + 1 };
}

/** The UTF-16 offset of a site, which the detailed graph puts at the end of the id of the node declared there. */
function offsetOf(source: string, site: Site): number {
  const before = source.split("\n").slice(0, site.line - 1);
  return before.reduce((total, line) => total + line.length + 1, 0) + site.column - 1;
}

const samePlace = (left: Place, right: Place): boolean =>
  left.marker === right.marker && (left.occurrence ?? 1) === (right.occurrence ?? 1);

it.each(["js", "jsx", "ts", "tsx", "vue", "svelte"] as const)(
  "binds %s catch and loop variables in their block and keeps warm builds equal to cold ones",
  async (language) => {
    const fixture = language === "vue" || language === "svelte" ? component(language) : ecmascript(language);
    const root = await mkTmpDir("cg-loop-catch-shadow-");
    const cacheDir = await mkTmpDir("cg-loop-catch-shadow-cache-");
    const mainFile = normalizePath(path.join(root, fixture.main));
    const libFile = normalizePath(path.join(root, fixture.lib));
    const original = fixture.files[fixture.main]!;
    const libSource = fixture.files[fixture.lib]!;
    const at = (place: Place): Site => siteOf(mainFile, original, place);
    const libDeclaration: Site = { file: libFile, line: 1, column: libSource.indexOf("helper") + 1 };
    const libKey = key(libDeclaration);
    const importSite = at({ marker: "import" });
    const declarations = fixture.forms.flatMap((form) => form.declarations);
    const uses = fixture.forms.flatMap((form) => form.uses.map((use) => ({ form, use })));
    const options = { ...buildOptions, cache: "disk" as const, cacheDir };
    /** The graph id of a declaration, which names the node exactly: its file, its name, and where it starts. */
    const nodeIdOf = (site: Site): string =>
      `${path.basename(site.file)}::helper::${offsetOf(site.file === mainFile ? original : libSource, site)}`;

    /** What every consumer says about each site; a warm build must give the cold build's answer. */
    const answers = async (index: ProjectIndex): Promise<Record<string, Answer | string>> => {
      const graph = await buildSymbolGraphDetailed(index);
      const result: Record<string, Answer | string> = {};
      const sites = [...declarations.map(({ place }) => at(place)), ...uses.map(({ use }) => at(use.place))];
      for (const site of sites) {
        const found = await goToDefinition(index, site);
        const edges = graph.edges
          .filter((edge) => edge.site && key({ file: edge.site.file, ...edge.site.range.start }) === key(site))
          .map((edge) => `${edge.label}:${graph.nodes.get(edge.from)?.name}->${edge.to.split("/").at(-1)}`);
        result[key(site)] = {
          goto:
            found.status === "ok"
              ? key({ file: found.definition.file, ...found.definition.range.start })
              : found.status,
          edges,
        };
      }
      const targets = [libDeclaration, ...declarations.map(({ place }) => at(place))];
      for (const target of targets) {
        const refs = await findReferences(index, target);
        result[`refs:${key(target)}`] =
          refs.status === "ok"
            ? {
                state: refs.referenceCoverage.state,
                sites: refs.references.map((ref) => key({ file: ref.file, ...ref.range.start })).sort(),
              }
            : refs.status;
      }
      return result;
    };

    // A component keeps its project with the TypeScript engine.
    const isScript = language !== "vue" && language !== "svelte";
    const isProven = !isScript || byEngine("a caught value", true, false);

    /** What the language proves when the variables are named `helper` (shadowed) or `helpex`. */
    const expected = (shadowed: boolean): Record<string, Answer> => {
      const result: Record<string, Answer> = {};
      const importSites = [libKey, key(importSite)];
      for (const form of fixture.forms) {
        for (const declaration of form.declarations) {
          const declared = key(at(declaration.place));
          const bound = shadowed ? form.uses.filter((use) => use.binds && samePlace(use.binds, declaration.place)) : [];
          result[declared] = { goto: declared, edges: [] };
          result[`refs:${declared}`] = {
            state: "complete",
            sites: [declared, ...bound.map((use) => key(at(use.place)))].sort(),
          };
        }
        for (const use of form.uses) {
          const binder = shadowed && use.binds ? at(use.binds) : undefined;
          const target = binder ?? libDeclaration;
          const useKey = key(at(use.place));
          result[useKey] = {
            goto: key(target),
            edges: use.call === false || !form.caller ? [] : [`calls:${form.caller}->${nodeIdOf(target)}`],
          };
          if (!binder) importSites.push(useKey);
        }
      }
      const isListed = isProven || !shadowed;
      result[`refs:${libKey}`] = { state: isListed ? "complete" : "partial", sites: importSites.sort() };
      return result;
    };

    const check = async (index: ProjectIndex, shadowed: boolean, phase: string): Promise<void> => {
      const got = await answers(index);
      for (const [site, answer] of Object.entries(expected(shadowed)))
        expect(got[site], `${phase}: ${site}`).toEqual(answer);
    };
    const retarget = (text: string, to: string): string =>
      text
        .split("\n")
        .map((line) => (/\/\/ decl:/.test(line) ? line.replace("helper", to) : line))
        .join("\n");

    try {
      for (const [name, text] of Object.entries(fixture.files)) await fs.writeFile(path.join(root, name), text);
      const cold = await buildProjectIndex(root, buildOptions);
      await check(cold, true, "cold shadowed");

      // A rename of the import edits the sites that reach it; a rename of a variable edits its own sites, and keeps
      // the key of a shorthand pattern.
      const snapshot = await snapshotOf(root, cold);
      const renameEdits = async (site: Site): Promise<Map<string, string>> => {
        const found = await goToDefinition(cold, site);
        if (found.status !== "ok") throw new Error(`no definition at ${key(site)}`);
        const preview = await previewRenameInSnapshot(snapshot, {
          root,
          handle: symbolId(found.definition),
          newName: "renamed",
        });
        expect(preview.safe, key(site)).toBe(isProven || site !== libDeclaration);
        return new Map(
          preview.edits.map((edit) => [key({ file: path.join(root, edit.file), ...edit.range.start }), edit.newText]),
        );
      };
      const want = expected(true);
      expect([...(await renameEdits(libDeclaration)).keys()].sort()).toEqual(want[`refs:${libKey}`]?.sites);
      for (const declaration of declarations) {
        const declared = key(at(declaration.place));
        const edits = await renameEdits(at(declaration.place));
        expect([...edits.keys()].sort(), declared).toEqual(want[`refs:${declared}`]?.sites);
        for (const [editSite, text] of edits) {
          const expectedText = editSite === declared && declaration.shorthand ? "helper: renamed" : "renamed";
          expect(text, `${declared} edit at ${editSite}`).toBe(expectedText);
        }
      }

      // A warm build with nothing changed answers as the cold build does.
      await buildProjectIndex(root, options);
      expect(await answers(await buildProjectIndexIncremental(root, options))).toEqual(await answers(cold));

      // Naming the variables differently hands every call back to the import, warm and cold alike.
      await fs.writeFile(mainFile, retarget(original, "helpex"));
      const coldRetargeted = await buildProjectIndex(root, buildOptions);
      await check(coldRetargeted, false, "cold retargeted");
      expect(await answers(await buildProjectIndexIncremental(root, options))).toEqual(await answers(coldRetargeted));
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      expect(await answers(await buildProjectIndex(root, options))).toEqual(await answers(coldRetargeted));

      // Restoring the declarations restores the shadows.
      await fs.writeFile(mainFile, original);
      const coldRestored = await buildProjectIndex(root, buildOptions);
      await check(coldRestored, true, "cold restored");
      expect(await answers(await buildProjectIndexIncremental(root, options))).toEqual(await answers(coldRestored));
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  },
  120_000,
);

it("binds labeled, const and module-level var headers of plain for loops", async () => {
  const lines = [
    "outer: for (let at = 0; at < 3; at++) {", // 1
    "  inner: for (let at = 9; at > 0; at--) { if (at) continue outer; }", // 2
    "  if (at) break outer;", // 3
    "}", // 4
    "for (const at = { n: 0 }; at.n < 2; at.n++) {}", // 5
    "for (var total = 0; total < 2; total++) {}", // 6
    "for (var total = 5; total < 9; total++) {}", // 7
    "export const at = total;", // 8
    "",
  ];
  // Every spelling on a line, with the line of its declaration. Both `var total` headers name one module variable.
  const expected = [
    { name: "at", uses: [1, 1, 1], declared: 1 },
    { name: "at", uses: [2, 2, 2, 2], declared: 2 },
    { name: "at", uses: [3], declared: 1 },
    { name: "at", uses: [5, 5, 5], declared: 5 },
    { name: "at", uses: [8], declared: 8 },
  ];
  const root = await mkTmpDir("cg-plain-for-headers-");
  const file = normalizePath(path.join(root, "main.js"));
  await fs.writeFile(file, lines.join("\n"));
  const index = await buildProjectIndex(root, buildOptions);
  const targets = async (line: number, name: string): Promise<Array<number | string>> => {
    const found: Array<number | string> = [];
    for (const match of lines[line - 1]!.matchAll(new RegExp(`\\b${name}\\b`, "gu"))) {
      const result = await goToDefinition(index, { file, line, column: match.index + 1 });
      found.push(result.status === "ok" ? result.definition.range.start.line : result.status);
    }
    return found;
  };
  for (const { name, uses, declared } of expected) {
    expect(await targets(uses[0]!, name), `line ${uses[0]}`).toEqual(uses.map(() => declared));
  }
  const totals = [...(await targets(6, "total")), ...(await targets(7, "total")), ...(await targets(8, "total"))];
  // A question on a declaration answers with that one of the two.
  const isOwn = byEngine("a variable with two declarations", false, true);
  expect(totals).toEqual([6, 6, 6, isOwn ? 7 : 6, 6, 6, 6]);
});
