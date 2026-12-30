#!/usr/bin/env node
import assert from "node:assert/strict";
import { allRustPrograms, checkRust, runRust } from "../combos/rust.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { BREAKS, brokenAnswers, contradictions, sourceMarks } from "./cases.mjs";
import { MANIFEST, projectInput, projects, runJudge } from "./projects.mjs";

const cases = projectInput(
  (await projects(undefined, { includeMatrix: false })).find(({ id }) => id === "handwritten"),
);
const observation = await runJudge("answers", [cases]);
const [data] = observation.result;
const marks = sourceMarks(cases, data.files);
assert.ok(marks.assertions.length >= 40);
assert.deepEqual(contradictions(data, marks), []);
console.log(`${marks.assertions.length} source-written definition answers match`);

if (process.argv.includes("--mutants")) {
  for (const [name, mutate] of Object.entries(BREAKS)) {
    const broken = brokenAnswers(data, marks, mutate);
    assert.equal(contradictions(broken, marks).length, 1, name);
    console.log(`caught broken answer: ${name}`);
  }
}

function control(id, source, labels, expected, options = {}) {
  const places = new Map();
  const clean = source
    .split("\n")
    .map((text, line) => {
      let removed = 0;
      return text.replaceAll(/\/\*([a-z]+)\*\/([a-z]+)/g, (match, label, before, offset) => {
        const start = [0, line + 1, offset - removed + 1];
        const end = [start[0], start[1], start[2] + before.length];
        places.set(label, { start, end, before, after: options.next ?? "after" });
        removed += match.length - before.length;
        return before;
      });
    })
    .join("\n");
  const target = places.get("decl");
  const edits = labels.map((label) => places.get(label));
  const renames = [[{ at: target.start, name: target.before, next: target.after, edits }]];
  const input = projectInput({ id, files: { "Cargo.toml": MANIFEST, "src/lib.rs": clean } });
  return { input: { ...input, renames }, expected, why: options.why };
}

const local = `pub fn f() -> i32 { let /*decl*/first = 1; let second = 2; /*use*/first + second }\n`;
const trait = `pub trait Task { fn /*decl*/work(&self) -> i32; }
pub struct Item;
impl Task for Item { fn /*impl*/work(&self) -> i32 { 1 } }
pub fn f() -> i32 { Item./*use*/work() }
`;
const alias = `mod source { pub fn /*decl*/item() -> i32 { 1 } }
pub use source::/*export*/item as Alias;
pub fn f() -> i32 { Alias() }
`;
const diagnostic = `pub fn /*decl*/first() -> i32 { let _ = "\u{1F980}"; missing() }
pub fn f() -> i32 { /*use*/first() }
`;
const capture = `pub fn f() -> String { let /*decl*/first = 1; format!("\u{1F980} {/*use*/first}") }\n`;
const controls = [
  control("correct-local", local, ["decl", "use"], "equivalent"),
  control("format-family", capture, ["decl", "use"], "equivalent", { next: "longer_name" }),
  control("format-use-forgotten", capture, ["decl"], "falseSafe", { why: "new Cargo errors" }),
  control(
    "adjacent-deref",
    "pub fn f() -> i32 { let /*decl*/first = Box::new(1); */*use*/first }\n",
    ["decl", "use"],
    "equivalent",
    { next: "longer_name" },
  ),
  control("new-error", local, ["decl"], "falseSafe", { why: "new Cargo errors" }),
  control("silent-capture", local, ["decl", "use"], "falseSafe", {
    next: "second",
    why: "edited program changes a binding",
  }),
  control("trait-family", trait, ["decl", "impl", "use"], "equivalent"),
  control("trait-family-split", trait, ["decl", "use"], "falseSafe", { why: "new Cargo errors" }),
  control("public-alias", alias, ["decl", "export"], "equivalent"),
  control("reexport-forgotten", alias, ["decl"], "falseSafe", { why: "new Cargo errors" }),
  control("preexisting-error", diagnostic, ["decl", "use"], "equivalent", { next: "longer_name" }),
  control("overlap", local, ["decl", "use", "use"], "falseSafe", { why: "overlapping edits" }),
];
const rename = await runJudge(
  "rename",
  controls.map(({ input }) => input),
);
assert.deepEqual(rename.tools, observation.tools);
for (const [i, { input, expected, why }] of controls.entries()) {
  const [[answer]] = rename.result[i];
  assert.equal(answer.verdict, expected, `${input.id}: ${JSON.stringify(answer)}`);
  if (why) assert.equal(answer.why, why, input.id);
  console.log(`${input.id}: ${answer.verdict}${answer.changedAt ? ` (${positionKey(answer.changedAt)})` : ""}`);
}

if (process.argv.includes("--runtime")) {
  const generated = [...allRustPrograms()];
  const printed = await runRust(generated);
  checkRust(generated.filter(({ prints }, i) => prints === printed[i]));
  const [base] = generated;
  const edit = (field) => ({
    ...base,
    files: { ...base.files, "src/main.rs": base.files["src/main.rs"].replace("selected.item", `selected.${field}`) },
  });
  const isolated = await runRust([base, edit("absent"), edit("other")]);
  assert.deepEqual([...isolated], ["7:3", undefined, "11:3"], "a broken variant must not swallow its neighbors");
  console.log(`${printed.length} generated Rust programs compiled and ran`);
}
