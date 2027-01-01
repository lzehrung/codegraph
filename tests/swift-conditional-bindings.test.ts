import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { normalizePath } from "../src/util/paths.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { SWIFT_TRIAL, useTypeScriptEngine } from "./helpers/engine.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, writeFiles, type Site } from "./helpers/warm-builds.js";

const file = "Bindings.swift";
const site = (line: number, token = "item", occurrence = 1): Site => ({ file, line, token, occurrence });

const bindings = [
  "class Item { var next: Item?; func use() {} }",
  "enum Choice { case some(Item), foo(Item) }",
  "enum Failure: Error { case example }",
  "func consume<T>(_ value: T) {}",
  "func fail() throws { throw Failure.example }",
  "func conditions(_ item: Item?, _ choice: Choice) {",
  "  if let item = item?.next, let child = item.next {", // 7
  "    item.use(); child.use()",
  "  } else { consume(item) }",
  "  if var item = item { item = Item(); item.use() }",
  "  while let item = item?.next { item.use(); break }",
  "  if case let .some(item) = choice { item.use() }",
  "  if case .foo(let item) = choice { item.use() }",
  "  consume(item)",
  "  guard let item = item?.next, let child = item.next else { consume(item); return }", // 15
  "  item.use(); child.use()",
  "  if Bool.random() {",
  "    guard let item = item.next else { item.use(); return }",
  "    item.use()",
  "  } else { item.use() }",
  "  item.use()",
  "}",
  "func shorthand(_ item: Item?) {", // 23
  "  if let item { item.use() }",
  "  consume(item)",
  "}",
  "func patterns(_ item: Item, _ items: [Item?], _ choice: Choice) {", // 27
  "  switch choice {",
  "  case let .some(item): item.use()",
  "  case .foo(let item) where item.next != nil: item.use()",
  "  default: item.use()",
  "  }",
  "  for item in [item] where item.next != nil { item.use() }",
  "  for case let item? in items { item.use() }",
  "  item.use()",
  "}",
  "func catches(_ e: Failure, _ error: Failure) {", // 37
  "  do { try fail() } catch let e as Failure where e == .example {",
  "    consume(e)",
  "  } catch { consume(error) }",
  "  consume(e); consume(error)",
  "}",
  "",
].join("\n");

const groups = [
  {
    declaration: site(6),
    reads: [
      site(7, "item", 2),
      site(9),
      site(10, "item", 2),
      site(11, "item", 2),
      site(14),
      site(15, "item", 2),
      site(15, "item", 4),
    ],
  },
  { declaration: site(7), reads: [site(7, "item", 3), site(8)] },
  { declaration: site(7, "child"), reads: [site(8, "child")] },
  { declaration: site(10), reads: [site(10, "item", 3), site(10, "item", 4)] },
  { declaration: site(11), reads: [site(11, "item", 3)] },
  { declaration: site(12), reads: [site(12, "item", 2)] },
  { declaration: site(13), reads: [site(13, "item", 2)] },
  {
    declaration: site(15),
    reads: [site(15, "item", 3), site(16), site(18, "item", 2), site(18, "item", 3), site(20), site(21)],
  },
  { declaration: site(15, "child"), reads: [site(16, "child")] },
  { declaration: site(18), reads: [site(19)] },
  { declaration: site(23), reads: [site(25)], partial: true },
  { declaration: site(24), reads: [site(24, "item", 2)], partial: true },
  { declaration: site(27), reads: [site(31), site(33, "item", 2), site(35)] },
  { declaration: site(29), reads: [site(29, "item", 2)] },
  { declaration: site(30), reads: [site(30, "item", 2), site(30, "item", 3)] },
  { declaration: site(33), reads: [site(33, "item", 3), site(33, "item", 4)] },
  { declaration: site(34), reads: [site(34, "item.use")] },
  { declaration: site(37, "e:"), reads: [site(41, "e)")] },
  { declaration: site(38, "e as"), reads: [site(38, "e =="), site(39, "e)")] },
  { declaration: site(37, "error"), reads: [site(41, "error")] },
];

async function key(root: string, place: Site): Promise<string> {
  const { line, column } = await requestAt(root, place);
  return `${place.file}:${line}:${column}`;
}

