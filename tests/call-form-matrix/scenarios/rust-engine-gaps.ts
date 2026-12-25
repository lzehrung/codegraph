/**
 * Where the Rust engine answers a scenario wrongly or cautiously, for the languages that it owns. The harness checks each
 * list exactly, so a fix has to take its entry out.
 */
import type { EngineDifference } from "../../helpers/engine-differences.js";
import type { ScenarioGap } from "../types.js";

/** The cells of the call-form matrix that state an answer of the TypeScript engine on which the engines differ on purpose. */
export const RUST_ENGINE_CELLS: Readonly<Record<string, EngineDifference>> = {
  "go/typed-interface-receiver": "an interface method",
  "go/untyped-shadow": "a local value",
  "go/unproven-local-named-like-type": "a local value",
  "go/inherited-member-unreadable-peer": "a file with a syntax error",
  "go/external-qualified-construction": "an outside Go package",
  "js/this-field": "a field of a script class",
  "js/inherited-field": "a field of a script class",
  "ts/constructed-callable-field": "a call through a property",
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
};

export const RUST_ENGINE_GAPS: Readonly<Record<string, ScenarioGap>> = {
  "ts/override-rename": {
    frequency: "usual",
    reason:
      "Code can need a member by key or by the shape of a type, so its rename is refused. The type of a callback parameter is not inferred.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "ts/redeclared-member": {
    frequency: "usual",
    reason: "Code can need a member by key or by the shape of a type, so its rename is refused.",
    failures: ["cautious: rename impl to paint: says unsafe", "cautious: rename base to paint: says unsafe"],
  },
  "ts/parameter-names": {
    frequency: "usual",
    reason:
      "Code can need a member by key or by the shape of a type, so its rename is refused. In JavaScript the type of a parameter is not known.",
    failures: ["cautious: references member: says partial", "cautious: rename member to file: says unsafe"],
  },
  "ts/neighbour-import": {
    frequency: "usual",
    reason:
      "A new name that differs from the old one only in the size of its letters is refused, because a file system can take both for one.",
    failures: ["cautious: rename file to PORT: says unsafe"],
  },
  "ts/build-variants": {
    frequency: "usual",
    reason:
      "The build for browsers calls the other file, so the call has an edge to both. The cell asks for the default build only.",
    failures: ["wrong: graph u: edge to web"],
  },
  "ts/two-meanings": {
    frequency: "everyday",
    reason: "One token stands for two names here, and no edit takes it apart.",
    failures: ["cautious: rename prop to store: says unsafe", "cautious: rename d to local: says unsafe"],
  },
  "ts/two-spellings": {
    frequency: "rare",
    reason: "The preview refuses an edit where the source spells the name with an escape.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "ts/unread-text": {
    frequency: "everyday",
    reason: "The rename preview answers for both engines here, and the fix is on its way to it.",
    failures: ["wrong: references fn: says complete", "wrong: rename fn to show: says safe"],
  },
  "ts/rename-target": {
    frequency: "usual",
    reason: "The rename preview answers for both engines here, and the fix is on its way to it.",
    failures: ["wrong: rename fn to delete: says safe", "wrong: rename fn to read: says safe"],
  },
  "ts/static-and-mixin": {
    frequency: "usual",
    reason:
      "Members that a program adds to a type while it runs are not followed, and the rename of a member is refused.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: references mix: misses u1",
      "cautious: references st: misses u2, u3",
      "cautious: rename mix to mark: says unsafe",
      "cautious: rename st to tableName: says unsafe",
    ],
  },
  "tsx/override-rename": {
    frequency: "usual",
    reason:
      "Code can need a member by key or by the shape of a type, so its rename is refused. The type of a callback parameter is not inferred.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "tsx/redeclared-member": {
    frequency: "usual",
    reason: "Code can need a member by key or by the shape of a type, so its rename is refused.",
    failures: ["cautious: rename impl to paint: says unsafe", "cautious: rename base to paint: says unsafe"],
  },
  "tsx/parameter-names": {
    frequency: "usual",
    reason:
      "Code can need a member by key or by the shape of a type, so its rename is refused. In JavaScript the type of a parameter is not known.",
    failures: ["cautious: references member: says partial", "cautious: rename member to file: says unsafe"],
  },
  "tsx/neighbour-import": {
    frequency: "usual",
    reason:
      "A new name that differs from the old one only in the size of its letters is refused, because a file system can take both for one.",
    failures: ["cautious: rename file to PORT: says unsafe"],
  },
  "tsx/build-variants": {
    frequency: "usual",
    reason:
      "The build for browsers calls the other file, so the call has an edge to both. The cell asks for the default build only.",
    failures: ["wrong: graph u: edge to web"],
  },
  "tsx/two-meanings": {
    frequency: "everyday",
    reason: "One token stands for two names here, and no edit takes it apart.",
    failures: ["cautious: rename prop to store: says unsafe", "cautious: rename d to local: says unsafe"],
  },
  "tsx/two-spellings": {
    frequency: "rare",
    reason: "The preview refuses an edit where the source spells the name with an escape.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "tsx/rename-target": {
    frequency: "usual",
    reason: "The rename preview answers for both engines here, and the fix is on its way to it.",
    failures: ["wrong: rename fn to delete: says safe", "wrong: rename fn to read: says safe"],
  },
  "tsx/static-and-mixin": {
    frequency: "usual",
    reason:
      "Members that a program adds to a type while it runs are not followed, and the rename of a member is refused.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: references mix: misses u1",
      "cautious: references st: misses u2, u3",
      "cautious: rename mix to mark: says unsafe",
      "cautious: rename st to tableName: says unsafe",
    ],
  },
  "js/parameter-names": {
    frequency: "everyday",
    reason:
      "Code can need a member by key or by the shape of a type, so its rename is refused. In JavaScript the type of a parameter is not known.",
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
  "js/build-variants": {
    frequency: "usual",
    reason:
      "The build for browsers calls the other file, so the call has an edge to both. The cell asks for the default build only.",
    failures: ["wrong: graph u: edge to web"],
  },
  "js/two-meanings": {
    frequency: "everyday",
    reason: "One token stands for two names here, and no edit takes it apart.",
    failures: ["cautious: rename d to local: says unsafe"],
  },
  "js/two-spellings": {
    frequency: "rare",
    reason: "The preview refuses an edit where the source spells the name with an escape.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "js/rename-target": {
    frequency: "usual",
    reason: "The rename preview answers for both engines here, and the fix is on its way to it.",
    failures: ["wrong: rename fn to delete: says safe", "wrong: rename fn to read: says safe"],
  },
  "js/static-and-mixin": {
    frequency: "usual",
    reason:
      "Members that a program adds to a type while it runs are not followed, and the rename of a member is refused.",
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
    reason: "Code can need a member by key or by the shape of a type, so its rename is refused.",
    failures: ["cautious: rename impl to Size: says unsafe"],
  },
  "go/redeclared-member": {
    frequency: "rare",
    reason: "Code can need a member by key or by the shape of a type, so its rename is refused.",
    failures: ["cautious: rename base to ID: says unsafe"],
  },
  "go/unread-text": {
    frequency: "everyday",
    reason: "The rename preview answers for both engines here, and the fix is on its way to it.",
    failures: ["wrong: rename fn to Heading: says safe"],
  },
  "go/rename-target": {
    frequency: "usual",
    reason: "The rename preview answers for both engines here, and the fix is on its way to it.",
    failures: [
      "wrong: rename fn to func: says safe",
      "wrong: rename fn to read: says safe",
      "wrong: rename fn to init: says safe",
    ],
  },
  "go/static-and-mixin": {
    frequency: "usual",
    reason: "Code can need a member by key or by the shape of a type, so its rename is refused.",
    failures: ["cautious: rename mix to Write: says unsafe", "cautious: rename st to Title: says unsafe"],
  },
};
