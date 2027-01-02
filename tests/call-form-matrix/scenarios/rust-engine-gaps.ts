/**
 * Where the Rust engine answers a scenario wrongly or cautiously, for the languages that it owns. The harness checks each
 * list exactly, so a fix has to take its entry out.
 */
import type { useTypeScriptEngine } from "../../helpers/engine.js";
import type { MatrixCell, ScenarioGap } from "../types.js";
import { SCENARIO_GAPS } from "./gaps.js";

/** Cells that state an answer of the TypeScript engine on which the Rust rules on trial differ on purpose. */
export const RUST_ENGINE_CELLS: Readonly<Record<string, Parameters<typeof useTypeScriptEngine>[0]>> = {
  "php/trait-unqualified-alias-blocks-parent": "a likely definition",
  "swift/untyped-shadow": "a Swift receiver with a known result",
  "swift/named-argument-label": "a Swift call with a shared argument label",
  "swift/construction": "a Swift construction",
  "swift/nested-construction": "a Swift construction",
  "swift/miscounted-lone-member": "a rejected Swift call",
  "swift/pattern-bound-local-beside-property-and-method": "the place of a doubt",
};

/** The cells whose known gap only the TypeScript engine has. */
const CLOSED_BY_RUST: ReadonlySet<string> = new Set([
  "php/this-field",
  "php/constructor-property",
  "php/inherited-field",
]);

/** The cells as the engine in question answers them, each with the gaps that this engine has. */
export function cellsOf(cells: readonly MatrixCell[], isRust: boolean): readonly MatrixCell[] {
  return cells.map(({ knownGap, ...cell }) => {
    const isOpen = knownGap && !(isRust && CLOSED_BY_RUST.has(cell.id));
    return isOpen ? { ...cell, knownGap } : cell;
  });
}

const LIKELY_BUILD: ScenarioGap = {
  frequency: "rare",
  reason:
    "The usual build has the second function, so that one is shown as likely. The harness asks for a certain answer.",
  failures: ["wrong: definition u: opens posix"],
};

const LIKELY_HEADER: ScenarioGap = {
  frequency: "rare",
  reason:
    "`<math.h>` is the header of the system. The one of the project has a function of the name, which is shown as likely and keeps its list and its rename open.",
  failures: [
    "wrong: definition u: opens local",
    "cautious: references local: says partial",
    "cautious: rename local to root: says unsafe",
  ],
};