it("separates Swift condition, pattern, and catch bindings from the same outer names", async () => {
  const root = await mkTmpDir("cg-swift-bindings-");
  try {
    await writeFiles(root, { [file]: bindings });
    const unresolved = site(40, "error");
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [...groups.flatMap(({ declaration, reads }) => [declaration, ...reads]), unresolved],
      declarations: groups.map(({ declaration }) => declaration),
      rename: true,
    });
    const expectedGotos: string[] = [];
    for (const [index, { declaration, reads, partial }] of groups.entries()) {
      const target = await key(root, declaration);
      expectedGotos.push(target, ...reads.map(() => target));
      const sites = [target, ...(await Promise.all(reads.map((read) => key(root, read))))].sort();
      expect(answers.references[index], target).toEqual({
        coverage: partial ? "partial" : "complete",
        sites,
        ...(partial && SWIFT_TRIAL && { unaccountedOccurrence: target }),
      });
      const rename = answers.renames[index];
      if (partial) expect(rename, target).toMatchObject({ safe: false });
      else expect(rename, target).toEqual({ safe: true, sites });
    }
    expect(answers.gotos).toEqual([...expectedGotos, "not_found"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps Swift accessor guard bindings inside their own bodies", async () => {
  const root = await mkTmpDir("cg-swift-accessor-bindings-");
  const source = [
    "func action() {}",
    "struct Accessors {",
    "  var item: (() -> Void)?",
    "  var implicit: Bool { guard let item = item else { return false }; item(); return true }",
    "  var explicit: Bool {",
    "    get { guard let item = item else { return false }; item(); return true }",
    "    set { _ = item }",
    "  }",
    "  var count = 0 {",
    "    willSet { guard let item = item else { return }; item() }",
    "    didSet { _ = item }",
    "  }",
    "  subscript(_ index: Int) -> Bool {",
    "    get { guard let item = item else { return false }; item(); return true }",
    "    set { _ = item }",
    "  }",
    "  var ready: Bool { guard let action = item else { return false }; action(); return true }",
    "  func later() { _ = item; action() }",
    "}",
    "",
  ].join("\n");
  const accessorGroups = [
    {
      declaration: site(3),
      reads: [
        site(4, "item", 2),
        site(6, "item", 2),
        site(7),
        site(10, "item", 2),
        site(11),
        site(14, "item", 2),
        site(15),
        site(17),
        site(18),
      ],
    },
    ...[4, 6, 10, 14].map((line) => ({ declaration: site(line), reads: [site(line, "item", 3)] })),
    { declaration: site(1, "action"), reads: [site(18, "action")] },
    { declaration: site(17, "action"), reads: [site(17, "action", 2)] },
  ];
  try {
    await writeFiles(root, { [file]: source });
    const snapshot = await coldSnapshot(root);
    const answers = await probeAnswers(root, snapshot, {
      uses: accessorGroups.flatMap(({ reads }) => reads),
      declarations: accessorGroups.map(({ declaration }) => declaration),
      rename: true,
    });
    const targets = await Promise.all(accessorGroups.map(({ declaration }) => key(root, declaration)));
    expect(answers.gotos).toEqual(accessorGroups.flatMap(({ reads }, index) => reads.map(() => targets[index])));
    const locations = await Promise.all(
      accessorGroups.map(async ({ reads }, index) =>
        [targets[index], ...(await Promise.all(reads.map((read) => key(root, read))))].sort(),
      ),
    );
    expect(answers.references).toEqual(locations.map((sites) => ({ coverage: "complete", sites })));
    expect(answers.renames).toEqual(locations.map((sites) => ({ safe: true, sites })));

    const graph = snapshot.symbolGraph;
    const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "later");
    const actionId = `${normalizePath(path.join(root, file))}::action::${source.indexOf("action")}`;
    expect(calls.map((edge) => [edge.site?.range.start.line, edge.to])).toEqual([[18, actionId]]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("does not claim rename safety for shorthand names or unproven pattern alternatives", async () => {
  useTypeScriptEngine("a Swift capture declaration");
  const root = await mkTmpDir("cg-swift-conditional-limits-");
  const shorthand = site(2);
  const shorthandUse = site(3);
  const catches = site(7);
  const recoveredPattern = site(8, "item", 2);
  const recoveredUse = site(9);
  const cases = site(13);
  const firstCase = site(15);
  const secondCase = site(15, "item", 2);
  const joinedUse = site(16);
  const peer: Site = { file: "Peer.swift", line: 1, token: "item" };
  try {
    await writeFiles(root, {
      [peer.file]: "var item: Int? = nil\n",
      [file]: [
        "func shorthand() {",
        "  if let item {",
        "    _ = item",
        "  }",
        "}",
        "enum Failure: Error { case example }; enum OtherFailure: Error { case example }",
        "func recover(_ item: Failure) {",
        "  do { throw item } catch let item as Failure, let item as OtherFailure {",
        "    _ = item",
        "  }",
        "}",
        "enum Choice { case first(Int), second(Int) }",
        "func alternatives(_ item: Int, _ value: Choice) {",
        "  switch value {",
        "    case let .first(item), let .second(item):",
        "      _ = item",
        "  }",
        "}",
        "",
      ].join("\n"),
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [shorthandUse, recoveredUse, joinedUse],
      declarations: [peer, shorthand, catches, recoveredPattern, cases, firstCase, secondCase],
      rename: true,
    });
    expect(answers.gotos).toEqual([await key(root, shorthand), "not_found", "not_found"]);
    const known = [
      [peer],
      [shorthand, shorthandUse],
      [catches, site(8)],
      [recoveredPattern],
      [cases],
      [firstCase],
      [secondCase],
    ];
    for (const [index, places] of known.entries()) {
      const sites = (await Promise.all(places.map((place) => key(root, place)))).sort();
      expect(answers.references[index], sites.join(", ")).toEqual({ coverage: "partial", sites });
      expect(answers.renames[index], sites.join(", ")).toMatchObject({ safe: false });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("uses the optional binding's type in Swift if-let and guard-let member calls", async () => {
  const root = await mkTmpDir("cg-swift-conditional-receiver-");
  const source = [
    "struct Outer { func use() {} }",
    "struct Inner { func use() {} }",
    "func check(_ possible: Inner?) {",
    "  let item = Outer()",
    "  if let item = possible { item.use() } else { item.use() }",
    "  guard let item = possible else { item.use(); return }",
    "  item.use()",
    "}",
    "",
  ].join("\n");
  try {
    await writeFiles(root, { [file]: source });
    const snapshot = await coldSnapshot(root);
    const uses = [site(5, "use"), site(5, "use", 2), site(6, "use"), site(7, "use")];
    const declarations = [site(1, "use"), site(2, "use")];
    const answers = await probeAnswers(root, snapshot, { uses, declarations, rename: true });
    const [outer, inner] = await Promise.all(declarations.map((method) => key(root, method)));
    expect.soft(answers.gotos).toEqual([inner, outer, outer, inner]);
    const calls = await Promise.all(uses.map((use) => key(root, use)));
    const references = [[outer, calls[1], calls[2]].sort(), [inner, calls[0], calls[3]].sort()];
    expect.soft(answers.references).toEqual(references.map((sites) => ({ coverage: "complete", sites })));
    expect.soft(answers.renames).toEqual(references.map((sites) => ({ safe: true, sites })));

    const outerId = `${normalizePath(path.join(root, file))}::use::${source.indexOf("use")}`;
    const innerId = `${normalizePath(path.join(root, file))}::use::${source.indexOf("use", source.indexOf("\n"))}`;
    const edges = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls");
    const targets = edges.map((edge) => [edge.site?.range.start.index, edge.to] as const);
    expect
      .soft(targets.sort(([a], [b]) => a! - b!).map(([_, target]) => target))
      .toEqual([
        ...(SWIFT_TRIAL ? [`${normalizePath(path.join(root, file))}::Outer::${source.indexOf("Outer")}`] : []),
        innerId,
        outerId,
        outerId,
        innerId,
      ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  {
    form: "if-let conditional casts",
    parameters: "_ v: Decoy, _ w: Any",
    body: "if let v = w as? Helper { v.run() }",
  },
  {
    form: "guard-let conditional casts",
    parameters: "_ v: Decoy, _ w: Any",
    body: "guard let v = w as? Helper else { return }; v.run()",
  },
  {
    form: "while-let bindings",
    parameters: "_ v: Decoy, _ m: Helper?",
    body: "while let v = m { v.run(); break }",
  },
  {
    form: "shorthand if-let bindings",
    parameters: "_ v: Decoy",
    body: "func inner(_ v: Helper?) { if let v { v.run() } }",
    caller: "inner",
  },
  {
    form: "typed closure parameters",
    parameters: "_ v: Decoy",
    body: "_ = { (v: Helper) in v.run() }",
  },
  {
    form: "implicitly unwrapped optional parameters",
    parameters: "_ v: Decoy",
    body: "func inner(_ v: Helper!) { v.run() }",
    caller: "inner",
  },
  {
    form: "forced-cast bindings",
    parameters: "_ v: Decoy, _ w: Any",
    body: "if let v = w as! Helper? { v.run() }",
    unproven: !SWIFT_TRIAL,
  },
])("keeps Swift member answers scoped for $form", async ({ parameters, body, caller, unproven }) => {
  const root = await mkTmpDir("cg-swift-receiver-form-");
  const declarations: Site[] = [
    { file: "Decoy.swift", line: 1, token: "run" },
    { file: "Helper.swift", line: 1, token: "run" },
  ];
  const uses = [site(2, "run"), site(3, "run")];
  try {
    await writeFiles(root, {
      "Decoy.swift": "struct Decoy { func run() {} }\n",
      "Helper.swift": "struct Helper { func run() {} }\n",
      [file]: `func check(${parameters}) {\n  v.run()\n  ${body}\n}\n`,
    });
    const answers = await probeAnswers(root, await coldSnapshot(root), { uses, declarations, rename: true });
    const [decoy, helper] = await Promise.all(declarations.map((place) => key(root, place)));
    const [outside, inside] = await Promise.all(uses.map((place) => key(root, place)));
    expect.soft(answers.gotos).toEqual([decoy, unproven ? "not_found" : helper]);
    const sites = [[decoy, outside].sort(), unproven ? [helper] : [helper, inside].sort()];
    expect
      .soft(answers.references)
      .toEqual(sites.map((sites) => ({ coverage: unproven ? "partial" : "complete", sites })));
    expect.soft(answers.renames).toEqual(sites.map((sites) => ({ safe: !unproven, sites })));
    const calls = [`${file}:check -> Decoy.swift:run @${outside}`];
    if (!unproven) calls.push(`${file}:${caller ?? "check"} -> Helper.swift:run @${inside}`);
    expect.soft(answers.calls).toEqual(calls.sort());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("does not type unproven Swift receivers from shadowed locals in branches, loops or catches", async () => {
  const root = await mkTmpDir("cg-swift-unproven-receiver-");
  const source = [
    "struct Outer { func use() {} }",
    "struct Inner { func use() {} }",
    "enum Failure: Error { case failed }",
    "extension Error { func use() {} }",
    "func possible() -> Inner? { nil }",
    "func items() -> [Inner] { [] }",
    "func check(_ error: Outer) {",
    "  let item = Outer()",
    "  if let item = possible() { item.use() }",
    "  for item in items() { item.use() }",
    "  do { throw Failure.failed } catch { error.use() }",
    "  item.use(); error.use()",
    "}",
    "",
  ].join("\n");
  try {
    await writeFiles(root, { [file]: source });
    const uses = [site(9, "use"), site(10, "use"), site(11, "use"), site(12, "use"), site(12, "use", 2)];
    const declaration = site(1, "use");
    const snapshot = await coldSnapshot(root);
    const answers = await probeAnswers(root, snapshot, { uses, declarations: [declaration], rename: true });
    const target = await key(root, declaration);
    const inner = SWIFT_TRIAL ? await key(root, site(2, "use")) : "not_found";
    expect.soft(answers.gotos).toEqual([inner, inner, "not_found", target, target]);
    const proven = [target, ...(await Promise.all(uses.slice(3).map((use) => key(root, use))))].sort();
    expect
      .soft(answers.references)
      .toEqual([
        {
          coverage: "partial",
          sites: proven,
          ...(SWIFT_TRIAL && { unaccountedOccurrence: await key(root, site(11, "use")) }),
        },
      ]);
    expect.soft(answers.renames).toEqual([{ safe: false, sites: proven }]);
    const edges = snapshot.symbolGraph.edges.filter(
      (edge) => edge.label === "calls" && snapshot.symbolGraph.nodes.get(edge.to)?.name === "use",
    );
    const outerId = `${normalizePath(path.join(root, file))}::use::${source.indexOf("use")}`;
    const innerId = `${normalizePath(path.join(root, file))}::use::${source.indexOf("use", source.indexOf("\n"))}`;
    expect.soft(edges.map((edge) => [edge.site?.range.start.line, edge.to])).toEqual([
      ...(SWIFT_TRIAL
        ? [
            [9, innerId],
            [10, innerId],
          ]
        : []),
      [12, outerId],
      [12, outerId],
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps rebound Swift receiver answers equal in warm memory and disk after edits", async () => {
  const scratch = await mkTmpDir("cg-swift-rebound-receiver-");
  const root = path.join(scratch, "memory");
  const diskRoot = path.join(scratch, "disk");
  const cacheDir = path.join(scratch, "cache");
  const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
  const disk = { ...memory, cache: "disk", cacheDir } as const;
  const methods = {
    "Outer.swift": "struct Outer { func use() {} }\n",
    "Inner.swift": "struct Inner { func use() {} }\n",
  };
  const original = [
    "func check(_ possible: Inner?) {",
    "  let item = Outer()",
    "  if let item = possible { item.use() }",
    "}",
    "",
  ].join("\n");
  const declarations = Object.keys(methods).map((file): Site => ({ file, line: 1, token: "use" }));
  const use = site(3, "use");
  try {
    for (const directory of [root, diskRoot]) await writeFiles(directory, { ...methods, [file]: original });
    await buildProjectIndex(root, memory);
    await buildProjectIndex(diskRoot, disk);
    for (const [phase, source, target] of [
      ["original", original, declarations[1]],
      ["retargeted", original.replace("Inner?", "Outer?"), declarations[0]],
      ["renamed back", original, declarations[1]],
      ["deleted", null, undefined],
      ["restored", original, declarations[1]],
    ] as const) {
      for (const directory of [root, diskRoot]) {
        const filename = path.join(directory, file);
        if (source === null) await fs.unlink(filename);
        else await fs.writeFile(filename, source);
      }
      const queries = { uses: target ? [use] : [], declarations, rename: true };
      const expected = await probeAnswers(root, await coldSnapshot(root), queries);
      expect.soft(expected.gotos, phase).toEqual(target ? [await key(root, target)] : []);
      const calls = target ? [`${file}:check -> ${target.file}:use @${await key(root, use)}`] : [];
      if (target && SWIFT_TRIAL) calls.push(`${file}:check -> Outer.swift:Outer @${await key(root, site(2, "Outer"))}`);
      expect.soft(expected.calls, phase).toEqual(calls.sort());
      const warmMemory = await buildProjectIndexIncremental(root, memory);
      const warmDisk = await buildProjectIndexIncremental(diskRoot, disk);
      expect(await probeAnswers(root, await snapshotOf(root, warmMemory), queries), phase).toEqual(expected);
      expect(await probeAnswers(diskRoot, await snapshotOf(diskRoot, warmDisk), queries), phase).toEqual(expected);
      closeDiskCacheDatabase(diskRoot, disk);
      const reopened = await buildProjectIndex(diskRoot, disk);
      expect(await probeAnswers(diskRoot, await snapshotOf(diskRoot, reopened), queries), phase).toEqual(expected);
    }
  } finally {
    closeDiskCacheDatabase(diskRoot, disk);
    clearMemoryCache();
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

it("keeps Swift conditional call targets equal after an edit in memory, disk, and reopened disk", async () => {
  const scratch = await mkTmpDir("cg-swift-conditional-call-");
  const root = path.join(scratch, "memory");
  const diskRoot = path.join(scratch, "disk");
  const cacheDir = await mkTmpDir("cg-swift-conditional-cache-");
  const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
  const disk = { ...memory, cache: "disk", cacheDir } as const;
  const call = (line: number): Site => site(line, "action");
  const peer: Site = { file: "Peer.swift", line: 1, token: "action" };
  const original = [
    "func choose(_ maybe: (() -> Void)?) {",
    "  if let action = maybe {",
    "    action()",
    "  } else { action() }",
    "  action()",
    "}",
    "struct Accessor {",
    "  var maybe: (() -> Void)?",
    "  var ready: Bool { guard let action = maybe else { return false }; action(); return true }",
    "  func later() { action() }",
    "}",
    "",
  ].join("\n");
  const roots = [root, diskRoot];
  const probe = (shadowed: boolean) => ({
    uses: [call(3), call(4), call(5), site(9, "action", shadowed ? 2 : 1), call(10)],
    declarations: [peer, shadowed ? call(2) : site(2, "backup"), shadowed ? call(9) : site(9, "backup")],
    rename: true,
  });
  try {
    for (const directory of roots) await writeFiles(directory, { [file]: original, [peer.file]: "func action() {}\n" });
    await buildProjectIndex(root, memory);
    await buildProjectIndex(diskRoot, disk);
    for (const [mode, source] of [
      ["original", original],
      ["retargeted", original.replaceAll("let action", "let backup")],
      ["renamed-back", original],
      ["deleted", null],
      ["restored", original],
    ] as const) {
      for (const directory of roots) {
        const targetFile = path.join(directory, file);
        if (source === null) await fs.unlink(targetFile);
        else await fs.writeFile(targetFile, source);
      }
      const cold = await coldSnapshot(root);
      const shadowed = source === original;
      const queries = source === null ? { uses: [], declarations: [peer], rename: true } : probe(shadowed);
      const expected = await probeAnswers(root, cold, queries);
      const peerTarget = await key(root, peer);
      if (source === null) {
        expect(expected.references).toEqual([{ coverage: "complete", sites: [peerTarget] }]);
        expect(expected.calls).toEqual([]);
      } else {
        const [ifCall, elseCall, afterIf, getterCall, laterCall] = await Promise.all(
          queries.uses.map((use) => key(root, use)),
        );
        expect(expected.gotos).toEqual([
          shadowed ? await key(root, call(2)) : peerTarget,
          peerTarget,
          peerTarget,
          shadowed ? await key(root, call(9)) : peerTarget,
          peerTarget,
        ]);
        const graph = cold.symbolGraph;
        const choose = [...graph.nodes.values()].find((node) => node.name === "choose");
        const edges = graph.edges.filter((edge) => edge.label === "calls" && edge.from === choose?.id);
        const localId = `${normalizePath(path.join(root, file))}::action::${original.indexOf("action")}`;
        const peerId = `${normalizePath(path.join(root, peer.file))}::action::5`;
        expect(edges.map((edge) => [edge.site?.range.start.line, edge.to])).toEqual([
          [3, shadowed ? localId : peerId],
          [4, peerId],
          [5, peerId],
        ]);
        const laterCalls = graph.edges.filter(
          (edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "later",
        );
        expect(laterCalls.map((edge) => [edge.site?.range.start.line, edge.to])).toEqual([[10, peerId]]);
        const sites = [peerTarget, elseCall, afterIf, laterCall, ...(shadowed ? [] : [ifCall, getterCall])].sort();
        expect(expected.references[0]).toEqual({ coverage: "complete", sites });
        expect(expected.renames[0]).toEqual({ safe: true, sites });
      }
      for (const [directory, options] of [
        [root, memory],
        [diskRoot, disk],
      ] as const) {
        const warm = await buildProjectIndexIncremental(directory, options);
        const answer = await probeAnswers(directory, await snapshotOf(directory, warm), queries);
        expect(answer, `${mode}: ${options.cache}`).toEqual(expected);
      }
      closeDiskCacheDatabase(diskRoot, disk);
      const reopened = await buildProjectIndex(diskRoot, disk);
      const answer = await probeAnswers(diskRoot, await snapshotOf(diskRoot, reopened), queries);
      expect(answer, `${mode}: reopened`).toEqual(expected);
    }
  } finally {
    closeDiskCacheDatabase(diskRoot, disk);
    clearMemoryCache();
    await fs.rm(scratch, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

it("renames the argument of a Swift shorthand case without renaming the case", async () => {
  const root = await mkTmpDir("cg-swift-conditional-implicit-case-");
  try {
    await writeFiles(root, {
      [file]: [
        "enum Rendered { case image(Int) }",
        "enum Fault: Error { case failed }",
        "func report(_ result: Result<Rendered, Fault>) {}",
        "func dispatch(_ work: () -> Void) { work() }",
        "func decode(_ image: Int?) {",
        "  _ = image",
        "  if let image = image {",
        "    dispatch { report(.success(.image(image))) }",
        "  }",
        "  _ = image",
        "}",
        "",
      ].join("\n"),
    });
    const outer = site(5, "image");
    const inner = site(7, "image");
    const outerReads = [site(6, "image"), site(7, "image", 2), site(10, "image")];
    const argument = site(8, "image", 2);
    const answers = await probeAnswers(root, await coldSnapshot(root), {
      uses: [...outerReads, argument],
      declarations: [outer, inner],
      rename: true,
    });
    const outerKey = await key(root, outer);
    const innerKey = await key(root, inner);
    expect(answers.gotos).toEqual([...outerReads.map(() => outerKey), innerKey]);
    const outerSites = [outerKey, ...(await Promise.all(outerReads.map((read) => key(root, read))))].sort();
    const innerSites = [innerKey, await key(root, argument)].sort();
    expect(answers.references).toEqual([
      { coverage: "complete", sites: outerSites },
      { coverage: "complete", sites: innerSites },
    ]);
    expect(answers.renames).toEqual([
      { safe: true, sites: outerSites },
      { safe: true, sites: innerSites },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
