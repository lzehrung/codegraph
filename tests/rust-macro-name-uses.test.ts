import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { normalizePath } from "../src/util/paths.js";
import { withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf } from "./helpers/warm-builds.js";

/**
 * The tokens of a macro are not parsed, so a `name =` label and a `{name}` format capture may name a variable without
 * being a use of it. A local or parameter they may name keeps partial references and an unsafe rename. Nothing else
 * changes: no reference is added or dropped (a write inside a macro stays a reference), and a function, constant, or
 * static of that spelling, or a variable of another function, keeps its answer.
 */
const lines = [
  "pub fn labeled(dest: &str) -> String { // case:labeled",
  '    format!("{dest}", dest = dest)',
  "}",
  "pub fn captured() -> String { // case:captured",
  '    let dest = String::from("x");',
  '    println!("{dest:?}");',
  "    dest.clone()",
  "}",
  "pub fn width() -> String { // case:width",
  "    let width = 4;",
  '    format!("{:width$}", 1)',
  "}",
  "pub fn positional() -> String { // case:positional",
  '    let dest = String::from("x");',
  '    println!("{}", dest);',
  "    dest.clone()",
  "}",
  "pub fn control() -> usize { // case:control",
  '    let dest = String::from("x");',
  "    dest.len()",
  "}",
  "pub fn named_value(out: &mut String, dest: &str) { // case:named",
  "    use std::fmt::Write;",
  '    write!(out, "{d}", d = dest).unwrap();',
  "}",
  "pub fn escaped() -> String { // case:escaped",
  '    let dest = String::from("x");',
  '    format!("{{dest}} {}", dest)',
  "}",
  "pub fn shadowed() -> usize { // case:shadowed",
  "    let dest = 1;",
  "    {",
  '        let dest = String::from("y");',
  '        println!("{dest}");',
  "    }",
  "    dest + 1",
  "}",
  "pub fn sign(positive: bool) -> &'static str { // case:sign",
  '    if positive { "+" } else { "-" }',
  "}",
  "pub fn signed(positive: bool) -> String {",
  '    format!("{sign}{}", 1, sign = sign(positive))',
  "}",
  "const LIMIT: usize = 3; // case:limit",
  "static COUNT: usize = 4; // case:count",
  "pub fn items() -> String {",
  '    format!("{LIMIT}{COUNT}", LIMIT = LIMIT, COUNT = COUNT)',
  "}",
  "static mut TOTAL: i32 = 0; // case:total",
  "pub fn mutate() -> i32 {",
  "    assert!(unsafe { TOTAL = 1; TOTAL == 1 });",
  "    unsafe { TOTAL = 2; TOTAL }",
  "}",
  "pub fn local_write() -> i32 { // case:write",
  "    let mut total = 0;",
  "    assert!({ total = 1; total == 1 });",
  "    total",
  "}",
  "pub fn closure_scope() -> usize { // case:closure",
  '    let dest = String::from("x");',
  '    let show = |dest: &str| format!("{dest}");',
  '    show("y").len() + dest.len()',
  "}",
  "pub fn rebound(err: &str) -> String { // case:rebound",
  '    let err = format!("failed: {err}");',
  "    err",
  "}",
  "pub fn nested(result: String) -> String { // case:nested",
  "    let err = result;",
  "    {",
  '        let err = format!("failed: {err}");',
  "        return err;",
  "    }",
  "}",
  "pub fn label_init(err: i32) -> i32 { // case:labelInit",
  "    let err = event!(err = 1);",
  "    err",
  "}",
  "pub fn label_only() -> i32 { // case:labelOnly",
  "    let err = event!(err = 1);",
  "    err",
  "}",
  "pub fn raw_overlap(gen: &str) -> String { // case:raw",
  "    let r#gen = gen.to_uppercase();",
  '    format!("{gen}")',
  "}",
  "pub fn raw_parameter(r#type: &str) -> String { // case:rawParam",
  '    format!("{type}")',
  "}",
  "pub fn compared(text: &str) { // case:compared",
  '    assert_eq!(text, "{text}");',
  "}",
  "struct MacroConfig { label: &'static str }",
  "fn macro_fields(config: MacroConfig) -> String { // case:macroFields",
  '    let label = format!("first-{}", config.label);',
  '    let label = format!("second-{}-{}", config./* field */ label, label);',
  '    format!("{}-{}", config.label, label)',
  "}",
  "fn parsed_field(config: MacroConfig) -> String { // case:parsedField",
  "    let label = String::from(config.label);",
  "    label",
  "}",
  "fn macro_field_only(mut x: MacroConfig) -> String { // case:macroFieldOnly",
  '    let label = "unused";',
  '    assert!({ x.label = "changed"; true });',
  '    format!("{}", x.label)',
  "}",
  "fn macro_bare_label() -> String { // case:macroBareLabel",
  '    let label = "read";',
  '    format!("{}", label)',
  "}",
  "",
];
const source = lines.join("\n");
const buildOptions = { cache: "off" as const, threads: 1, useNativeWorkers: false };

