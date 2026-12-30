/**
 * Where the Rust engine answers a scenario wrongly or cautiously, for the languages that it owns. The harness checks each
 * list exactly, so a fix has to take its entry out.
 */
import type { useTypeScriptEngine } from "../../helpers/engine.js";
import type { ScenarioGap } from "../types.js";
import { SCENARIO_GAPS } from "./gaps.js";

/** The cells of the call-form matrix that state an answer of the TypeScript engine on which the engines differ on purpose. */
export const RUST_ENGINE_CELLS: Readonly<Record<string, Parameters<typeof useTypeScriptEngine>[0]>> = {
  "go/typed-interface-receiver": "an interface method",
  "go/untyped-shadow": "a local value",
  "go/unproven-local-named-like-type": "a local value",
  "go/inherited-member-unreadable-peer": "a file with a syntax error",
  "go/external-qualified-construction": "an outside Go package",
  "ts/interface-property-read": "an implemented interface",
  "ts/redeclared-interface-property-call": "an implemented interface",
  "tsx/interface-property-read": "an implemented interface",
  "tsx/redeclared-interface-property-call": "an implemented interface",
  "ts/inherited-member-static-shadow": "a static member of the same name",
  "ts/split-generic-method-shadowing": "a name on two lines",
  "ts/split-generic-method-optional": "a name on two lines",
  "ts/split-generic-method-readonly": "a name on two lines",
  "ts/split-generic-method-readonly-optional": "a name on two lines",
  "tsx/split-generic-method-shadowing": "a name on two lines",
  "tsx/split-generic-method-optional": "a name on two lines",
  "tsx/split-generic-method-readonly": "a name on two lines",
  "tsx/split-generic-method-readonly-optional": "a name on two lines",
  "python/member-read": "a Python attribute that a function reads",
  "python/packaged-source-root": "a Python project in another one",
  "python/keyword-argument-label": "a Python argument label",
  "python/recursive-keyword-argument-label": "a Python argument label",
  "python/rebound-recursive-keyword-argument-label": "a Python argument label",
  "python/self-keyword-argument-label": "a Python argument label",
  "python/static-receiver-keyword-only-shadow": "a Python argument label",
  "python/bare-call": "a Python list with a doubt",
  "python/bare-call-decorated-export": "a Python list with a doubt",
  "python/bare-call-conditional-closure": "a Python name with several bindings",
  "python/bare-call-rebound-closure": "a Python name with several bindings",
  "python/bare-call-eager-after-rebound-def": "a Python name with several bindings",
  "python/construction": "a call of a Python class",
};

export const RUST_ENGINE_GAPS: Readonly<Record<string, ScenarioGap>> = {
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
      "Nothing says which scripts run in one program, so a bare name that a part in another file can mean stays open.",
    failures: [
      "cautious: definition u: not found",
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
      "Nothing says which scripts run in one program, so a bare name that a part in another file can mean stays open.",
    failures: [
      "cautious: definition u: not found",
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
};

/** The gaps for Rust sources, which the Rust engine reads only on request so far (`RUST_SOURCE_ENGINE`). */
export const RUST_SOURCE_GAPS: Readonly<Record<string, ScenarioGap>> = {
  "rust/build-variants": {
    frequency: "usual",
    reason: "Of two functions for a feature and for its absence the first opens, whatever the manifest turns on.",
    failures: ["wrong: definition u: opens fast", "wrong: graph u: edge to fast"],
  },
};

/** The gaps of the engines that answer: those of the TypeScript engine, except where the Rust engine owns the language. */
export function scenarioGaps(isRust: boolean, readsRustSources = false): Readonly<Record<string, ScenarioGap>> {
  if (!isRust) return SCENARIO_GAPS;
  const owned = readsRustSources ? /^(?:go|js|python|rust|ts|tsx)\//u : /^(?:go|js|python|ts|tsx)\//u;
  const others = Object.entries(SCENARIO_GAPS).filter(([id]) => !owned.test(id));
  return { ...Object.fromEntries(others), ...RUST_ENGINE_GAPS, ...(readsRustSources ? RUST_SOURCE_GAPS : {}) };
}
