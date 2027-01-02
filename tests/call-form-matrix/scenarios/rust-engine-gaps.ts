/**
 * Where the Rust engine answers a scenario wrongly or cautiously, for the languages that it owns. The harness checks each
 * list exactly, so a fix has to take its entry out.
 */
import type { useTypeScriptEngine } from "../../helpers/engine.js";
import type { MatrixCell, ScenarioGap } from "../types.js";
import { SCENARIO_GAPS } from "./gaps.js";

/** The cells of the call-form matrix that state an answer of the TypeScript engine on which the engines differ on purpose. */
export const RUST_ENGINE_CELLS: Readonly<Record<string, Parameters<typeof useTypeScriptEngine>[0]>> = {
  "c/header-declaration-name": "a C or C++ function that several files declare",
  "cpp/bare-call": "a C or C++ function that several files declare",
  "cpp/class-type-alias-qualified-call": "a C or C++ function that several files declare",
  "cpp/implicit-this-field-receiver": "a C or C++ function that several files declare",
  "cpp/overload-arity": "a C or C++ function that several files declare",
  "cpp/qualified-inherited-member": "a C or C++ function that several files declare",
  "cpp/conditional-same-signature": "a C or C++ name that each build has for itself",
  "cpp/inherited-member-static-hides": "a likely definition",
  "php/named-argument-label": "an argument that PHP passes by name",
  "php/imported-alias-renamed-path": "another name that a PHP clause gives",
  "php/adapted-trait-blocks-parent": "a PHP method that a class takes with a choice",
  "php/trait-as-keeps-original": "a PHP method that a class takes with a choice",
  "php/adapted-trait-subclass-blocks-parent": "a PHP method that a class takes with a choice",
  "php/adapted-trait-parent-call-blocks-grandparent": "a PHP method that a class takes with a choice",
  "php/trait-unqualified-alias-blocks-parent": "a PHP method that a class takes with a choice",
  "php/bare-call-excludes-trait-method": "a PHP method with the name of a called function",
  "php/bare-class-call-excludes-composed-method": "a PHP method with the name of a called function",
  "swift/untyped-shadow": "a Swift receiver with a known result",
  "swift/named-argument-label": "a Swift call with a shared argument label",
  "swift/construction": "a Swift construction",
  "swift/nested-construction": "a Swift construction",
  "swift/miscounted-lone-member": "a rejected Swift call",
  "swift/pattern-bound-local-beside-property-and-method": "the place of a doubt",
  "java/constructor-property": "a member of a known Java or Kotlin value",
  "java/untyped-shadow": "a member of a known Java or Kotlin value",
  "java/enclosing-field-inner": "a member of a known Java or Kotlin value",
  "java/enclosing-field-indirect": "a member of a known Java or Kotlin value",
  "java/enclosing-field-anonymous": "a member of a known Java or Kotlin value",
  "java/enclosing-field-local": "a member of a known Java or Kotlin value",
  "java/enclosing-field-generic": "a member of a known Java or Kotlin value",
  "java/enclosing-field-project-interface": "a member of a known Java or Kotlin value",
  "java/enclosing-field-external-interface": "a member of a known Java or Kotlin value",
  "java/enclosing-field-external-class": "a member of a known Java or Kotlin value",
  "java/overload-arity-inherited": "a Java or Kotlin call among overloads",
  "kotlin/untyped-shadow": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-inner": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-indirect": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-anonymous": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-local": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-generic": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-project-interface": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-external-interface": "a member of a known Java or Kotlin value",
  "kotlin/enclosing-field-external-class": "a member of a known Java or Kotlin value",
  "kotlin/named-argument-label": "a member of a known Java or Kotlin value",
  "kotlin/recursive-named-argument-label": "a member of a known Java or Kotlin value",
  "kotlin/annotation-named-argument-label": "a member of a known Java or Kotlin value",
  "kotlin/delegated-constructor-named-argument-label": "a member of a known Java or Kotlin value",
  "kotlin/data-class-copy-named-argument-label": "a member of a known Java or Kotlin value",
  "kotlin/extension-accessor-function-before-property": "a receiver in Kotlin",
  "kotlin/factory-named-extension-receiver": "a receiver in Kotlin",
  "kotlin/ambiguous-extension-no-global-fallback": "a receiver in Kotlin",
  "kotlin/default-package-construction": "a constructor in Kotlin",
  "kotlin/qualified-package-construction": "a constructor in Kotlin",
  "kotlin/incomplete-wildcard-factory": "the package of a Java or Kotlin file",
  "kotlin/construction": "a constructor in Kotlin",
  "kotlin/overload-arity": "a Java or Kotlin call among overloads",
  "kotlin/lambda-receiver-unproven": "a receiver in Kotlin",
  "kotlin/unproven-receiver-is-not-a-container": "a member of a known Java or Kotlin value",
  "ruby/bare-field": "a Ruby call on a known value",
  "ruby/this-field": "a Ruby call on a known value",
  "ruby/bare-call": "a Ruby call on a known value",
  "ruby/generated-reader-sibling-class": "a Ruby name that a word makes",
  "ruby/generated-accessor-static-receiver": "a Ruby name that a word makes",
  "ruby/static-receiver-redefined-method": "the class level of Ruby",
  "ruby/qualified-call-other-constant": "the class level of Ruby",
  "ruby/singleton-class-body-call": "a Ruby call that stays open",
  "ruby/static-receiver-sibling-class-method": "the class level of Ruby",
  "ruby/bare-call-reopened-redefinition": "a Ruby class that several files open",
};

/** The cells whose known gap only the TypeScript engine has. */
const CLOSED_BY_RUST: ReadonlySet<string> = new Set(["ruby/inherited-field"]);
const CLOSED_ON_TRIAL: ReadonlySet<string> = new Set([
  "php/this-field",
  "php/constructor-property",
  "php/inherited-field",
]);

/** The cells as the engine in question answers them, each with the gaps that this engine has. */
export function cellsOf(cells: readonly MatrixCell[], isRust: boolean, isOnTrial = false): readonly MatrixCell[] {
  return cells.map(({ knownGap, ...cell }) => {
    const isClosed = (isRust && CLOSED_BY_RUST.has(cell.id)) || (isOnTrial && CLOSED_ON_TRIAL.has(cell.id));
    const isOpen = knownGap && !isClosed;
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
  "php/override-rename": {
    frequency: "everyday",
    reason: "Code at the top of the file calls the method on a value that any including file can change.",
    failures: ["cautious: rename impl to size: says unsafe"],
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
    failures: ["cautious: references prop: misses u", "cautious: rename prop to title: says unsafe"],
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
      "cautious: references mix: misses u1",
      "cautious: references st: misses u2, u3",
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
      "cautious: references fn: misses u1",
      "cautious: references other: misses u2",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "swift/neighbour-import": {
    frequency: "rare",
    reason: "The hidden type still has a possible use in the adjoining module.",
    failures: ["cautious: references hidden: says partial"],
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

/** The gaps of the engines that answer: those of the TypeScript engine, except where the Rust engine owns the language. */
export function scenarioGaps(isRust: boolean): Readonly<Record<string, ScenarioGap>> {
  const owned = isRust ? /^(?:c|cpp|go|java|js|kotlin|python|ruby|rust|ts|tsx|zig)\//u : /^(?:go|js|python|ts|tsx)\//u;
  const own = Object.entries(RUST_ENGINE_GAPS).filter(([id]) => owned.test(id));
  const others = Object.entries(SCENARIO_GAPS).filter(([id]) => !owned.test(id));
  return Object.fromEntries([...others, ...own]);
}