type Case = {
  name: string;
  /** The case marker of the lines the case reads; defaults to the name. */
  marker?: string;
  /** The line after the case marker that declares the name, and the 1-based occurrence of it on that line. */
  declaration: { offset: number; token: string; occurrence?: number };
  coverage: "complete" | "partial";
  /** The other sites of the name, as line offsets from the marker and the occurrence of the token on that line. */
  references: Array<{ offset: number; occurrence: number }>;
};

const cases: Case[] = [
  // A variable that a `name =` label or a `{name}` capture may name: partial. The label stays a reference.
  {
    name: "labeled",
    declaration: { offset: 0, token: "dest" },
    coverage: "partial",
    references: [
      { offset: 1, occurrence: 2 },
      { offset: 1, occurrence: 3 },
    ],
  },
  {
    name: "captured",
    declaration: { offset: 1, token: "dest" },
    coverage: "partial",
    references: [{ offset: 3, occurrence: 1 }],
  },
  {
    name: "width",
    declaration: { offset: 1, token: "width" },
    coverage: "partial",
    references: [],
  },
  // A write inside a macro is a reference, and the variable stays partial because the tokens are not parsed.
  {
    name: "local write",
    marker: "write",
    declaration: { offset: 1, token: "total" },
    coverage: "partial",
    references: [
      { offset: 2, occurrence: 1 },
      { offset: 2, occurrence: 2 },
      { offset: 3, occurrence: 1 },
    ],
  },
  // A string argument that is no format template is not told from one: the accepted over-report.
  {
    name: "compared",
    declaration: { offset: 0, token: "text" },
    coverage: "partial",
    references: [{ offset: 1, occurrence: 1 }],
  },
  // Controls: a macro that spells the name only as an argument, none at all, a label of another name, literal braces.
  {
    name: "positional",
    declaration: { offset: 1, token: "dest" },
    coverage: "complete",
    references: [
      { offset: 2, occurrence: 1 },
      { offset: 3, occurrence: 1 },
    ],
  },
  {
    name: "control",
    declaration: { offset: 1, token: "dest" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 1 }],
  },
  {
    name: "named",
    declaration: { offset: 0, token: "dest" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 1 }],
  },
  {
    name: "escaped",
    declaration: { offset: 1, token: "dest" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 2 }],
  },
  // A function, constant, or static of that spelling is no variable: answers as before, the label a reference of it.
  {
    name: "sign",
    declaration: { offset: 0, token: "sign" },
    coverage: "complete",
    references: [
      { offset: 4, occurrence: 2 },
      { offset: 4, occurrence: 3 },
    ],
  },
  {
    name: "limit",
    declaration: { offset: 0, token: "LIMIT" },
    coverage: "complete",
    references: [
      { offset: 3, occurrence: 2 },
      { offset: 3, occurrence: 3 },
    ],
  },
  {
    name: "count",
    declaration: { offset: 0, token: "COUNT" },
    coverage: "complete",
    references: [
      { offset: 2, occurrence: 2 },
      { offset: 2, occurrence: 3 },
    ],
  },
  // A static written inside a macro keeps that write, and a rename edits it.
  {
    name: "total",
    declaration: { offset: 0, token: "TOTAL" },
    coverage: "complete",
    references: [
      { offset: 2, occurrence: 1 },
      { offset: 2, occurrence: 2 },
      { offset: 3, occurrence: 1 },
      { offset: 3, occurrence: 2 },
    ],
  },
  // The capture names the closure's parameter; the same-named local that encloses the closure is not in its scope.
  {
    name: "closure outer local",
    marker: "closure",
    declaration: { offset: 1, token: "dest" },
    coverage: "complete",
    references: [{ offset: 3, occurrence: 1 }],
  },
  {
    name: "closure parameter",
    marker: "closure",
    declaration: { offset: 2, token: "dest" },
    coverage: "partial",
    references: [],
  },
  // A `let` binds after its own initializer: the capture inside it names the parameter or binding that it shadows.
  {
    name: "rebound parameter",
    marker: "rebound",
    declaration: { offset: 0, token: "err" },
    coverage: "partial",
    references: [],
  },
  {
    name: "rebound local",
    marker: "rebound",
    declaration: { offset: 1, token: "err" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 1 }],
  },
  {
    name: "outer local",
    marker: "nested",
    declaration: { offset: 1, token: "err" },
    coverage: "partial",
    references: [],
  },
  {
    name: "inner local",
    marker: "nested",
    declaration: { offset: 3, token: "err" },
    coverage: "complete",
    references: [{ offset: 4, occurrence: 1 }],
  },
  // A label in an initializer may name the binding in force there, and is a reference of the binding found for it.
  {
    name: "label in initializer, earlier parameter",
    marker: "labelInit",
    declaration: { offset: 0, token: "err" },
    coverage: "partial",
    references: [],
  },
  {
    name: "label in initializer, new local",
    marker: "labelInit",
    declaration: { offset: 1, token: "err" },
    coverage: "partial",
    references: [
      { offset: 1, occurrence: 2 },
      { offset: 2, occurrence: 1 },
    ],
  },
  {
    name: "label in initializer, no earlier binding",
    marker: "labelOnly",
    declaration: { offset: 1, token: "err" },
    coverage: "partial",
    references: [
      { offset: 1, occurrence: 2 },
      { offset: 2, occurrence: 1 },
    ],
  },
  // `r#gen` and `gen` are one identifier: the capture names the raw local, and the parameter it shadows stays complete.
  {
    name: "raw outer parameter",
    marker: "raw",
    declaration: { offset: 0, token: "gen" },
    coverage: "complete",
    references: [{ offset: 1, occurrence: 2 }],
  },
  {
    name: "raw local",
    marker: "raw",
    declaration: { offset: 1, token: "r#gen" },
    coverage: "partial",
    references: [],
  },
  {
    name: "raw parameter",
    marker: "rawParam",
    declaration: { offset: 0, token: "r#type" },
    coverage: "partial",
    references: [],
  },
  {
    name: "previous local beside a macro field",
    marker: "macroFields",
    declaration: { offset: 1, token: "label" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 3 }],
  },
  {
    name: "pending local beside a macro field",
    marker: "macroFields",
    declaration: { offset: 2, token: "label" },
    coverage: "complete",
    references: [{ offset: 3, occurrence: 2 }],
  },
  {
    name: "receiver of a macro field",
    marker: "macroFields",
    declaration: { offset: 0, token: "config" },
    coverage: "complete",
    references: [
      { offset: 1, occurrence: 1 },
      { offset: 2, occurrence: 1 },
      { offset: 3, occurrence: 1 },
    ],
  },
  {
    name: "local beside a parsed field",
    marker: "parsedField",
    declaration: { offset: 1, token: "label" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 1 }],
  },
  {
    name: "macro field does not reference the outer local",
    marker: "macroFieldOnly",
    declaration: { offset: 1, token: "label" },
    coverage: "complete",
    references: [],
  },
  {
    name: "bare label remains a macro reference",
    marker: "macroBareLabel",
    declaration: { offset: 1, token: "label" },
    coverage: "complete",
    references: [{ offset: 2, occurrence: 1 }],
  },
];