export const RUST_ENGINE_GAPS: Readonly<Record<string, ScenarioGap>> = {
  "c/build-variants": LIKELY_BUILD,
  "cpp/build-variants": LIKELY_BUILD,
  "c/neighbour-import": LIKELY_HEADER,
  "cpp/neighbour-import": LIKELY_HEADER,
  "php/reassignment": {
    frequency: "everyday",
    reason:
      "`global $x` ties the variable of a function to the one of the file. The engine leaves every use of it open.",
    failures: [
      "cautious: definition g: not found",
      "cautious: definition w1: not found",
      "cautious: definition r1: not found",
      "cautious: references glob: misses g, w1, r1",
      "cautious: rename glob to sum: says unsafe",
    ],
  },
  "php/type-and-value": {
    frequency: "rare",
    reason: "A module-level construction has no call edge.",
    failures: ["cautious: graph u2: no call edge"],
  },
  "php/redeclared-member": {
    frequency: "everyday",
    reason: "A template or a serializer can read a property by its name, so no property is renamed as safe.",
    failures: ["cautious: rename prop to title: says unsafe"],
  },
  "php/parameter-names": {
    frequency: "everyday",
    reason:
      "The parameter declares a property, which is never renamed as safe, and the call at the top of the file stays likely.",
    failures: [
      "cautious: rename cls to Payload: says unsafe",
      "cautious: rename prop to uri: says unsafe",
      "cautious: rename p2 to route: says unsafe",
    ],
  },
  "php/re-export": {
    frequency: "everyday",
    reason: "A call at module level has no edge in the detailed graph.",
    failures: ["cautious: graph u2: no call edge"],
  },
  "php/two-meanings": {
    frequency: "everyday",
    reason: "The property is read on a value at the top of the file, which makes the use likely.",
    failures: ["cautious: references prop: says partial", "cautious: rename prop to title: says unsafe"],
  },
  "php/two-spellings": {
    frequency: "everyday",
    reason: "The calls stand at the top of the file, and a text spells one of the names.",
    failures: [
      "cautious: graph c: no call edge",
      "cautious: rename fn to readUser: says unsafe",
      "cautious: rename m to listAll: says unsafe",
    ],
  },
  "php/unread-text": {
    frequency: "rare",
    reason: "A text that nobody reads can use the name.",
    failures: ["cautious: references fn: says partial"],
  },
  "php/static-and-mixin": {
    frequency: "everyday",
    reason: "Calls on a value at the top of the file are likely. They open the method, and its list keeps the doubt.",
    failures: [
      "cautious: graph u1: no call edge",
      "cautious: graph u2: no call edge",
      "cautious: graph u3: no call edge",
      "cautious: references mix: says partial",
      "cautious: references st: says partial",
      "cautious: rename mix to write: says unsafe",
      "cautious: rename st to name: says unsafe",
    ],
  },
  "php/gained-member": {
    frequency: "everyday",
    reason: "Calls on a value at the top of the file are likely. They open the method, and its list keeps the doubt.",
    failures: [
      "cautious: graph u1: no call edge",
      "cautious: graph u2: no call edge",
      "cautious: references fn: says partial",
      "cautious: references other: says partial",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "swift/neighbour-import": {
    frequency: "rare",
    reason: "The hidden type still has a possible use in the adjoining module.",
    failures: ["cautious: references hidden: says partial"],
  },
  "csharp/build-variants": {
    frequency: "usual",
    reason: "The index does not list a method that only another build declares.",
    failures: ["cautious: references debug: not found"],
  },
  "csharp/two-meanings": {
    frequency: "usual",
    reason: "A local that also names a member of an anonymous object gets no new name.",
    failures: ["cautious: rename var to who: says unsafe"],
  },
  "csharp/unknown-receiver": {
    frequency: "usual",
    reason:
      "A call on a value whose type comes from a package leaves the methods of the project that have its name certain.",
    failures: ["wrong: references run: says complete", "wrong: rename run to Execute: says safe"],
  },
  "swift/two-meanings": SCENARIO_GAPS["swift/two-meanings"]!,
  "swift/two-spellings": {
    frequency: "rare",
    reason: "The rename cannot preserve the quoted spelling.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "swift/static-and-mixin": {
    frequency: "everyday",
    reason: "The metatype returned by type(of:) is not known, and a new member name may already be taken.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references st: misses u2",
      "cautious: rename ext to write: says unsafe",
      "cautious: rename st to name: says unsafe",
    ],
  },
  "zig/unread-text": {
    frequency: "rare",
    reason: "A field read by name through @field is not an editable selector, so the list stays partial.",
    failures: ["cautious: references fn: says partial"],
  },
  "ts/override-rename": {
    frequency: "usual",
    reason:
      "The program is a script, whose interfaces a type of the platform can add to, so the rename of a member is refused. The type of a callback parameter is not inferred.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "ts/redeclared-member": {
    frequency: "usual",
    reason:
      "The program is a script, whose interfaces a type of the platform can add to, so the rename of a member is refused.",
    failures: ["cautious: rename impl to paint: says unsafe", "cautious: rename base to paint: says unsafe"],
  },
  "ts/parameter-names": {
    frequency: "usual",
    reason:
      "The key of a literal that is handed to a function is not followed to the type of the parameter, so the list stays open. The rename of a member is refused.",
    failures: ["cautious: references member: says partial", "cautious: rename member to file: says unsafe"],
  },
  "ts/neighbour-import": {
    frequency: "usual",
    reason:
      "A new name that differs from the old one only in the size of its letters is refused, because a file system can take both for one.",
    failures: ["cautious: rename file to PORT: says unsafe"],
  },
  "ts/two-spellings": {
    frequency: "rare",
    reason: "The preview refuses an edit where the source spells the name with an escape.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "ts/static-and-mixin": {
    frequency: "usual",
    reason:
      "What a mixin function returns and what a program adds while it runs is not followed, and the rename of a member is refused.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references mix: misses u1",
      "cautious: references st: misses u2",
      "cautious: rename mix to mark: says unsafe",
      "cautious: rename st to tableName: says unsafe",
    ],
  },
  "ts/split-body": {
    frequency: "rare",
    reason:
      "Nothing says which scripts run in one program, so the part in another file is only the likely meaning of a bare name.",
    failures: [
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "tsx/override-rename": {
    frequency: "usual",
    reason:
      "The program is a script, whose interfaces a type of the platform can add to, so the rename of a member is refused. The type of a callback parameter is not inferred.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "tsx/redeclared-member": {
    frequency: "usual",
    reason:
      "The program is a script, whose interfaces a type of the platform can add to, so the rename of a member is refused.",
    failures: ["cautious: rename impl to paint: says unsafe", "cautious: rename base to paint: says unsafe"],
  },
  "tsx/parameter-names": {
    frequency: "usual",
    reason:
      "The key of a literal that is handed to a function is not followed to the type of the parameter, so the list stays open. The rename of a member is refused.",
    failures: ["cautious: references member: says partial", "cautious: rename member to file: says unsafe"],
  },
  "tsx/neighbour-import": {
    frequency: "usual",
    reason:
      "A new name that differs from the old one only in the size of its letters is refused, because a file system can take both for one.",
    failures: ["cautious: rename file to PORT: says unsafe"],
  },
  "tsx/two-spellings": {
    frequency: "rare",
    reason: "The preview refuses an edit where the source spells the name with an escape.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "tsx/static-and-mixin": {
    frequency: "usual",
    reason:
      "What a mixin function returns and what a program adds while it runs is not followed, and the rename of a member is refused.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references mix: misses u1",
      "cautious: references st: misses u2",
      "cautious: rename mix to mark: says unsafe",
      "cautious: rename st to tableName: says unsafe",
    ],
  },
  "tsx/split-body": {
    frequency: "rare",
    reason:
      "Nothing says which scripts run in one program, so the part in another file is only the likely meaning of a bare name.",
    failures: [
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "js/parameter-names": {
    frequency: "everyday",
    reason: "A property that only a constructor assigns has no declaration, so its uses lead nowhere.",
    failures: [
      "cautious: definition u3: not found",
      "cautious: definition u4: not found",
      "cautious: references um: not found",
      "cautious: rename um to file: no symbol at the declaration",
    ],
  },
  "js/neighbour-import": {
    frequency: "usual",
    reason:
      "A new name that differs from the old one only in the size of its letters is refused, because a file system can take both for one.",
    failures: ["cautious: rename file to PORT: says unsafe"],
  },
  "js/two-spellings": {
    frequency: "rare",
    reason: "The preview refuses an edit where the source spells the name with an escape.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "js/static-and-mixin": {
    frequency: "usual",
    reason: "What a program adds to a class while it runs is not followed, and the rename of a member is refused.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: references st: misses u3",
      "cautious: references mix: misses u1",
      "cautious: rename st to tableName: says unsafe",
      "cautious: rename mix to write: says unsafe",
    ],
  },
  "go/override-rename": {
    frequency: "everyday",
    reason: "The methods of a Go type decide which interfaces it satisfies, so the rename of a method is refused.",
    failures: ["cautious: rename impl to Size: says unsafe"],
  },
  "go/redeclared-member": {
    frequency: "rare",
    reason: "The methods of a Go type decide which interfaces it satisfies, so the rename of a method is refused.",
    failures: ["cautious: rename base to ID: says unsafe"],
  },
  "go/static-and-mixin": {
    frequency: "usual",
    reason: "The methods of a Go type decide which interfaces it satisfies, so the rename of a method is refused.",
    failures: ["cautious: rename mix to Write: says unsafe", "cautious: rename st to Title: says unsafe"],
  },
  "python/type-and-value": {
    frequency: "rare",
    reason: "Renaming an enum member named like a class is refused.",
    failures: ["cautious: rename member to Tree: says unsafe"],
  },
  "python/parameter-names": {
    frequency: "usual",
    reason:
      "The parameter of a method has the same name in the methods that it overrides, so its rename is refused. A label is not followed through `**`.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: references um: misses u1",
      "cautious: rename kw to heading: says unsafe",
      "cautious: rename um to heading: says unsafe",
      "cautious: rename p2 to day: says unsafe",
    ],
  },
  "python/build-variants": {
    frequency: "rare",
    reason: "A call that can mean either `TYPE_CHECKING` variant is no edge.",
    failures: ["cautious: graph u1: no call edge"],
  },
  "python/two-meanings": {
    frequency: "usual",
    reason: "The rename of a dataclass field is refused where a string has its name.",
    failures: ["cautious: rename field to title: says unsafe"],
  },
  "java/parameter-names": {
    frequency: "usual",
    reason: "The `name()` that every enum has is not known, so it leaves a field with that name in doubt.",
    failures: ["cautious: references field: says partial", "cautious: rename field to label: says unsafe"],
  },
  "java/neighbour-import": {
    frequency: "usual",
    reason: "What a type from a package has is not known, so a member of our own type with that name stays in doubt.",
    failures: ["cautious: references local: says partial", "cautious: rename local to make: says unsafe"],
  },
  "java/two-spellings": {
    frequency: "rare",
    reason: "A name with a unicode escape is only counted as a doubt.",
    failures: [
      "cautious: graph u1: no call edge",
      "cautious: graph u2: no call edge",
      "cautious: references fn: misses u1, u2",
      "cautious: rename fn to read: says unsafe",
    ],
  },
  "kotlin/parameter-names": {
    frequency: "usual",
    reason: "The `name` that every enum has is not known, so it leaves a property with that name in doubt.",
    failures: ["cautious: references prop: says partial", "cautious: rename prop to label: says unsafe"],
  },
  "kotlin/neighbour-import": {
    frequency: "usual",
    reason:
      "Whether an imported function takes the arguments is not known, so one of the package with that name stays in doubt.",
    failures: ["cautious: references local: says partial", "cautious: rename local to smallest: says unsafe"],
  },
  "kotlin/rename-target": {
    frequency: "rare",
    reason: "The edits put a keyword or a name that starts with a digit between backticks, which Kotlin accepts.",
    failures: ["wrong: rename fn to when: says safe", "wrong: rename fn to 2load: says safe"],
  },
  "cpp/redeclared-member": {
    frequency: "rare",
    reason: "The qualified base call and its references are found, but renaming either member is still refused.",
    failures: ["cautious: rename field to count: says unsafe", "cautious: rename base to length: says unsafe"],
  },
  "rust/unread-text": {
    frequency: "rare",
    reason: "A macro may have replaced the receiver, so the references of the old method stay partial.",
    failures: ["cautious: references old: says partial"],
  },
  "rust/build-variants": {
    frequency: "usual",
    reason: "Of two functions for a feature and for its absence the first opens, whatever the manifest turns on.",
    failures: ["wrong: definition u: opens fast", "wrong: graph u: edge to fast"],
  },
  "ruby/two-types": {
    frequency: "usual",
    reason: "Only a run says which of two values the variable has. One of the two methods is shown as likely.",
    failures: ["wrong: definition u: opens second"],
  },
  "ruby/type-and-value": {
    frequency: "rare",
    reason: "A method that is written like a constant keeps its name.",
    failures: ["cautious: rename fn to to_money: says unsafe"],
  },
  "ruby/neighbour-import": {
    frequency: "rare",
    reason:
      '`Set` after `require "set"` opens a class in a file that nothing loads. Two files define `width`, and the one that `require_relative` names is shown as likely.',
    failures: [
      "wrong: definition t: opens local",
      "wrong: references local: lists t",
      "cautious: references file: misses u2",
      "cautious: references dir: says partial",
      "cautious: rename local to Bag: says unsafe",
      "cautious: rename file to breadth: says unsafe",
    ],
  },
  "ruby/build-variants": {
    frequency: "usual",
    reason: "Only a run says which of two branches defines the method. One of them is shown as likely.",
    failures: ["wrong: definition u: opens win"],
  },
  "ruby/two-meanings": {
    frequency: "usual",
    reason: "The shorthand `{ name: }` is a key as well, so the rename of the local is refused.",
    failures: ["cautious: rename var to who: says unsafe"],
  },
  "ruby/unread-text": {
    frequency: "usual",
    reason: "A symbol that names the method (`send(:save)`) makes its list partial.",
    failures: ["cautious: references fn: says partial"],
  },
};

/** The gaps of each language. Those of the languages that the Rust engine reads stand here, all others in `gaps.ts`. */
export function scenarioGaps(isRust: boolean): Readonly<Record<string, ScenarioGap>> {
  const isOwned = (id: string): boolean =>
    /^(?:c|cpp|csharp|go|java|js|kotlin|python|ruby|rust|ts|tsx|zig)\//u.test(id) || (isRust && id.startsWith("php/"));
  const own = Object.entries(RUST_ENGINE_GAPS).filter(([id]) => isOwned(id));
  const others = Object.entries(SCENARIO_GAPS).filter(([id]) => !isOwned(id));
  return Object.fromEntries([...others, ...own]);
}
