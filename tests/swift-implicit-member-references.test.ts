import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { normalizePath } from "../src/util/paths.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { SWIFT_TRIAL } from "./helpers/engine.js";
import { coldSnapshot, probeAnswers, requestAt, writeFiles, type Site } from "./helpers/warm-builds.js";

const file = "Implicit.swift";
const at = (line: number, token: string, occurrence = 1): Site => ({ file, line, token, occurrence });

it("keeps Swift implicit member selectors out of local references and rename edits", async () => {
  const root = await mkTmpDir("cg-swift-implicit-member-reference-");
  try {
    await writeFiles(root, {
      [file]: [
        "enum Payload { case image(Int); static var placeholder: Payload { .image(0) } }",
        "struct Box { init(_ value: Int) {} }",
        "func collect(_ image: Int, _ some: Int, _ none: Int, _ `init`: Int, _ placeholder: Int) -> Payload {",
        "  let item: Payload = .image(image)",
        "  let opt: Int? = .some(some)",
        "  let missing: Int? = .none",
        "  let made: Box = .init(`init`)",
        "  let other: Payload = .placeholder",
        "  _ = (none, placeholder, opt, missing, made, other)",
        "  if case .some(_) = opt { _ = some }",
        "  return item",
        "}",
        "",
      ].join("\n"),
    });
    const locals = ["image", "some", "none", "`init`", "placeholder"].map((name) => at(3, name));
    const reads = [
      [at(4, "image", 2)],
      [at(5, "some", 2), at(10, "some", 2)],
      [at(9, "none")],
      [at(7, "`init`")],
      [at(9, "placeholder")],
    ];
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [at(4, "image"), at(10, "some"), ...reads.flat()],
      declarations: locals,
      rename: true,
    });
    const key = async (place: Site): Promise<string> => {
      const { line, column } = await requestAt(root, place);
      return `${file}:${line}:${column}`;
    };
    const expected = [await key(at(1, "image")), "not_found"];
    for (const [index, local] of locals.entries()) {
      const target = await key(local);
      const uses = reads[index]!;
      expected.push(...uses.map(() => target));
      const sites = [target, ...(await Promise.all(uses.map(key)))].sort();
      expect(answers.references[index], local.token).toEqual({ coverage: "complete", sites });
      const blocked = SWIFT_TRIAL && local.token === "`init`";
      expect(answers.renames[index], local.token).toEqual({ safe: !blocked, sites: blocked ? [] : sites });
    }
    expect(answers.gotos).toEqual(expected);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("preserves contextual enum cases in Swift if, guard, and while patterns of self", async () => {
  const root = await mkTmpDir("cg-swift-conditional-case-reference-");
  try {
    await writeFiles(root, {
      [file]: [
        "enum Payload {",
        "  case image(Int)",
        "  func check(_ image: Bool) -> Bool {",
        "    if case .image = self { return image }",
        "    return false",
        "  }",
        "}",
        "enum Other { case image(Int) }",
        "extension Payload {",
        "  func payload() -> Int? {",
        "    guard case .image(let image) = self, image >= 0 else { return nil }",
        "    return image",
        "  }",
        "  func loop(_ image: Bool) -> Bool {",
        "    while case .image = self { return image }",
        "    return false",
        "  }",
        "}",
        "",
      ].join("\n"),
    });
    const declarations = [at(2, "image"), at(8, "image"), at(3, "image"), at(11, "image", 2), at(14, "image")];
    const uses = [
      at(4, "image"),
      at(11, "image"),
      at(4, "image", 2),
      at(11, "image", 3),
      at(12, "image"),
      at(15, "image"),
      at(15, "image", 2),
    ];
    const answers = await probeAnswers(root, await coldSnapshot(root), { uses, declarations, rename: false });
    const key = async (site: Site): Promise<string> => {
      const { line, column } = await requestAt(root, site);
      return `${file}:${line}:${column}`;
    };
    const targets = await Promise.all(declarations.map(key));
    const sites = await Promise.all(uses.map(key));
    const [enumCase, decoy, parameter, local, loopParameter] = targets;
    const [ifSelector, guardSelector, ifValue, guardCondition, guardValue, whileSelector, whileValue] = sites;
    expect(answers.gotos).toEqual([enumCase, enumCase, parameter, local, local, enumCase, loopParameter]);
    expect(answers.references).toEqual(
      [
        [enumCase, ifSelector, guardSelector, whileSelector],
        [decoy],
        [parameter, ifValue],
        [local, guardCondition, guardValue],
        [loopParameter, whileValue],
      ].map((references) => ({ coverage: "complete", sites: references.sort() })),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps an explicit Swift member call and a same-named local read separate", async () => {
  const root = await mkTmpDir("cg-swift-explicit-member-reference-");
  const source = [
    "struct Meta {",
    "  func expired() -> Bool { false }",
    "}",
    "struct Decoy { func expired() -> Bool { true } }",
    "func check(_ meta: Meta, _ expired: Bool) -> Bool {",
    "  expired || meta.expired()",
    "}",
    "",
  ].join("\n");
  try {
    await writeFiles(root, { [file]: source });
    const snapshot = await coldSnapshot(root);
    const method = at(2, "expired");
    const parameter = at(5, "expired");
    const read = at(6, "expired");
    const call = at(6, "expired", 2);
    const key = async (place: Site): Promise<string> => {
      const { line, column } = await requestAt(root, place);
      return `${file}:${line}:${column}`;
    };
    const answers = await probeAnswers(root, snapshot, {
      uses: [read, call],
      declarations: [method, parameter],
      rename: false,
    });
    const methodKey = await key(method);
    const parameterKey = await key(parameter);
    expect(answers.gotos).toEqual([parameterKey, methodKey]);
    expect(answers.references).toEqual([
      { coverage: "complete", sites: [methodKey, await key(call)] },
      { coverage: "complete", sites: [parameterKey, await key(read)] },
    ]);
    const calls = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls");
    const graphFile = normalizePath(path.join(root, file));
    expect(calls.map((edge) => [edge.from, edge.to])).toEqual([
      [`${graphFile}::check::${source.indexOf("check")}`, `${graphFile}::expired::${source.indexOf("expired")}`],
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