type Address = { file: string; line: number; column: number };

function siteAt(file: string, text: string, marker: string, offset: number, token: string, occurrence = 1): Address {
  const all = text.split("\n");
  const line = all.findIndex((entry) => entry.includes(`// case:${marker}`)) + 1 + offset;
  let column = -1;
  for (let seen = 0; seen < occurrence; seen += 1) column = all[line - 1]!.indexOf(token, column + 1);
  if (column < 0) throw new Error(`${marker}: no ${token} on line ${line}`);
  return { file, line, column: column + 1 };
}

it("keeps references partial and the rename unsafe for a variable a macro may name, and changes nothing else", async () => {
  const root = await mkTmpDir("cg-rust-macro-names-");
  const cacheDir = await mkTmpDir("cg-rust-macro-names-cache-");
  const file = normalizePath(path.join(root, "src", "lib.rs"));
  const options = { ...buildOptions, cache: "disk" as const, cacheDir };
  const write = async (text: string): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  };
  /** What every consumer says about the declaration at or reached from `site`, from the snapshot of `index`. */
  const state = async (index: ProjectIndex, site: Address) => {
    const found = await goToDefinition(index, site);
    if (found.status !== "ok") throw new Error(`no definition at ${site.line}:${site.column}`);
    const refs = await findReferences(index, {
      file,
      line: found.definition.range.start.line,
      column: found.definition.range.start.column,
    });
    if (refs.status !== "ok") throw new Error(`no references at ${site.line}:${site.column}`);
    const rename = await previewRenameInSnapshot(await snapshotOf(root, index), {
      root,
      handle: symbolId(found.definition),
      newName: "renamed",
    });
    return {
      coverage: refs.referenceCoverage.state,
      sites: refs.references.map((ref) => `${ref.range.start.line}:${ref.range.start.column}`).sort(),
      safe: rename.safe,
      edits: rename.edits.map((edit) => `${edit.range.start.line}:${edit.range.start.column}`).sort(),
    };
  };
  try {
    await write(source);
    const cold = await buildProjectIndex(root, buildOptions);
    for (const entry of cases) {
      const marker = entry.marker ?? entry.name;
      const declaration = siteAt(file, source, marker, entry.declaration.offset, entry.declaration.token);
      const others = entry.references.map((reference) =>
        siteAt(file, source, marker, reference.offset, entry.declaration.token, reference.occurrence),
      );
      const sites = [declaration, ...others].map((site) => `${site.line}:${site.column}`).sort();
      const answer = await state(cold, declaration);
      expect(answer, entry.name).toEqual({
        coverage: entry.coverage,
        sites,
        safe: entry.coverage === "complete",
        edits: sites,
      });
    }

    // The inner `dest` is the one the format string captures; the outer one has no macro use and stays complete.
    const outer = siteAt(file, source, "shadowed", 1, "dest");
    const inner = siteAt(file, source, "shadowed", 3, "dest");
    expect((await state(cold, outer)).coverage).toBe("complete");
    expect((await state(cold, outer)).safe).toBe(true);
    expect((await state(cold, inner)).coverage).toBe("partial");
    expect((await state(cold, inner)).safe).toBe(false);

    // Dropping the capture makes the parameter complete again, warm and cold alike; restoring it makes it partial.
    await buildProjectIndex(root, options);
    const edited = source
      .replace('println!("{dest:?}");', 'println!("{:?}", dest);')
      .replace('format!("{}", x.label)', 'format!("{}", label)');
    await write(edited);
    const captured = siteAt(file, edited, "captured", 1, "dest");
    const fieldLocal = siteAt(file, edited, "macroFieldOnly", 1, "label");
    const bareUse = siteAt(file, edited, "macroFieldOnly", 3, "label");
    const fieldSites = [fieldLocal, bareUse].map(({ line, column }) => `${line}:${column}`).sort();
    const coldEdited = await buildProjectIndex(root, buildOptions);
    const warmEdited = await buildProjectIndexIncremental(root, options);
    expect((await state(coldEdited, captured)).coverage).toBe("complete");
    expect((await state(warmEdited, captured)).coverage).toBe("complete");
    const editedFieldAnswer = await state(coldEdited, fieldLocal);
    expect(editedFieldAnswer).toEqual({
      coverage: "complete",
      sites: fieldSites,
      safe: true,
      edits: fieldSites,
    });
    expect(await state(warmEdited, fieldLocal)).toEqual(editedFieldAnswer);
    closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    const reopenedEdited = await buildProjectIndex(root, options);
    expect((await state(reopenedEdited, captured)).coverage).toBe("complete");
    expect(await state(reopenedEdited, fieldLocal)).toEqual(editedFieldAnswer);
    await write(source);
    const control = siteAt(file, source, "control", 1, "dest");
    const restored = siteAt(file, source, "captured", 1, "dest");
    const coldRestored = await buildProjectIndex(root, buildOptions);
    for (const site of [restored, control, fieldLocal]) {
      const want = await state(coldRestored, site);
      expect(await state(await buildProjectIndexIncremental(root, options), site)).toEqual(want);
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      expect(await state(await buildProjectIndex(root, options), site)).toEqual(want);
    }
    expect((await state(coldRestored, restored)).coverage).toBe("partial");
    expect((await state(coldRestored, restored)).safe).toBe(false);
    expect((await state(coldRestored, control)).safe).toBe(true);
  } finally {
    closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
}, 180_000);

