/** Where today's engine answers a scenario wrongly or cautiously. The harness checks each list exactly. */
import type { ScenarioGap } from "../types.js";

export const SCENARIO_GAPS: Readonly<Record<string, ScenarioGap>> = {
  "ts/type-and-value": {
    frequency: "everyday",
    reason:
      "A `const` and a `type` with one name are merged: value uses open the type, and renaming either one is refused.",
    failures: [
      "wrong: definition q: opens type",
      "wrong: definition v1: opens type",
      "wrong: references type: lists q",
      "wrong: references type: lists v1",
      "cautious: references type: says partial",
      "wrong: references value: misses q, v1, says complete",
      "cautious: rename type to Account: says unsafe",
      "cautious: rename value to users: says unsafe",
    ],
  },
  "ts/override-rename": {
    frequency: "usual",
    reason:
      "Renaming a method with implementations in the project is refused instead of renaming the family. A call on an inferred callback parameter has no target.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "ts/redeclared-member": {
    frequency: "usual",
    reason: "Renaming an interface property or the method that implements it is refused.",
    failures: ["cautious: rename impl to paint: says unsafe", "cautious: rename base to paint: says unsafe"],
  },
  "ts/parameter-names": {
    frequency: "usual",
    reason: "Renaming a field or a type that a parameter shares its name with is refused.",
    failures: [
      "cautious: references member: says partial",
      "cautious: references type: says partial",
      "cautious: rename member to file: says unsafe",
      "cautious: rename type to Dir: says unsafe",
    ],
  },
  "ts/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename file to PORT: says unsafe"],
  },
  "ts/re-export": {
    frequency: "rare",
    reason:
      "A missing name on a namespace import is listed and renamed as a use of the private function of that name; renaming the exported one is refused.",
    failures: [
      "wrong: references hidden: lists u4",
      "cautious: rename load to read: says unsafe",
      "wrong: rename hidden to assist: says safe but edits [hidden, u0, u4]",
    ],
  },
  "ts/nesting": {
    frequency: "usual",
    reason: "A call inside a nested or dotted namespace opens the outer function of the same name.",
    failures: [
      "wrong: definition u2: opens top",
      "wrong: graph u2: edge to top",
      "wrong: definition u6: opens top",
      "wrong: graph u6: edge to top",
      "wrong: references top: lists u2",
      "wrong: references top: lists u6",
      "cautious: references top: says partial",
      "wrong: references deep: misses u2, u6, says complete",
      "cautious: references inner: misses u4",
      "cautious: rename top to base: says unsafe",
      "wrong: rename deep to assist: renames top instead",
      "cautious: rename inner to size: says unsafe",
    ],
  },
  "ts/two-meanings": {
    frequency: "everyday",
    reason: "Renaming a shorthand property or constructor property is refused.",
    failures: [
      "cautious: references var: says partial",
      "cautious: references prop: says partial",
      "cautious: rename var to title: says unsafe",
      "cautious: rename prop to store: says unsafe",
    ],
  },
  "ts/two-spellings": {
    frequency: "rare",
    reason: "An escaped spelling is not the same name: it is missed, and the rename that skips it is called safe.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "wrong: references fn: misses u2, says complete",
      "wrong: rename fn to read: says safe but edits [fn, u1]",
    ],
  },
  "ts/static-and-mixin": {
    frequency: "usual",
    reason: "Members from a mixin function, and static members through a value, are not found.",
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
  "ts/gained-member": {
    frequency: "rare",
    reason:
      "The new name of a member is not compared with what an interface that extends its type gets from another one.",
    failures: ["wrong: rename fn to amount: says safe", "wrong: rename other to price: says safe"],
  },
  "ts/split-body": {
    frequency: "rare",
    reason: "A bare name in one part of a namespace does not find what another file declares in it.",
    failures: [
      "cautious: definition u: not found",
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
      "cautious: references decoy: says partial",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "ts/implicit-name": {
    frequency: "rare",
    reason: "A new name that Node gives to the top of every CommonJS file is accepted.",
    failures: ["wrong: rename fn to exports: says safe", "wrong: rename fn to require: says safe"],
  },
  "tsx/type-and-value": {
    frequency: "everyday",
    reason:
      "A `const` and a `type` with one name are merged: value uses open the type, and renaming either one is refused.",
    failures: [
      "wrong: definition q: opens type",
      "wrong: definition v1: opens type",
      "wrong: references type: lists q",
      "wrong: references type: lists v1",
      "cautious: references type: says partial",
      "wrong: references value: misses q, v1, says complete",
      "cautious: rename type to Account: says unsafe",
      "cautious: rename value to users: says unsafe",
    ],
  },
  "tsx/override-rename": {
    frequency: "usual",
    reason:
      "Renaming a method with implementations in the project is refused instead of renaming the family. A call on an inferred callback parameter has no target.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "tsx/redeclared-member": {
    frequency: "usual",
    reason: "Renaming an interface property or the method that implements it is refused.",
    failures: ["cautious: rename impl to paint: says unsafe", "cautious: rename base to paint: says unsafe"],
  },
  "tsx/parameter-names": {
    frequency: "usual",
    reason: "Renaming a field or a type that a parameter shares its name with is refused.",
    failures: [
      "cautious: references member: says partial",
      "cautious: references type: says partial",
      "cautious: rename member to file: says unsafe",
      "cautious: rename type to Dir: says unsafe",
    ],
  },
  "tsx/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename file to PORT: says unsafe"],
  },
  "tsx/re-export": {
    frequency: "rare",
    reason:
      "A missing name on a namespace import is listed and renamed as a use of the private function of that name; renaming the exported one is refused.",
    failures: [
      "wrong: references hidden: lists u4",
      "cautious: rename load to read: says unsafe",
      "wrong: rename hidden to assist: says safe but edits [hidden, u0, u4]",
    ],
  },
  "tsx/nesting": {
    frequency: "usual",
    reason: "A call inside a nested or dotted namespace opens the outer function of the same name.",
    failures: [
      "wrong: definition u2: opens top",
      "wrong: graph u2: edge to top",
      "wrong: definition u6: opens top",
      "wrong: graph u6: edge to top",
      "wrong: references top: lists u2",
      "wrong: references top: lists u6",
      "cautious: references top: says partial",
      "wrong: references deep: misses u2, u6, says complete",
      "cautious: references inner: misses u4",
      "cautious: rename top to base: says unsafe",
      "wrong: rename deep to assist: renames top instead",
      "cautious: rename inner to size: says unsafe",
    ],
  },
  "tsx/two-meanings": {
    frequency: "everyday",
    reason: "Renaming a shorthand property or constructor property is refused.",
    failures: [
      "cautious: references var: says partial",
      "cautious: references prop: says partial",
      "cautious: rename var to title: says unsafe",
      "cautious: rename prop to store: says unsafe",
    ],
  },
  "tsx/two-spellings": {
    frequency: "rare",
    reason: "An escaped spelling is not the same name: it is missed, and the rename that skips it is called safe.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "wrong: references fn: misses u2, says complete",
      "wrong: rename fn to read: says safe but edits [fn, u1]",
    ],
  },
  "tsx/unread-text": {
    frequency: "usual",
    reason: "A method of an object literal is not followed from a property access.",
    failures: [
      "cautious: definition u: not found",
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
    ],
  },
  "tsx/static-and-mixin": {
    frequency: "usual",
    reason: "Members from a mixin function, and static members through a value, are not found.",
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
  "tsx/gained-member": {
    frequency: "rare",
    reason:
      "The new name of a member is not compared with what an interface that extends its type gets from another one.",
    failures: ["wrong: rename fn to amount: says safe", "wrong: rename other to price: says safe"],
  },
  "tsx/split-body": {
    frequency: "rare",
    reason: "A bare name in one part of a namespace does not find what another file declares in it.",
    failures: [
      "cautious: definition u: not found",
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
      "cautious: references decoy: says partial",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "tsx/implicit-name": {
    frequency: "rare",
    reason: "A new name that Node gives to the top of every CommonJS file is accepted.",
    failures: ["wrong: rename fn to exports: says safe", "wrong: rename fn to require: says safe"],
  },
  "js/parameter-names": {
    frequency: "everyday",
    reason: "A property that only the constructor assigns is not a symbol.",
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
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename file to PORT: says unsafe"],
  },
  "js/re-export": {
    frequency: "rare",
    reason:
      "A missing name on a namespace import is listed and renamed as a use of the private function of that name; renaming the exported one is refused.",
    failures: [
      "wrong: references hidden: lists u4",
      "cautious: rename load to read: says unsafe",
      "wrong: rename hidden to assist: says safe but edits [hidden, u0, u4]",
    ],
  },
  "js/two-meanings": {
    frequency: "everyday",
    reason: "Renaming a shorthand property is refused.",
    failures: ["cautious: references var: says partial", "cautious: rename var to title: says unsafe"],
  },
  "js/two-spellings": {
    frequency: "rare",
    reason: "An escaped spelling is not the same name: it is missed, and the rename that skips it is called safe.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "wrong: references fn: misses u2, says complete",
      "wrong: rename fn to read: says safe but edits [fn, u1]",
    ],
  },
  "js/static-and-mixin": {
    frequency: "usual",
    reason: "Mixed-in methods and statics reached through `this.constructor` are not found.",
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
  "js/gained-member": {
    frequency: "usual",
    reason: "The new name of a member is not compared with what its class inherits.",
    failures: ["wrong: rename fn to amount: says safe", "wrong: rename other to price: says safe"],
  },
  "js/implicit-name": {
    frequency: "everyday",
    reason:
      "A function that `exports.name = () => ...` exports is opened at the arrow function, so the exported name has no uses and no rename.",
    failures: [
      "wrong: definition u0: opens lib.js:1:16",
      "wrong: definition u: opens lib.js:1:16",
      "wrong: graph u: edge to lib.js:1:16",
      "cautious: references fn: not found",
      "cautious: rename fn to loadAll: no symbol at the declaration",
    ],
  },
  "python/two-types": {
    frequency: "everyday",
    reason: "A variable that may hold either class opens only the first, and renaming either method is called safe.",
    failures: [
      "wrong: definition u: opens first",
      "wrong: graph u: edge to first",
      "wrong: references second: says complete",
      "wrong: rename first to start: says safe",
      "wrong: rename second to start: says safe",
    ],
  },
  "python/type-and-value": {
    frequency: "rare",
    reason: "Renaming an enum member named like a class is refused.",
    failures: ["cautious: rename member to Tree: says unsafe"],
  },
  "python/parameter-names": {
    frequency: "everyday",
    reason: "A keyword argument is missed by the parameter's references, so the list is partial.",
    failures: [
      "cautious: definition k1: not found",
      "cautious: definition u1: not found",
      "cautious: references kw: misses k1",
      "cautious: references um: misses u1",
      "cautious: rename kw to heading: refused",
      "cautious: rename um to heading: says unsafe",
      "cautious: rename p2 to day: refused",
    ],
  },
  "python/neighbour-import": {
    frequency: "rare",
    reason:
      "`from app.util import` opens `util.py` although the package `util/` wins, and the rename of the package function is called safe.",
    failures: [
      "wrong: definition u2: opens mod",
      "wrong: graph u2: edge to mod",
      "cautious: references local: says partial",
      "wrong: references mod: lists i",
      "wrong: references mod: lists u2",
      "wrong: references pkg: misses i, u2, says complete",
      "wrong: rename pkg to build: says safe but edits [pkg]",
    ],
  },
  "python/re-export": {
    frequency: "usual",
    reason: "Renaming a name that a package re-exports or a private name is refused.",
    failures: [
      "cautious: references hidden: says partial",
      "cautious: rename load to read: says unsafe",
      "cautious: rename hidden to _assist: says unsafe",
    ],
  },
  "python/nesting": {
    frequency: "usual",
    reason: "A method inherited from a nested base class is not found.",
    failures: ["cautious: definition u3: not found", "cautious: graph u3: no call edge"],
  },
  "python/build-variants": {
    frequency: "rare",
    reason: "Renaming either `TYPE_CHECKING` variant is called safe while the other branch keeps the old name.",
    failures: [
      "cautious: graph u1: no call edge",
      "wrong: rename impl to Sender: says safe",
      "wrong: rename stub to Sender: says safe",
    ],
  },
  "python/two-meanings": {
    frequency: "everyday",
    reason: "A dataclass keyword argument is not a use of the field.",
    failures: [
      "cautious: definition kw: not found",
      "cautious: references field: misses kw",
      "cautious: rename field to title: says unsafe",
    ],
  },
  "python/unread-text": {
    frequency: "everyday",
    reason: "A word in a comment inside a function opens that function.",
    failures: ["wrong: definition c: opens caller"],
  },
  "php/header-bindings": {
    frequency: "everyday",
    reason: "A loop variable inside a function is bound to the global of the same name, which the function cannot see.",
    failures: [
      "wrong: definition ua: opens outer",
      "wrong: definition ub: opens outer",
      "cautious: definition uc: not found",
      "wrong: definition after: opens outer",
      "wrong: references outer: lists a",
      "wrong: references outer: lists after",
      "wrong: references outer: lists b",
      "wrong: references outer: lists ua",
      "wrong: references outer: lists ub",
      "wrong: references a: are those of outer",
      "cautious: rename outer to label: refused",
      "wrong: rename a to entry: renames outer instead",
    ],
  },
  "php/reassignment": {
    frequency: "everyday",
    reason:
      "With `global`, each assignment is taken for a new variable: the global's list misses uses and is called complete.",
    failures: [
      "wrong: definition w1: opens w1",
      "wrong: definition r1: opens w1",
      "wrong: definition r2: opens w2",
      "wrong: references glob: misses w1, r1, says complete",
      "wrong: references local: misses r2, r3, says complete",
      "cautious: rename glob to sum: refused",
    ],
  },
  "php/two-types": {
    frequency: "everyday",
    reason: "A variable that may hold either class opens only the first, and renaming either method is called safe.",
    failures: [
      "wrong: definition u: opens first",
      "wrong: graph u: edge to first",
      "wrong: references second: says complete",
      "wrong: rename first to start: says safe",
      "wrong: rename second to start: says safe",
    ],
  },
  "php/type-and-value": {
    frequency: "rare",
    reason: "A module-level construction has no call edge.",
    failures: ["cautious: graph u2: no call edge"],
  },
  "php/override-rename": {
    frequency: "everyday",
    reason: "Renaming only an implementation of an interface method is called safe.",
    failures: ["wrong: rename impl to size: says safe but edits [impl]"],
  },
  "php/redeclared-member": {
    frequency: "everyday",
    reason: "`$this->name` (a property) opens the method `name()`, and renaming the method rewrites the property read.",
    failures: [
      "wrong: definition u1: opens meth",
      "wrong: references prop: misses u1, says complete",
      "wrong: references meth: lists u1",
      "cautious: rename prop to title: says unsafe",
      "wrong: rename meth to label: says safe but edits [meth, u1, u2]",
    ],
  },
  "php/parameter-names": {
    frequency: "everyday",
    reason: "A named argument is missed by the parameter's references, so the list is partial.",
    failures: [
      "cautious: definition k: not found",
      "cautious: definition k2: not found",
      "cautious: references prop: misses k",
      "cautious: references p2: misses k2",
      "cautious: rename cls to Payload: says unsafe",
      "cautious: rename prop to uri: says unsafe",
      "cautious: rename p2 to route: refused",
    ],
  },
  "php/neighbour-import": {
    frequency: "rare",
    reason: "An unqualified built-in call in a namespace opens a same-named function of another namespace.",
    failures: [
      "wrong: definition u: opens local",
      "wrong: graph u: edge to local",
      "wrong: references local: lists u",
      "cautious: references cls: says partial",
      "cautious: rename local to length: says unsafe",
      "cautious: rename cls to Stamp: says unsafe",
    ],
  },
  "php/re-export": {
    frequency: "usual",
    reason: "Renaming an imported function or class is refused, and calls through them have no edge.",
    failures: ["cautious: graph u2: no call edge", "cautious: rename load to read: says unsafe"],
  },
  "php/build-variants": {
    frequency: "usual",
    reason: "Renaming one of two conditional definitions is called safe.",
    failures: ["wrong: rename posix to browse: says safe"],
  },
  "php/two-meanings": {
    frequency: "everyday",
    reason: "A named argument to a promoted constructor parameter is not a use of the property.",
    failures: [
      "cautious: definition k: not found",
      "cautious: references prop: misses k",
      "cautious: rename prop to title: says unsafe",
      "cautious: rename var to who: refused",
    ],
  },
  "php/two-spellings": {
    frequency: "usual",
    reason: "Calls that differ only in letter case are missed; the rename is refused.",
    failures: [
      "cautious: graph c: no call edge",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references m: misses u2",
      "cautious: rename fn to readUser: says unsafe",
      "cautious: rename m to listAll: says unsafe",
    ],
  },
  "php/unread-text": {
    frequency: "usual",
    reason: "A method called on `(new Store())` directly is not found.",
    failures: [
      "cautious: definition u: not found",
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
    ],
  },
  "php/rename-target": {
    frequency: "rare",
    reason: "The name of a built-in function is accepted.",
    failures: ["wrong: rename fn to strlen: says safe"],
  },
  "php/static-and-mixin": {
    frequency: "everyday",
    reason: "Static calls through an object and trait methods are not found.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: definition u4: not found",
      "cautious: graph u4: no call edge",
      "cautious: references mix: says partial",
      "cautious: rename mix to write: says unsafe",
    ],
  },
  "php/gained-member": {
    frequency: "usual",
    reason: "The new name of a method is not compared with the methods of another trait that the same class uses.",
    failures: ["wrong: rename fn to amount: says safe", "wrong: rename other to price: says safe"],
  },
  "php/split-body": {
    frequency: "everyday",
    reason:
      "A call of a function that another file of the namespace declares counts as an import, and the preview refuses it because no import names the function.",
    failures: ["cautious: rename fn to cost: says unsafe"],
  },
  "go/override-rename": {
    frequency: "everyday",
    reason: "Renaming a method with implementations in the project is refused instead of renaming the family.",
    failures: ["cautious: rename impl to Size: says unsafe"],
  },
  "go/redeclared-member": {
    frequency: "rare",
    reason: "Renaming a method that a field hides is refused.",
    failures: ["cautious: rename base to ID: says unsafe"],
  },
  "go/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to Folder: says unsafe"],
  },
  "go/re-export": {
    frequency: "rare",
    reason: "A type alias used through another package is not found.",
    failures: ["cautious: definition u3: not found", "cautious: rename load to Read: says unsafe"],
  },
  "go/static-and-mixin": {
    frequency: "usual",
    reason: "Method expressions (`Repo.Name(r)`) have no call edge; renaming a promoted method is refused.",
    failures: [
      "cautious: graph u2: no call edge",
      "cautious: graph u3: no call edge",
      "cautious: rename mix to Write: says unsafe",
      "cautious: rename st to Title: says unsafe",
    ],
  },
  "java/local-from-outer": {
    frequency: "rare",
    reason: "The references of a local list the call of the method with the same name.",
    failures: ["wrong: references local: lists use"],
  },
  "java/two-types": {
    frequency: "everyday",
    reason: "A call on an interface variable has no target.",
    failures: ["cautious: definition u: not found", "cautious: graph u: no call edge"],
  },
  "java/type-and-value": {
    frequency: "rare",
    reason: "An enum constant named like a class is merged with it: renaming the class renames the constant.",
    failures: [
      "wrong: references cls: lists constant",
      "wrong: rename cls to Branch: says safe but edits [cls, constant, u2, u4]",
      "wrong: rename constant to Tree: renames cls instead",
    ],
  },
  "java/override-rename": {
    frequency: "everyday",
    reason: "Renaming a method with implementations in the project is refused instead of renaming the family.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "java/redeclared-member": {
    frequency: "rare",
    reason: "A field and a method with one name are both unresolved through the object.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references field: misses u1",
      "cautious: references meth: misses u2",
      "cautious: rename field to total: says unsafe",
      "cautious: rename meth to size: says unsafe",
    ],
  },
  "java/parameter-names": {
    frequency: "rare",
    reason:
      "A parameter named like its type claims the type annotation: renaming the parameter renames the type there.",
    failures: [
      "wrong: references p2: lists t1",
      "cautious: references field: says partial",
      "wrong: rename p2 to shade: says safe but edits [p2, t1, v2]",
      "cautious: rename field to label: says unsafe",
    ],
  },
  "java/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to make: says unsafe"],
  },
  "java/re-export": {
    frequency: "usual",
    reason: "Renaming a statically imported method is refused.",
    failures: ["cautious: rename load to read: says unsafe"],
  },
  "java/two-meanings": {
    frequency: "everyday",
    reason: "A record component's accessor call is not found.",
    failures: [
      "cautious: definition u: not found",
      "cautious: references comp: misses u",
      "cautious: rename comp to title: says unsafe",
    ],
  },
  "java/two-spellings": {
    frequency: "rare",
    reason: "A unicode-escaped spelling is not found.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references fn: misses u2",
      "cautious: rename fn to read: says unsafe",
    ],
  },
  "c/parameter-names": {
    frequency: "everyday",
    reason: "A parameter cannot be renamed.",
    failures: ["cautious: rename param to cfg: refused"],
  },
  "c/neighbour-import": {
    frequency: "rare",
    reason: "A quoted include of a name that two folders hold is not resolved.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references local: says partial",
      "cautious: references near: misses u2",
      "cautious: references far: says partial",
      "cautious: rename local to root: says unsafe",
      "cautious: rename far to w2: says unsafe",
    ],
  },
  "c/nesting": {
    frequency: "usual",
    reason: "A member read from a returned struct is not found.",
    failures: ["cautious: definition u: not found"],
  },
  "c/build-variants": {
    frequency: "everyday",
    reason: "A call with two `#ifdef` definitions opens the first one.",
    failures: ["wrong: definition u: opens win", "wrong: graph u: edge to win"],
  },
  "c/unread-text": {
    frequency: "everyday",
    reason: "A call in a macro body is not read, yet the list is called complete and the rename safe.",
    failures: ["wrong: references fn: says complete", "wrong: rename fn to fetch: says safe"],
  },
  "cpp/type-and-value": {
    frequency: "usual",
    reason:
      "`struct stats s` is taken for a new declaration: the call of the function `stats` opens it, and the rename that misses that call is called safe.",
    failures: [
      "wrong: definition t2: opens t2",
      "wrong: definition u1: opens t2",
      "wrong: graph u1: edge to t2",
      "cautious: references tag: misses t2",
      "wrong: references fn: misses u1, says complete",
      "cautious: rename tag to report: says unsafe",
      "wrong: rename fn to total: says safe but edits [fn]",
    ],
  },
  "cpp/unknown-receiver": {
    frequency: "everyday",
    reason: "A call on a template parameter is missed, yet the list is called complete and the rename safe.",
    failures: ["wrong: references run: says complete", "wrong: rename run to execute: says safe"],
  },
  "cpp/override-rename": {
    frequency: "everyday",
    reason: "Renaming a method with implementations in the project is refused instead of renaming the family.",
    failures: ["cautious: rename impl to size: says unsafe"],
  },
  "cpp/redeclared-member": {
    frequency: "rare",
    reason: "A qualified base call is not found; renaming either member is refused.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references field: says partial",
      "cautious: references base: misses u2",
      "cautious: rename field to count: says unsafe",
      "cautious: rename base to length: says unsafe",
    ],
  },
  "cpp/parameter-names": {
    frequency: "usual",
    reason: "`struct options o` is taken for a new declaration, and aggregate member names are not found.",
    failures: [
      "cautious: definition u1: not found",
      "wrong: definition t2: opens t2",
      "cautious: definition k: not found",
      "cautious: references type: misses t2",
      "cautious: references field: misses u1, k",
      "cautious: rename field to loud: says unsafe",
      "cautious: rename type to settings: says unsafe",
    ],
  },
  "cpp/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to root: says unsafe"],
  },
  "cpp/re-export": {
    frequency: "usual",
    reason: "`detail::helper()` opens the file's own `helper`, and renaming that one rewrites the qualified call.",
    failures: [
      "wrong: definition u4: opens own",
      "cautious: graph u4: no call edge",
      "wrong: references own: lists u4",
      "wrong: references hidden: misses u4, says complete",
      "cautious: rename load to fetch: says unsafe",
      "wrong: rename own to assist: says safe but edits [own, u3, u4]",
    ],
  },
  "cpp/nesting": {
    frequency: "usual",
    reason: "A namespace function called from a member of a class in that namespace is not found.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references top: misses u2",
      "cautious: references inner: says partial",
      "cautious: rename top to assist: says unsafe",
    ],
  },
  "cpp/two-meanings": {
    frequency: "usual",
    reason: "A structured binding cannot be renamed.",
    failures: ["cautious: rename a to head: refused"],
  },
  "cpp/unread-text": {
    frequency: "everyday",
    reason: "A call in a macro body is not read, yet the list is called complete and the rename safe.",
    failures: ["wrong: references fn: says complete", "wrong: rename fn to fetch: says safe"],
  },
  "cpp/static-and-mixin": {
    frequency: "usual",
    reason: "A static member called through an object is missed, yet the list is called complete and the rename safe.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: definition u4: not found",
      "cautious: graph u4: no call edge",
      "cautious: references mix: says partial",
      "wrong: references st: misses u2, says complete",
      "cautious: rename mix to write: says unsafe",
      "wrong: rename st to name: says safe but edits [st, u3]",
    ],
  },
  "cpp/gained-member": {
    frequency: "rare",
    reason:
      "The new name of a member is not compared with what a class that derives from its type gets from another base.",
    failures: ["wrong: rename fn to amount: says safe", "wrong: rename other to price: says safe"],
  },
  "cpp/split-body": {
    frequency: "usual",
    reason: "A bare name in one block of a namespace does not find what another file declares in it.",
    failures: [
      "cautious: definition u: not found",
      "cautious: graph u: no call edge",
      "cautious: references fn: misses u",
      "cautious: references decoy: says partial",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "csharp/type-and-value": {
    frequency: "everyday",
    reason:
      "In the `Color Color` form, `Color.Red` opens the property: renaming the type or the property rewrites the wrong one.",
    failures: [
      "wrong: definition u2: opens prop",
      "wrong: references type: misses u2, says complete",
      "wrong: references prop: lists u2",
      "wrong: rename type to Hue: says safe but edits [t1, t2, type]",
      "wrong: rename prop to Tint: says safe but edits [k, prop, u1, u2, u3]",
    ],
  },
  "csharp/override-rename": {
    frequency: "everyday",
    reason: "Renaming a method with implementations in the project is refused instead of renaming the family.",
    failures: ["cautious: rename impl to Size: says unsafe"],
  },
  "csharp/redeclared-member": {
    frequency: "rare",
    reason: "Members hidden with `new` are not found.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references prop: misses u1",
      "cautious: references base: misses u2",
      "cautious: rename prop to Title: says unsafe",
      "cautious: rename base to Label: says unsafe",
    ],
  },
  "csharp/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to Join: says unsafe"],
  },
  "csharp/nesting": {
    frequency: "usual",
    reason: "A static call of the outer class from a nested class is not found.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: references nested: says partial",
      "cautious: rename base to Root: says unsafe",
      "cautious: rename nested to Node: says unsafe",
    ],
  },
  "csharp/two-meanings": {
    frequency: "usual",
    reason: "Renaming a local also renames the member of an anonymous object, and calls it safe.",
    failures: [
      "cautious: definition k: not found",
      "cautious: definition u2: not found",
      "cautious: references comp: misses k",
      "cautious: rename comp to Title: says unsafe",
      "wrong: rename var to who: says safe but edits [short, v, var]",
    ],
  },
  "csharp/two-spellings": {
    frequency: "rare",
    reason: "The `@name` spelling is not found.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references fn: misses u2",
      "cautious: rename fn to read: says unsafe",
    ],
  },
  "csharp/rename-target": {
    frequency: "usual",
    reason: "A call of an outer static method from a nested class is not found, so renaming it is refused.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: rename fn to LoadAll: says unsafe",
    ],
  },
  "kotlin/override-rename": {
    frequency: "everyday",
    reason:
      "Renaming a method with implementations in the project is refused instead of renaming the family. Renaming an `operator` function is called safe although `a + b` calls it by its name.",
    failures: ["cautious: rename impl to size: says unsafe", "wrong: rename op to join: says safe"],
  },
  "kotlin/redeclared-member": {
    frequency: "rare",
    reason: "A property and a function with one name are both unresolved through the object.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references prop: misses u1",
      "cautious: references fn: misses u2",
      "cautious: rename prop to total: says unsafe",
      "cautious: rename fn to count: says unsafe",
    ],
  },
  "kotlin/parameter-names": {
    frequency: "everyday",
    reason: "Renaming a constructor property is refused.",
    failures: ["cautious: references prop: says partial", "cautious: rename prop to label: says unsafe"],
  },
  "kotlin/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to smallest: says unsafe"],
  },
  "kotlin/re-export": {
    frequency: "usual",
    reason: "Renaming a star-imported function is refused.",
    failures: ["cautious: rename load to read: says unsafe"],
  },
  "kotlin/nesting": {
    frequency: "usual",
    reason: "Renaming a base or nested class is refused.",
    failures: [
      "cautious: references nested: says partial",
      "cautious: rename base to Root: says unsafe",
      "cautious: rename nested to Node: says unsafe",
    ],
  },
  "kotlin/build-variants": {
    frequency: "usual",
    reason: "An `expect` function is not found from common code, and renaming the family is refused.",
    failures: [
      "cautious: definition u: not found",
      "cautious: graph u: no call edge",
      "cautious: rename exp to osName: says unsafe",
      "cautious: rename jvm to osName: says unsafe",
    ],
  },
  "kotlin/two-meanings": {
    frequency: "everyday",
    reason: "`copy(name = ...)` is not a use of the property.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: references prop: misses u2",
      "cautious: references var: says partial",
      "cautious: rename prop to title: says unsafe",
      "cautious: rename var to who: says unsafe",
    ],
  },
  "kotlin/two-spellings": {
    frequency: "rare",
    reason: "A backquoted spelling makes the rename refused.",
    failures: ["cautious: rename fn to read: says unsafe"],
  },
  "kotlin/unread-text": {
    frequency: "everyday",
    reason: "A word in a comment inside a function opens that function.",
    failures: ["wrong: definition c: opens fn"],
  },
  "ruby/header-bindings": {
    frequency: "everyday",
    reason: "A block parameter cannot be renamed.",
    failures: ["cautious: rename a to first: refused"],
  },
  "ruby/reassignment": {
    frequency: "everyday",
    reason: "A second assignment is taken for a new variable.",
    failures: ["wrong: definition r2: opens w2", "cautious: references other: misses r2, r3"],
  },
  "ruby/type-and-value": {
    frequency: "rare",
    reason: "A method named like a class (`Money()`) is merged with it: renaming either rewrites both.",
    failures: [
      "wrong: definition u1: opens cls",
      "wrong: references cls: lists fn",
      "wrong: references cls: lists u1",
      "wrong: references fn: are those of cls",
      "wrong: rename cls to Cash: says safe but edits [c, cls, fn, u1, u2]",
      "wrong: rename fn to to_money: renames cls instead",
    ],
  },
  "ruby/override-rename": {
    frequency: "everyday",
    reason: "Renaming `each` in a class that includes `Enumerable` is called safe.",
    failures: ["wrong: rename ext to walk: says safe"],
  },
  "ruby/parameter-names": {
    frequency: "everyday",
    reason: "A keyword argument label is missed by the parameter's references, so the list is partial.",
    failures: [
      "cautious: definition k: not found",
      "cautious: definition u1: not found",
      "cautious: references p2: misses k",
      "cautious: references var: says partial",
      "cautious: references attr: misses u1",
      "cautious: rename p2 to heading: refused",
      "cautious: rename var to subject: says unsafe",
    ],
  },
  "ruby/neighbour-import": {
    frequency: "rare",
    reason: '`Set` after `require "set"` opens a class in a file that nothing loads, and its rename is called safe.',
    failures: [
      "wrong: definition t: opens local",
      "wrong: references local: lists t",
      "wrong: rename local to Bag: says safe but edits [local, t]",
      "cautious: rename file to breadth: says unsafe",
    ],
  },
  "ruby/re-export": {
    frequency: "usual",
    reason: "Methods brought in by `include` are not found.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: definition u2: not found",
      "cautious: definition u4: not found",
      "cautious: references load: misses u1",
      "cautious: references hidden: misses u4",
      "cautious: rename load to read: says unsafe",
      "cautious: rename hidden to assist: says unsafe",
    ],
  },
  "ruby/nesting": {
    frequency: "usual",
    reason: "Inherited methods of lexically resolved base classes are not found.",
    failures: ["cautious: definition u3: not found", "cautious: definition u4: not found"],
  },
  "ruby/build-variants": {
    frequency: "usual",
    reason: "A call with two conditional definitions opens one of them, and renaming it is called safe.",
    failures: [
      "wrong: definition u: opens posix",
      "wrong: graph u: edge to posix",
      "wrong: references win: says complete",
      "wrong: rename posix to browse: says safe",
    ],
  },
  "ruby/two-meanings": {
    frequency: "usual",
    reason: "The shorthand `{ name: }` is not a use of the local.",
    failures: [
      "cautious: definition short: not found",
      "cautious: references var: misses short",
      "cautious: rename var to who: says unsafe",
    ],
  },
  "ruby/unread-text": {
    frequency: "usual",
    reason: "A symbol that names the method (`send(:save)`) makes its list partial.",
    failures: ["cautious: references fn: says partial"],
  },
  "ruby/static-and-mixin": {
    frequency: "usual",
    reason: "A class method through `self.class` is not found.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: references st: misses u2",
      "cautious: rename st to name_of_table: says unsafe",
    ],
  },
  "ruby/split-body": {
    frequency: "usual",
    reason: "A bare call in a class that another file opened before does not find the method there.",
    failures: [
      "cautious: definition u: not found",
      "cautious: references fn: misses u",
      "cautious: references decoy: says partial",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "rust/unread-text": {
    frequency: "rare",
    reason: "A macro binds its argument again, but a later call still opens the method on the old type.",
    failures: [
      "wrong: definition after: opens old",
      "wrong: graph after: edge to old",
      "wrong: references old: lists after",
      "wrong: references new: says complete",
      "wrong: rename new to label: says safe",
    ],
  },
  "rust/two-types": {
    frequency: "everyday",
    reason: "A call on a `dyn Trait` value has no target.",
    failures: ["cautious: definition u: not found", "cautious: graph u: no call edge"],
  },
  "rust/override-rename": {
    frequency: "everyday",
    reason: "Renaming a method with implementations in the project is refused instead of renaming the family.",
    failures: [
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: rename impl to size: says unsafe",
    ],
  },
  "rust/redeclared-member": {
    frequency: "rare",
    reason: "Renaming a trait default method that a field shadows is refused.",
    failures: ["cautious: rename base to name: says unsafe"],
  },
  "rust/parameter-names": {
    frequency: "rare",
    reason: "A parameter named like its type claims the type annotation, and the type's rename misses it.",
    failures: [
      "wrong: definition t1: opens param",
      "wrong: references type: misses t1, says complete",
      "wrong: references param: lists t1",
      "wrong: rename type to settings: says safe but edits [t2, type]",
    ],
  },
  "rust/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to load: says unsafe"],
  },
  "rust/re-export": {
    frequency: "everyday",
    reason: "`pub use` paths and calls through a glob import are not found.",
    failures: [
      "cautious: definition r1: not found",
      "cautious: definition r2: not found",
      "cautious: definition u1: not found",
      "cautious: graph u1: no call edge",
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references load: misses r1, r2, u1",
      "cautious: rename load to read: says unsafe",
    ],
  },
  "rust/two-meanings": {
    frequency: "everyday",
    reason: "Struct shorthand is not a use of the field.",
    failures: ["cautious: references field: misses short, pat", "cautious: rename field to title: says unsafe"],
  },
  "rust/two-spellings": {
    frequency: "rare",
    reason: "A raw identifier (`r#load`) is not the same name: it is missed and the rename called safe.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "wrong: references fn: misses u2, says complete",
      "wrong: rename fn to read: says safe but edits [fn, u1]",
    ],
  },
  "rust/static-and-mixin": {
    frequency: "usual",
    reason: "`<Repo>::table()` is not found.",
    failures: [
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: references st: misses u3",
      "cautious: rename st to name: says unsafe",
    ],
  },
  "swift/type-and-value": {
    frequency: "rare",
    reason: "An enum case named like a struct is merged with it: renaming the struct renames the case.",
    failures: ["wrong: references cls: lists u1", "wrong: rename cls to Branch: says safe but edits [cls, t1, u1, u2]"],
  },
  "swift/override-rename": {
    frequency: "everyday",
    reason: "Renaming a method with implementations in the project is refused instead of renaming the family.",
    failures: ["cautious: rename impl to size: says unsafe"],
  },
  "swift/redeclared-member": {
    frequency: "rare",
    reason: "A property and a method with one base name are partly unresolved.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references prop: says partial",
      "cautious: references meth: misses u2",
      "cautious: rename prop to title: says unsafe",
      "cautious: rename meth to caption: says unsafe",
    ],
  },
  "swift/parameter-names": {
    frequency: "everyday",
    reason: "An argument label is missed by the parameter's references, so the list is partial.",
    failures: [
      "cautious: definition k: not found",
      "cautious: definition k3: not found",
      "cautious: references p: misses k3",
      "cautious: references prop: misses k",
      "cautious: rename prop to label: says unsafe",
    ],
  },
  "swift/neighbour-import": {
    frequency: "rare",
    reason: "A top-level construction has no call edge, and the hidden type's list is partial.",
    failures: ["cautious: graph t: no call edge", "cautious: references hidden: says partial"],
  },
  "swift/re-export": {
    frequency: "usual",
    reason: "A top-level call has no edge.",
    failures: ["cautious: graph u3: no call edge"],
  },
  "swift/nesting": {
    frequency: "usual",
    reason: "Calls on a nested type from inside its outer type have no edge.",
    failures: [
      "cautious: graph u2: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
    ],
  },
  "swift/two-meanings": {
    frequency: "everyday",
    reason: "The shorthand `if let name` is not split into its two meanings.",
    failures: [
      "cautious: references var: misses short",
      "cautious: references short: says partial",
      "cautious: rename var to title: says unsafe",
      "cautious: rename short to value: says unsafe",
    ],
  },
  "swift/two-spellings": {
    frequency: "rare",
    reason: "A backquoted spelling makes the rename refused.",
    failures: ["cautious: graph u2: no call edge", "cautious: rename fn to read: says unsafe"],
  },
  "swift/static-and-mixin": {
    frequency: "everyday",
    reason: "Extension and protocol extension methods, and `type(of:)` calls, are not found.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: definition u4: not found",
      "cautious: graph u4: no call edge",
      "cautious: references ext: says partial",
      "cautious: references st: misses u2",
      "cautious: references mix: misses u3",
      "cautious: rename ext to write: says unsafe",
      "cautious: rename st to name: says unsafe",
    ],
  },
  "swift/gained-member": {
    frequency: "usual",
    reason:
      "A method that an extension gives to the second protocol of a type is not found, and the rename of such a method is refused.",
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "cautious: references other: misses u2",
      "cautious: rename fn to cost: says unsafe",
    ],
  },
  "zig/header-bindings": {
    frequency: "everyday",
    reason: "Payload captures (`|item|`) are not declarations.",
    failures: [
      "cautious: definition ua: not found",
      "cautious: definition ub: not found",
      "cautious: definition uc: not found",
      "cautious: references a: not found",
      "cautious: references b: not found",
      "cautious: references c: not found",
      "cautious: rename a to first: no symbol at the declaration",
    ],
  },
  "zig/reassignment": {
    frequency: "everyday",
    reason: "Each assignment is taken for a new variable: the global's list misses uses and is called complete.",
    failures: [
      "wrong: definition w1: opens w1",
      "wrong: definition r1: opens w1",
      "wrong: definition w2: opens w2",
      "wrong: definition r2: opens w2",
      "wrong: definition r3: opens w2",
      "wrong: references glob: misses w1, r1, says complete",
      "wrong: references local: misses w2, r2, r3, says complete",
      "wrong: rename glob to sum: says safe but edits [glob, r4]",
    ],
  },
  "zig/parameter-names": {
    frequency: "everyday",
    reason: "Fields in struct literals and `self.field` are not found.",
    failures: [
      "cautious: definition k: not found",
      "cautious: definition u: not found",
      "cautious: references field: not found",
      "cautious: rename field to addr: no symbol at the declaration",
    ],
  },
  "zig/neighbour-import": {
    frequency: "usual",
    reason:
      "A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.",
    failures: ["cautious: references local: says partial", "cautious: rename local to bytes: says unsafe"],
  },
  "zig/nesting": {
    frequency: "usual",
    reason: "A nested struct's function called from outside is not found.",
    failures: [
      "cautious: graph u2: no call edge",
      "cautious: definition u3: not found",
      "cautious: graph u3: no call edge",
      "cautious: references inner: misses u3",
      "cautious: rename inner to check: says unsafe",
    ],
  },
  "zig/two-spellings": {
    frequency: "rare",
    reason: 'A quoted `@"name"` spelling is not the same name: it is missed and the rename called safe.',
    failures: [
      "cautious: definition u2: not found",
      "cautious: graph u2: no call edge",
      "wrong: references fn: misses u2, says complete",
      "wrong: rename fn to read: says safe but edits [fn, u1]",
    ],
  },
  "zig/rename-target": {
    frequency: "usual",
    reason: "A new name that a function inside a nested struct declares is accepted.",
    failures: ["wrong: rename fn to peek: says safe"],
  },
};