it.each(["memory", "disk"] as const)("checks Rust macro paths across %s builds", async (cache) => {
  const lib = "src/lib.rs";
  const source = [
    "pub fn dispatch() {}",
    "pub mod messages { pub fn dispatch() {} }",
    "macro_rules! emit { () => { crate::messages::dispatch() } }",
    "",
  ].join("\n");
  await withBatch3Fixture("cg-rust-macro-crate-path-", { [lib]: source }, async ({ root }) => {
    const options = { cache, threads: 1, logLevel: "silent" } as const;
    const session = createAgentSession({ root, buildOptions: options });
    const sites = [1, 2, 3].map((line) => ({ file: lib, line, token: "dispatch" }));
    const probe = { declarations: sites.slice(0, 2), uses: sites.slice(2), rename: true };
    const file = path.join(root, lib);
    try {
      const cases = [
        ["crate::messages::", 1],
        ["crate::", 0],
        ["crate::unindexed::", -1],
        ["messages::/* after */", 1],
        ["messages/* before */::", 1],
        ["crate::messages::", 1],
      ] as const;
      for (const [qualifier, target] of cases) {
        const body = qualifier.startsWith("crate::");
        const expression = `${qualifier}dispatch()`;
        const line = body
          ? `macro_rules! emit { () => { ${expression} } }`
          : `fn run() { println!("{:?}", ${expression}); }`;
        await fs.writeFile(file, source.split("\n").with(2, line).join("\n"));
        session.invalidate();
        const cold = await probeAnswers(root, await coldSnapshot(root), probe);
        expect(await probeAnswers(root, await session.loadProject(), probe)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          const reopened = createAgentSession({ root, buildOptions: options });
          expect(await probeAnswers(root, await reopened.loadProject(), probe)).toEqual(cold);
        }
        const [outer, inner, call] = await Promise.all(
          sites.map(async (site) => `${lib}:${site.line}:${(await requestAt(root, site)).column}`),
        );
        const expected = [
          target === 1 && !body
            ? { coverage: "partial", sites: [outer], unaccountedOccurrence: call }
            : { coverage: target < 0 ? "partial" : "complete", sites: target === 0 ? [outer, call] : [outer] },
          target < 0
            ? { coverage: "partial", sites: [inner], unaccountedOccurrence: call }
            : { coverage: "complete", sites: target === 1 ? [inner, call] : [inner] },
        ];
        expect(cold.gotos).toEqual([body && target >= 0 ? expected[target]!.sites[0] : "not_found"]);
        expect(cold.references).toEqual(expected);
        expect(cold.renames).toEqual(expected.map(({ coverage, sites }) => ({ safe: coverage === "complete", sites })));
        expect(cold.calls).toEqual([]);
      }
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});
