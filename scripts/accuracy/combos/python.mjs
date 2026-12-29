// The ways in which Python code gets a member from a class, a name from a module and an argument by its label. A program is
// one choice of each. `fee` is worth 7 and its rival `rate` 20, so code that finds the wrong one prints something else.

import { libraryPrograms } from "./python-library.mjs";
import { writtenPrograms } from "./python-written.mjs";

const indent = (lines) => lines.map((line) => `    ${line}`);
const define = (head, body) => [`${head}:`, ...indent(body.length ? body : ["pass"])];
const NAMES = ["price", "rate", "len", "fee"];
const ENTRY = "main.py";

/** What stands in the body of a class that has `name`, and how code reads it. */
const MEMBER = {
  method: { body: (name, worth) => define(`def ${name}(self)`, [`return ${worth}`]), call: "()" },
  "static method": {
    body: (name, worth) => ["@staticmethod", ...define(`def ${name}()`, [`return ${worth}`])],
    call: "()",
  },
  "class method": {
    body: (name, worth) => ["@classmethod", ...define(`def ${name}(cls)`, [`return ${worth}`])],
    call: "()",
  },
  property: { body: (name, worth) => ["@property", ...define(`def ${name}(self)`, [`return ${worth}`])] },
  "class variable": { body: (name, worth) => [`${name} = ${worth}`] },
  "attribute in __init__": {
    isGiven: true,
    body: (name, worth) => define("def __init__(self)", [`self.${name} = ${worth}`]),
  },
  "attribute with a type": {
    isGiven: true,
    body: (name, worth) => [`${name}: int`, ...define("def __init__(self)", [`self.${name} = ${worth}`])],
  },
  "attribute in a slot": {
    isGiven: true,
    body: (name, worth) => [`__slots__ = ("${name}",)`, ...define("def __init__(self)", [`self.${name} = ${worth}`])],
  },
  "dataclass field": { isData: true, body: (name, worth) => [`${name}: int = ${worth}`] },
};

/** Where `Owner` stands, what `Item` extends, and what stands before `Item`. */
const GOTTEN = {
  "same file": { base: "Owner" },
  "two levels": { before: define("class Middle(Owner)", []), base: "Middle" },
  "other name": { before: ["Other = Owner"], base: "Other" },
  "import module": { from: ["import kit"], base: "kit.Owner" },
  "import module as": { from: ["import kit as tools"], base: "tools.Owner" },
  "from module": { from: ["from kit import Owner"], base: "Owner" },
  "from module as": { from: ["from kit import Owner as Other"], base: "Other" },
  "from module star": { from: ["from kit import *"], base: "Owner" },
  "from package": { from: ["from pkg import Owner"], pkg: ["from kit import Owner"], base: "Owner" },
  "from package star": { from: ["from pkg import *"], pkg: ["from kit import *"], base: "Owner" },
  "one of two modules": {
    from: ["try:", "    from fast import Owner", "except ImportError:", "    from kit import Owner"],
    base: "Owner",
  },
  "second base": { before: define("class Empty", []), base: "Empty, Owner" },
  "behind an outside base": { base: "dict, Owner" },
  "before an outside base": { base: "Owner, dict" },
  "made base": { before: define("def make()", ["return Owner"]), base: "make()" },
  "chosen base": { before: ["Other = Owner if len([1]) else dict"], base: "Other" },
  "nested class": { isNested: true, base: "Shop.Owner" },
  "class in a third file": { isApart: true, from: ["from kit import Owner"], base: "Owner" },
  held: { isHeld: true, base: "", body: define("def __init__(self)", ["self.owner = Owner()"]) },
  "held with a type": { isHeld: true, base: "", body: define("def __init__(self)", ["self.owner: Owner = Owner()"]) },
};

/** Where another member stands. It can have the new name, or take the place of the old one. */
const RIVAL = {
  none: {},
  "rate in the class": { body: ["rate = 20"], reads: "item.rate" },
  "rate as a method": { body: define("def rate(self)", ["return 20"]), reads: "item.rate()" },
  "rate given": { body: define("def give(self)", ["self.rate = 20", "return self.rate"]), reads: "item.give()" },
  "rate beside": { before: define("class Rival", ["rate = 20"]), base: "Rival", reads: "item.rate" },
  "rate in a subclass": { after: define("class Special(Item)", ["rate = 20"]), reads: "Special().rate" },
  "fee in a subclass": { after: define("class Special(Item)", ["fee = 20"]), reads: "Special().fee" },
  // What a class finds in one base, the code of the other one runs.
  "fee in a base before": { mix: (body) => define("class Mix", body), first: "Mix", isTwo: true },
  "fee in a base behind": { mix: (body) => define("class Mix", body), base: "Mix", isTwo: true },
  "fee above a base before": {
    mix: (body) => [...define("class Top", body), ...define("class Mix(Top)", [])],
    first: "Mix",
    isTwo: true,
  },
  "fee in two bases below": {
    mix: (body) => define("class Mix", body),
    after: define("class Special(Mix, Item)", []),
    use: "Special",
    isTwo: true,
  },
  "rate in a base before": { before: define("class Rival", ["rate = 20"]), first: "Rival", reads: "item.rate" },
  "fee elsewhere": { before: define("class Rival", ["fee = 20"]), reads: "Rival().fee" },
};

/** A variable of types that stands for the class of `self`. */
const VARIABLE = ["from typing import Self, TypeVar", 'T = TypeVar("T", bound="Item")'];
const EXIT = define("def __exit__(self, *rest)", ["return None"]);
const OPENED = { lines: ["with item as opened:", "    last = opened"], value: (read) => read("last") };

/** How code reads `fee` of an item. */
const USED = {
  plain: { value: (read) => read("item") },
  "through self": {
    body: (read) => define("def total(self)", [`return ${read("self")}`]),
    value: () => "item.total()",
  },
  "by its owner": {
    owner: (own) => define("def total(self)", [`return self.fee${own.call ?? ""}`]),
    value: (_, way) => `item${way.isHeld ? ".owner" : ""}.total()`,
  },
  "by its owner through cls": {
    isShared: true,
    owner: (own) => ["@classmethod", ...define("def total(cls)", [`return cls.fee${own.call ?? ""}`])],
    value: (_, way) => `item${way.isHeld ? ".owner" : ""}.total()`,
  },
  "through super": {
    isMember: true,
    body: (read) => define("def total(self)", [`return ${read("super()")}`]),
    value: () => "item.total()",
  },
  "in place of it": {
    isMember: true,
    isMethod: true,
    body: () => define("def fee(self)", ["return super().fee() + 1"]),
    value: () => "item.fee()",
  },
  "bound method": { isMethod: true, lines: ["got = item.fee"], value: () => "got()" },
  "through the class": { isMember: true, isMethod: true, value: () => "Item.fee(item)" },
  "by its text": { value: (read) => read("item").replace("item.fee", 'getattr(item, "fee")') },
  "as a field of a text": { isValue: true, value: (read) => `"{0.fee}".format(${read("item").replace(/\.fee$/, "")})` },
  "as a field with a format": {
    isValue: true,
    value: (read) => `"{p[0].fee!r:>{wide}}".format(p=[${read("item").replace(/\.fee$/, "")}], wide=9)`,
  },
  "as a field of its variables": {
    isGiven: true,
    value: (read) => `"{fee}".format_map(vars(${read("item").replace(/\.fee$/, "")}))`,
  },
  "as a key of its variables": {
    isGiven: true,
    value: (read) => `"%(fee)s" % vars(${read("item").replace(/\.fee$/, "")})`,
  },
  "in a list": { lines: ["items = [item]"], value: (read) => `[${read("each")} for each in items][0]` },
  "in a loop": { lines: ["for each in [Item(), Item()]:", "    last = each"], value: (read) => read("last") },
  "in a pair": { lines: ["first, second = item, 1"], value: (read) => read("first") },
  "in a map": {
    lines: ['items = {"one": item}', "for key, each in items.items():", "    last = each"],
    value: (read) => read("last"),
  },
  "parameter with a type": {
    top: (read) => define("def use(of: Item)", [`return ${read("of")}`]),
    value: () => "use(item)",
  },
  "parameter with a type in quotes": {
    top: (read) => define('def use(of: "Item | None" = None)', [`return ${read("of")}`]),
    value: () => "use(item)",
  },
  "parameter without a type": {
    top: (read) => define("def use(of)", [`return ${read("of")}`]),
    value: () => "use(item)",
  },
  "written result": {
    top: () => define("def make_item() -> Item", ["return Item()"]),
    value: (read) => read("make_item()"),
  },
  protocol: {
    isMember: true,
    isMethod: true,
    top: () => [
      ...define("class Getter(Protocol)", ["def fee(self) -> int: ..."]),
      ...define("def use(of: Getter)", ["return of.fee()"]),
    ],
    value: () => "use(item)",
  },
  "protocol of a value": {
    isMember: true,
    isValue: true,
    top: () => [...define("class Getter(Protocol)", ["fee: int"]), ...define("def use(of: Getter)", ["return of.fee"])],
    value: () => "use(item)",
  },
  "copied with another value": {
    isData: true,
    isMember: true,
    lines: ["from dataclasses import replace"],
    value: () => "replace(item, fee=9).fee",
  },
  "copied by another name": {
    isData: true,
    isMember: true,
    lines: ["import dataclasses as tools"],
    value: () => "tools.replace(item, fee=9).fee",
  },
  "copied by an unknown function": {
    isData: true,
    isMember: true,
    lines: ["import dataclasses", 'copied = getattr(dataclasses, "replace")(item, fee=9)'],
    value: () => "copied.fee",
  },
  written: { isGiven: true, lines: ["item.fee = 9"], value: (read) => read("item") },
  "class pattern": {
    isValue: true,
    isMember: true,
    lines: ["match item:", "    case Item(fee=got):", "        pass"],
    value: () => "got",
  },
  "after isinstance": { lines: ["if isinstance(item, Item):", "    got = item"], value: (read) => read("got") },
  "given back": {
    isMember: true,
    head: VARIABLE,
    body: () => define("def again(self: T) -> T", ["return self"]),
    value: (read) => read("item.again()"),
  },
  "given back as Self": {
    isMember: true,
    head: VARIABLE,
    body: () => define("def again(self) -> Self", ["return self"]),
    value: (read) => read("item.again()"),
  },
  "given back in quotes": {
    isMember: true,
    head: VARIABLE,
    body: () => define('def again(self: "T") -> "T | None"', ["return self"]),
    value: (read) => read("item.again()"),
  },
  "given back with a variable of its own": {
    isMember: true,
    body: () => define("def again[S](self: S) -> S", ["return self"]),
    value: (read) => read("item.again()"),
  },
  "given back to a class below": {
    isMember: true,
    head: VARIABLE,
    body: () => define("def again(self: T) -> T", ["return self"]),
    top: (_, own) => define("class Under(Item)", own.isData ? ["fee = 11"] : own.body("fee", 11)),
    value: (read) => read("Under().again()"),
  },
  "made by the class": {
    isMember: true,
    head: VARIABLE,
    body: () => ["@classmethod", ...define("def made(cls: type[T]) -> T", ["return cls()"])],
    value: (read) => read("Item.made()"),
  },
  "opened by with": {
    ...OPENED,
    isMember: true,
    head: VARIABLE,
    body: () => [...define("def __enter__(self: T) -> T", ["return self"]), ...EXIT],
  },
  "opened as another one": {
    ...OPENED,
    isMember: true,
    head: (own) => define("class Inner", own.isData ? ["fee = 13"] : own.body("fee", 13)),
    body: () => [...define("def __enter__(self) -> Inner", ["return Inner()"]), ...EXIT],
  },
  "opened by async with": {
    isMember: true,
    head: VARIABLE,
    body: () => [
      // Only the second one counts here.
      ...define("def __enter__(self) -> int", ["return 1"]),
      ...EXIT,
      ...define("async def __aenter__(self: T) -> T", ["return self"]),
      ...define("async def __aexit__(self, *rest)", ["return None"]),
    ],
    top: (read) => [
      "import asyncio",
      ...define("async def use(of: Item)", ["async with of as opened:", `    return ${read("opened")}`]),
    ],
    value: () => "asyncio.run(use(item))",
  },
  "opened by a function": {
    top: () => [
      "from contextlib import contextmanager",
      "from typing import Iterator",
      "@contextmanager",
      ...define("def opening() -> Iterator[Item]", ["yield Item()"]),
    ],
    lines: ["with opening() as opened:", "    last = opened"],
    value: (read) => read("last"),
  },
  "argument with a bound": {
    top: (read) => [...VARIABLE, ...define("def use(of: T) -> T", [`print(${read("of")})`, "return of"])],
    value: () => "len([use(item)])",
  },
  "argument given back": {
    top: () => [...VARIABLE, ...define("def use(of: T) -> T", ["return of"])],
    value: (read) => read("use(item)"),
  },
};

function member([owned, own], [gotten, way], [rival, other], [used, use]) {
  const isMethod = own.call !== undefined;
  const isFit =
    (!use.isMethod || isMethod) &&
    (!use.isValue || !isMethod) &&
    (!use.isData || own.isData) &&
    (!use.isMember || !way.isHeld) &&
    (!use.isGiven || own.isGiven || own.isData || owned === "class variable") &&
    (!use.isShared || ["class variable", "class method", "static method"].includes(owned)) &&
    (!other.isTwo || (!way.isHeld && !use.isMember));
  if (!isFit) return undefined;
  const read = (of) => `${of}${way.isHeld ? ".owner" : ""}.fee${own.call ?? ""}`;
  const isData = own.isData ? ["from dataclasses import dataclass"] : [];
  const whole = [
    ...(own.isData ? ["@dataclass"] : []),
    ...define("class Owner", [...own.body("fee", 7), ...(use.owner?.(own) ?? [])]),
  ];
  const owner = [...isData, ...(way.isNested ? define("class Shop", whole) : whole)];
  const bases = [other.first, way.base, other.base].filter(Boolean).join(", ");
  const body = [...(way.body ?? []), ...(other.body ?? []), ...(use.body?.(read) ?? [])];
  const reads = [use.value(read, way), other.reads, "len([1])"].filter(Boolean).join(", ");
  const item = [
    ...((typeof use.head === "function" ? use.head(own) : use.head) ?? []),
    ...(way.from ?? owner),
    ...(way.before ?? []),
    ...(other.before ?? []),
    // The other base has a member of the same kind.
    ...(other.mix?.(own.isData ? ["fee = 9"] : own.body("fee", 9)) ?? []),
    ...define(`class Item${bases ? `(${bases})` : ""}`, body),
    ...(other.after ?? []),
  ];
  const main = [
    "from typing import Protocol",
    ...(way.isApart ? ["from items import *"] : item),
    ...(use.top?.(read, own) ?? []),
    `item = ${other.use ?? "Item"}()`,
    ...(use.lines ?? []),
    `print(${reads})`,
  ];
  return program([owned, gotten, rival, used], {
    main,
    items: way.isApart && item,
    kit: way.from && owner,
    pkg: way.pkg,
  });
}

const DECLARED = {
  function: { lines: define("def fee()", ["return 7"]), read: "()" },
  class: { lines: define("class fee", ["worth = 7"]), read: "().worth" },
  constant: { lines: ["fee = 7"], read: "" },
  "one of two": { lines: ["if len([1]):", "    fee = 7", "else:", "    fee = 8"], read: "" },
  "again in a function": {
    lines: ["fee = 1", ...define("def change()", ["global fee", "fee = 7"]), "change()"],
    read: "",
  },
  imported: { lines: ["from deep import fee"], deep: ["fee = 7"], read: "" },
};
const LISTED = {
  "no list": [],
  "in a list": ['__all__ = ["fee"]'],
  "added to a list": ["__all__ = []", '__all__ += ["fee"]'],
};
const PASSED = {
  direct: { from: "kit" },
  package: { from: "pkg", pkg: ["from kit import fee"] },
  "package star": { from: "pkg", pkg: ["from kit import *"] },
  "package as itself": { from: "pkg", pkg: ["from kit import fee as fee"] },
  "package with a rival": { from: "pkg", pkg: ["from kit import fee", "rate = 20"] },
};
const TAKEN = {
  "from import": (from) => ({ top: [`from ${from} import fee`], name: "fee" }),
  "from import as": (from) => ({ top: [`from ${from} import fee as own`], name: "own" }),
  import: (from) => ({ top: [`import ${from}`], name: `${from}.fee` }),
  "import as": (from) => ({ top: [`import ${from} as tools`], name: "tools.fee" }),
  star: (from) => ({ top: [`from ${from} import *`], name: "fee" }),
  "in a function": (from) => ({ lines: [`from ${from} import fee`], name: "fee" }),
  "for types too": (from) => ({
    top: ["try:", `    from ${from} import fee`, "except ImportError:", "    fee = None"],
    name: "fee",
  }),
  "by its text": (from) => ({ top: [`import ${from}`], name: `getattr(${from}, "fee")` }),
  "loaded by the name of the module": (from) => ({
    top: ["import importlib"],
    name: `importlib.import_module("${from}").fee`,
  }),
  "beside texts of the name": (from) => ({
    top: [
      `from ${from} import fee`,
      "from typing import Annotated, Literal, get_args",
      'print(get_args(Literal["fee"]), get_args(Annotated[int, "fee"]))',
    ],
    name: "fee",
  }),
  "found by its path": (from) => ({ top: ["import pkgutil"], name: `pkgutil.resolve_name("${from}.fee")` }),
  "loaded and by its text": (from) => ({
    top: [`loaded = __import__("${from}", fromlist=["_"])`],
    name: 'getattr(loaded, "fee")',
  }),
};
/** The code around the use, in which the new name can mean something already. */
const AROUND = {
  plain: (use) => define("def run()", [`return ${use}`]),
  parameter: (use) => define("def run(rate=20)", [`return ${use}, rate`]),
  variable: (use) => define("def run()", ["rate = 20", `return ${use}, rate`]),
  "outer variable": (use) => [
    ...define("def run()", ["rate = 20", ...define("def inner()", [`return ${use}, rate`]), "return inner()"]),
  ],
  comprehension: (use) => define("def run()", [`return [(${use}, rate) for rate in [20]]`]),
  "class body": (use) => [
    ...define("class Own", ["rate = 20", `both = ${use}, rate`]),
    ...define("def run()", ["return Own.both"]),
  ],
  "own name of the file": (use) => ["rate = 20", ...define("def run()", [`return ${use}, rate`])],
  "same name inside": (use) => [
    ...define("def other(fee)", ["return fee"]),
    ...define("def run()", [`return ${use}, other(3), other(fee=4)`]),
  ],
};

function name([declared, own], [listed, list], [passed, way], [taken, take], [around, place]) {
  const { top = [], lines = [], name: found } = take(way.from);
  const run = place(`${found}${own.read}`);
  // A clause in a function stands in front of everything else there.
  const at = run.indexOf("def run():") < 0 ? run.indexOf("def run(rate=20):") : run.indexOf("def run():");
  if (lines.length && around === "class body") return undefined;
  run.splice(at + 1, 0, ...indent(lines));
  const main = [...top, ...run, "print(run(), len([1]))"];
  const kit = [...own.lines, ...list];
  return program([declared, listed, passed, taken, around], { main, kit, pkg: way.pkg, deep: own.deep });
}

const BODY = "return fee * 10 + tip";
const CALLED = {
  function: { lines: define("def pay(fee, tip=1)", [BODY]), callee: "pay" },
  "only by its name": { lines: define("def pay(*, fee, tip=1)", [BODY]), callee: "pay" },
  "shown by a field": {
    lines: define("def pay(fee, tip=1)", ["own = fee", 'return "{own}{tip}".format(**locals())']),
    callee: "pay",
  },
  "shown by a key": {
    lines: define("def pay(fee, tip=1)", ["own = fee", 'return "%(own)s%(tip)s" % vars()']),
    callee: "pay",
  },
  "shown by its text": {
    lines: define("def pay(fee, tip=1)", ["own = fee", 'return locals()["own"] * 10 + tip']),
    callee: "pay",
  },
  "shown by a label": {
    lines: define("def pay(fee, tip=1)", ["own = fee", 'return "{own:>3}{tip}".format(own=own, tip=tip)']),
    callee: "pay",
  },
  method: {
    lines: [...define("class Till", define("def pay(self, fee, tip=1)", [BODY])), "till = Till()"],
    callee: "till.pay",
  },
  "class method": {
    lines: define("class Till", ["@classmethod", ...define("def pay(cls, fee, tip=1)", [BODY])]),
    callee: "Till.pay",
  },
  "static method": {
    lines: define("class Till", ["@staticmethod", ...define("def pay(fee, tip=1)", [BODY])]),
    callee: "Till.pay",
  },
  "inherited method": {
    lines: [
      ...define("class Till", define("def pay(self, fee, tip=1)", [BODY])),
      ...define("class Own(Till)", []),
      "till = Own()",
    ],
    callee: "till.pay",
  },
  "method in place of another": {
    lines: [
      ...define("class Till", define("def pay(self, fee, tip=1)", ["return 0"])),
      ...define("class Own(Till)", define("def pay(self, fee, tip=1)", [BODY])),
      ...define("def use(of: Till, **given)", ["return of.pay(**given)"]),
      ...define("def own(of: Till)", ["return of.pay(fee=2)"]),
      "till = Own()",
    ],
    callee: "till.pay",
    more: "own(till)",
  },
  constructor: {
    lines: define("class Till", [...define("def __init__(self, fee, tip=1)", ["self.sum = fee * 10 + tip"])]),
    callee: "Till",
    after: ".sum",
  },
  "inherited constructor": {
    lines: [
      ...define("class Till", define("def __init__(self, fee, tip=1)", ["self.sum = fee * 10 + tip"])),
      ...define("class Own(Till)", define("def __init__(self, fee)", ["super().__init__(fee=fee, tip=1)"])),
    ],
    callee: "Own",
    after: ".sum",
    isShort: true,
  },
  dataclass: {
    lines: ["from dataclasses import dataclass", "@dataclass", ...define("class Till", ["fee: int", "tip: int = 1"])],
    callee: "Till",
    after: ".fee",
  },
  "inherited dataclass": {
    lines: [
      "from dataclasses import dataclass",
      "@dataclass",
      ...define("class Till", ["fee: int"]),
      "@dataclass",
      ...define("class Own(Till)", ["tip: int = 1"]),
    ],
    callee: "Own",
    after: ".fee",
  },
  "named tuple": {
    lines: ["from typing import NamedTuple", ...define("class Till(NamedTuple)", ["fee: int", "tip: int = 1"])],
    callee: "Till",
    after: ".fee",
  },
  "copied tuple": {
    lines: [
      "from typing import NamedTuple",
      ...define("class Till(NamedTuple)", ["fee: int", "tip: int = 1"]),
      "till = Till(1)",
    ],
    callee: "till._replace",
    after: ".fee",
  },
  "made with __new__": {
    lines: define(
      "class Till",
      define("def __new__(cls, fee, tip=1)", [
        "self = super().__new__(cls)",
        "self.sum = fee * 10 + tip",
        "return self",
      ]),
    ),
    callee: "Till",
    after: ".sum",
  },
  lambda: { lines: ["pay = lambda fee, tip=1: fee * 10 + tip"], callee: "pay" },
  "other name": { lines: [...define("def pay(fee, tip=1)", [BODY]), "own = pay"], callee: "own" },
  wrapped: {
    lines: [
      "from functools import wraps",
      ...define("def twice(run)", [
        "@wraps(run)",
        ...define("def inner(*args, **given)", ["return run(*args, **given) * 2"]),
        "return inner",
      ]),
      "@twice",
      ...define("def pay(fee, tip=1)", [BODY]),
    ],
    callee: "pay",
  },
  "wrapped with the label": {
    lines: [
      ...define("def twice(run)", [
        ...define("def inner(fee, tip=1)", ["return run(fee=fee, tip=tip) * 2"]),
        "return inner",
      ]),
      "@twice",
      ...define("def pay(fee, tip=1)", [BODY]),
    ],
    callee: "pay",
  },
  "collected labels": { lines: define("def pay(**given)", ['return given["fee"] * 10']), callee: "pay" },
  "passed on": {
    lines: [...define("def pay(fee, tip=1)", [BODY]), ...define("def outer(**given)", ["return pay(**given)"])],
    callee: "outer",
  },
  "passed on beside others": {
    lines: [
      ...define("def pay(fee, tip=1)", [BODY]),
      ...define("def outer(fee, **given)", ["return pay(fee, **given)"]),
    ],
    callee: "outer",
  },
};
const GIVEN = {
  label: (callee) => `${callee}(fee=7)`,
  "both labels": (callee) => `${callee}(tip=2, fee=7)`,
  place: (callee) => `${callee}(7)`,
  "from a map": (callee) => `${callee}(**{"fee": 7})`,
  "from dict()": (callee) => `${callee}(**dict(fee=7))`,
  partial: (callee) => `partial(${callee}, fee=7)()`,
  "partial of others": (callee) => `partial(${callee}, tip=2)(fee=7)`,
};
const BESIDE = {
  plain: { lines: [] },
  "own rate": { lines: ["rate = 20"], more: "rate" },
  "same label elsewhere": { lines: define("def other(fee=3)", ["return fee"]), more: "other(fee=4)" },
  "own fee": { lines: ["fee = 5"], more: "fee" },
};

/** How code gets `pay` under the name `other`. `it` has it, and nothing says what `it` is where code calls it. */
const PAY = define("def pay(fee, tip=1)", [BODY]);
const TILL = define("class Till", define("def pay(self, fee, tip=1)", [BODY]));
const SUM = define("class Till", define("def __init__(self, fee, tip=1)", ["self.sum = fee * 10 + tip"]));
const IT = (other) => `SimpleNamespace(other=${other})`;
const HELD = {
  "under its own name": { lines: TILL, it: "Till()", name: "pay" },
  "and another function has the other name": {
    lines: [...PAY, ...define("class Box", define("def other(self, fee)", ["return pay(fee=fee)"]))],
    it: "Box()",
  },
  "in a variable": { lines: [...PAY, "other = pay"], it: IT("other") },
  "set on a value": { lines: [...PAY, "box = SimpleNamespace()", "box.other = pay"], it: "box" },
  "in the body of a class": { lines: [...PAY, ...define("class Box", ["other = staticmethod(pay)"])], it: "Box()" },
  "beside its own name in a class": {
    lines: [...TILL, ...define("class Own(Till)", ["other = Till.pay"])],
    it: "Own()",
  },
  "as an argument": { lines: PAY, it: IT("pay") },
  "as a method of a value": { lines: [...TILL, "till = Till()"], it: IT("till.pay") },
  "from a function": { lines: [...PAY, ...define("def made()", ["return pay"])], it: IT("made()") },
  "from the function around it": {
    lines: define("def made()", [...PAY, "return pay"]),
    it: IT("made()"),
  },
  "from a list": { lines: PAY, it: IT("[pay][0]") },
  "from a map": { lines: PAY, it: IT('{"x": pay}["x"]') },
  "from a loop": { lines: [...PAY, "for other in [pay]:", "    pass"], it: IT("other") },
  "from a choice": { lines: PAY, it: IT("(pay if len([1]) else None)") },
  "with a name inside": { lines: [...PAY, "print(len([other := pay]))"], it: IT("other") },
  "from an import": { from: ["from kit import pay as other"], kit: PAY, it: IT("other") },
  "from a module": { from: ["import kit"], kit: ["from last import pay as other"], last: PAY, it: "kit" },
  "from a star": { from: ["from kit import *"], kit: PAY, it: IT("pay") },
  "from a partial function": { lines: PAY, it: IT("partial(pay)") },
  "from a decorator": {
    lines: ["kept = []", ...define("def keep(run)", ["kept.append(run)", "return run"]), "@keep", ...PAY],
    it: IT("kept[0]"),
  },
  "by a string": { from: ["import kit"], kit: PAY, it: IT('getattr(kit, "pay")') },
  "through all labels": { lines: [...PAY, ...define("def other(**more)", ["return pay(**more)"])], it: IT("other") },
  "through a function without a name": { lines: PAY, it: IT("lambda **more: pay(**more)") },
  "as a class": { lines: SUM, it: IT("Till"), after: ".sum" },
  "as the class of a value": { lines: SUM, it: IT("type(Till(1))"), after: ".sum" },
  "as the class of itself": {
    lines: define("class Till", [
      ...define("def __init__(self, fee)", ["self.sum = fee"]),
      ...define("def more(self)", [`return ${IT("self.__class__")}`]),
    ]),
    it: "Till(1).more()",
    after: ".sum",
  },
  "as a value that code can call": {
    lines: define("class Till", define("def __call__(self, fee)", ["return fee"])),
    it: IT("Till()"),
  },
};
const CALLING = {
  "by its name": (name) => `it.${name}(fee=7)`,
  "by its name and a label more": (name) => `it.${name}(tip=2, fee=7)`,
  "as an entry": (name) => `[it.${name}][0](fee=7)`,
  "by a string": (name) => `getattr(it, "${name}")(fee=7)`,
  "from a map": (name) => `it.${name}(**{"fee": 7})`,
};
const held = ([kept, { from = [], lines = [], it, name = "other", after = "", kit, last }], [called, call]) => {
  const main = [
    "from functools import partial",
    "from types import SimpleNamespace",
    ...from,
    ...lines,
    ...define("def run(it)", [`return ${call(name)}${after}`]),
    `print(run(${it}))`,
  ];
  return program([`function kept ${kept}`, `called ${called}`], { main, kit, last });
};

function label([called, { lines, callee, after = "", more, isShort }], [given, give], [beside, other]) {
  if (isShort && given !== "label") return undefined;
  const reads = [`${give(callee)}${after}`, more, other.more, "len([1])"].filter(Boolean).join(", ");
  const main = ["from functools import partial", ...lines, ...other.lines, `print(${reads})`];
  return program([called, given, beside], { main });
}

// What a value starts as says little about what it is later. `Owner` has `fee`, worth 7, and so has `Rival`, worth 20.
const LIST = {
  "in a literal": "[Owner()]",
  "from list()": "list((Owner(),))",
  "from sorted()": "sorted([Owner()], key=id)",
  "from a comprehension": "[Owner() for _ in range(1)]",
  "in a deque": "deque([Owner()])",
  "after a choice": "[Owner()] if len([1]) else []",
  empty: "[]",
};
const LISTED_LATER = {
  "left alone": { isKept: true, lines: [] },
  appended: { lines: ["rows.append(Rival())"] },
  extended: { lines: ["rows.extend([Rival()])"] },
  "added with a sign": { lines: ["rows += [Rival()]"] },
  "item replaced": { isKept: true, lines: ["rows[-1] = Rival()"] },
  "appended by another name": { lines: ["same = rows", "same.append(Rival())"] },
  "appended by a function": { before: define("def add(some)", ["some.append(Rival())"]), lines: ["add(rows)"] },
};
const FROM_LIST = {
  "by its place": "rows[-1]",
  popped: "rows.pop()",
  "in a loop": "[row for row in rows][-1]",
  "from an iterator": "next(iter(reversed(rows)))",
  "from a copy": "list(rows)[-1]",
};
const MAP = {
  "in a literal": '{"a": Owner()}',
  "from dict()": "dict(a=Owner())",
  "from a comprehension": '{key: Owner() for key in "a"}',
  "with a default": "defaultdict(Rival, a=Owner())",
  empty: "{}",
};
const MAPPED_LATER = {
  "left alone": { isKept: true, lines: [] },
  "item set": { lines: ['pairs["a"] = Rival()'] },
  updated: { lines: ['pairs.update({"a": Rival()})'] },
  "set by another name": { lines: ["same = pairs", 'same["a"] = Rival()'] },
  "set by a function": { before: define("def put(some)", ['some["a"] = Rival()']), lines: ["put(pairs)"] },
};
const FROM_MAP = {
  "by its key": 'pairs["a"]',
  asked: 'pairs.get("a")',
  popped: 'pairs.pop("a")',
  "among the values": "list(pairs.values())[0]",
  "among the items": "[each for _, each in pairs.items()][0]",
};

const operator = (name, value) => ({ own: define(`def __${name}__(self, *_)`, ["return Rival()"]), value });
const holder = (body = []) => [
  ...define("class Holder", [
    ...define("def __init__(self)", ["self.near = Owner()"]),
    ...define("def of(self)", ["return self.near.FEE"]),
    ...body,
  ]),
];
/** Lines before the code, lines in the class `Owner`, lines of the code, and the value whose `fee` counts. */
/** A package that is there when the program runs, and that the engine cannot see. It gives back what it gets. */
const FAR = [
  ...define("class Store", [
    ...define("def put(self, near)", ["self.near = near"]),
    ...define("def get(self, make=None)", ["return make() if make else self.near"]),
    ...define("def __getitem__(self, at)", ["return self.near"]),
    ...define("def __iter__(self)", ["return iter([self.near])"]),
    ...define("def __enter__(self)", ["return self"]),
    ...define("def __exit__(self, *caught)", ["pass"]),
  ]),
  ...define("class Current", ["def __getattr__(self, name): return getattr(store.near, name)"]),
  "store, current = Store(), Current()",
  "def last(): return store.near",
  "def opened(): return contextlib.nullcontext(store.near)",
];

const far = (value, more = {}) => ({ lines: ["far.store.put(Rival())"], ...more, value, isFar: true });

const VALUE = {
  "kept by another package": far("far.store.get()"),
  "made by another package": far("far.Store().get(Rival)"),
  "an attribute of another package": far("far.store.near"),
  "given by a function of another package": far("far.last()"),
  "an item of another package": far("far.store[0]"),
  "in a loop over another package": far("[it for it in far.store][0]"),
  "what stands for ours elsewhere": far("current", {
    lines: ["from far import current", "far.store.put(Rival())"],
  }),
  "opened by another package": far("it", {
    lines: ["far.store.put(Rival())", "with far.opened() as it:", "    pass"],
  }),
  "from a store that is open": far("shelf.get()", {
    lines: ["with far.Store() as shelf:", "    shelf.put(Rival())"],
  }),
  "from a type of another package": far("pick(far.store)", {
    before: define("def pick(shelf: far.Store)", ["return shelf.get().FEE"]),
    isWhole: true,
  }),
  "cast with a text": { before: define("def pick()", ["return Rival()"]), value: 'cast("Rival", pick())' },
  "written with an alias that is a text": {
    before: ['Alias: TypeAlias = "Rival"', ...define("def pick(it: Alias)", ["return it.FEE"])],
    value: "pick(Rival())",
    isWhole: true,
  },
  "the last of several": {
    lines: ["first, *others, last = Owner(), Owner(), Owner(), Rival()"],
    value: "last",
  },
  "one of a tuple of any length": {
    before: define("def pick(all: tuple[Rival, ...])", ["first, second = all", "return second.FEE"]),
    value: "pick((Rival(), Rival()))",
    isWhole: true,
  },
  "caught as one of several": {
    before: [...define("class Low(Rival, Exception)", []), ...define("class High(Owner, Exception)", [])],
    lines: ["try:", "    raise Low()", "except (High, Low) as caught:", "    it = caught"],
    value: "it",
  },
  "set by a part that never runs": { lines: ["it = Rival()", "len([]) and (it := Owner())"], value: "it" },
  "set by the part that always runs": { lines: ["it = Owner()", "(it := Rival()) and len([])"], value: "it" },
  "set on one side": { lines: ["it = Rival()", "other = (it := Owner()) if len([]) else 1"], value: "it" },
  "a member of an enum": { before: define("class Kind(Rival, Enum)", ["ONE = 1"]), value: "Kind.ONE" },
  "a field with the name of its class": {
    before: ["@dataclass", ...define("class Box", ["Owner: Owner", "other: Owner"])],
    value: "Box(Owner(), Owner()).other",
  },
  "stored and loaded again": { value: "pickle.loads(pickle.dumps(Rival()))" },
  "worked out from a text": { value: 'eval("make()", {"make": Rival})' },
  "tuple item": { value: "(Owner(), Rival())[0]" },
  "tuple kept": { lines: ["both = Owner(), Rival()"], value: "both[1]" },
  "list on the spot": { value: "[Owner()][0]" },
  "map on the spot": { value: '{"a": Owner()}["a"]' },
  "list in a tuple": { lines: ["both = 1, [Owner()]", "both[1].append(Rival())"], value: "both[1][-1]" },
  "get without a default": { value: '{"a": Owner()}.get("a")' },
  "get with a default": { value: '{"a": Owner()}.get("b", Rival())' },
  "get with the same default": { value: '{"a": Owner()}.get("b", Owner())' },
  "pop with a default": { value: '{"a": Owner()}.pop("b", Rival())' },
  "setdefault with a default": { value: '{"a": Owner()}.setdefault("b", Rival())' },
  "get with a spread": { value: '{"a": Owner()}.get(*("b", Rival()))' },
  "next with a default": { value: "next(iter([Owner()][1:]), Rival())" },
  "getattr with a default": { value: 'getattr(Owner(), "other", Rival())' },
  "max with a default": { value: "max([Owner()][1:], default=Rival())" },
  "one or the other": { value: "(None or Rival())" },
  "a value from Any": {
    before: define("def pick(some: Any)", ["return some.FEE"]),
    value: "pick(Rival())",
    isWhole: true,
  },
  "a value from a bare list": {
    before: define("def pick(some: list)", ["return some[0].FEE"]),
    value: "pick([Rival()])",
    isWhole: true,
  },
  "a value from a queue": { lines: ["line = Queue()", "line.put(Rival())"], value: "line.get()" },
  "a value from a namespace": { lines: ["space = SimpleNamespace()", "space.it = Rival()"], value: "space.it" },
  "a value from a callable": {
    before: define("def pick(make: Callable)", ["return make().FEE"]),
    value: "pick(Rival)",
    isWhole: true,
  },
  negated: operator("neg", "(-Owner())"),
  inverted: operator("invert", "(~Owner())"),
  equal: operator("eq", "(Owner() == 1)"),
  less: operator("lt", "(Owner() < 1)"),
  added: operator("add", "(Owner() + 1)"),
  "added from the right": operator("radd", "(1 + Owner())"),
  "added to a text": operator("radd", '("a" + Owner())'),
  "or as a sign": operator("or", "(Owner() | 1)"),
  "asked for an item": operator("getitem", "Owner()[0]"),
  called: operator("call", "Owner()()"),
  "added in place": { ...operator("add", "it"), lines: ["it = Owner()", "it += 1"] },
  "an ancestor of two bases": {
    before: [
      ...define("class Root", []),
      ...define("class One(Root, Owner)", []),
      ...define("class Two(Root, Rival)", []),
      ...define("class Last(One, Two)", []),
    ],
    value: "Last()",
  },
  "an ancestor before another": {
    before: [
      ...define("class One(Rival, Owner)", []),
      ...define("class Two(Rival)", []),
      ...define("class Last(One, Two)", []),
    ],
    value: "Last()",
  },
  "a base above both": {
    before: [
      ...define("class One(Owner)", []),
      ...define("class Two(Owner)", ["BODY"]),
      ...define("class Last(One, Two)", []),
    ],
    value: "Last()",
  },
  "a base that a function gives": {
    before: [
      ...define("class Two(Owner)", ["BODY"]),
      ...define("def make()", ["return Two"]),
      ...define("class One(Owner)", []),
      ...define("class Last(One, make())", []),
    ],
    value: "Last()",
  },
  "a class declared again": {
    before: [...define("class Last(Owner)", []), ...define("class Last(Rival)", [])],
    value: "Last()",
  },
  "a class before it is declared again": {
    before: [...define("class Last(Owner)", []), "first = Last()", ...define("class Last(Rival)", [])],
    value: "first",
  },
  "a class in either arm": {
    before: [
      ...define("if not len([1])", define("class Last(Owner)", [])),
      ...define("else", define("class Last(Rival)", [])),
    ],
    value: "Last()",
  },
  "a class with a namesake inside": {
    before: [...define("class Last(Owner)", []), ...define("class Around", define("class Last(Rival)", []))],
    value: "Last()",
  },
  "an attribute": { before: holder(), value: "Holder().near" },
  "an attribute from inside": { before: holder(), value: "Holder().of()", isWhole: true },
  "an attribute set from outside": {
    before: holder(),
    lines: ["it = Holder()", "it.near = Rival()"],
    value: "it.of()",
    isWhole: true,
  },
  "an attribute set by its name": {
    before: holder(),
    lines: ["it = Holder()", 'setattr(it, "near", Rival())'],
    value: "it.of()",
    isWhole: true,
  },
  "an attribute set by a method": {
    before: holder(define("def change(self)", ["self.near = Rival()", "return self"])),
    value: "Holder().change().of()",
    isWhole: true,
  },
  "an attribute set below": {
    before: [...holder(), ...define("class Below(Holder)", define("def __init__(self)", ["self.near = Rival()"]))],
    value: "Below().of()",
    isWhole: true,
  },
  "a class variable set below": {
    before: [
      ...define("class Holder", ["near = Owner()", ...define("def of(self)", ["return self.near.FEE"])]),
      ...define("class Below(Holder)", ["near = Rival()"]),
    ],
    value: "Below().of()",
    isWhole: true,
  },
  "a parameter given another class": {
    before: define("def of(near: Owner)", ["near = Rival()", "return near.FEE"]),
    value: "of(Owner())",
    isWhole: true,
  },
  "a parameter given its own class": {
    before: define("def of(near: Owner)", ["near = Owner()", "return near.FEE"]),
    value: "of(Owner())",
    isWhole: true,
  },
  "a variable of the file set later": {
    before: ["near = Owner()", ...define("def of()", ["return near.FEE"]), "near = Rival()"],
    value: "of()",
    isWhole: true,
  },
  "a variable of the file set by a function": {
    before: ["near = Owner()", ...define("def change()", ["global near", "near = Rival()"]), "change()"],
    value: "near",
  },
};
for (const [start, value] of Object.entries(LIST)) {
  for (const [change, { isKept, before, lines }] of Object.entries(LISTED_LATER)) {
    if (start === "empty" && isKept) continue;
    for (const [read, from] of Object.entries(FROM_LIST)) {
      VALUE[`list ${start}, ${change}, ${read}`] = { before, lines: [`rows = ${value}`, ...lines], value: from };
    }
  }
}
for (const [start, value] of Object.entries(MAP)) {
  for (const [change, { isKept, before, lines }] of Object.entries(MAPPED_LATER)) {
    if (start === "empty" && isKept) continue;
    for (const [read, from] of Object.entries(FROM_MAP)) {
      VALUE[`map ${start}, ${change}, ${read}`] = { before, lines: [`pairs = ${value}`, ...lines], value: from };
    }
  }
}
const PLACED = {
  "in the file": (lines, value) => [...lines, `print(${value})`],
  "in a function": (lines, value) => [...define("def run()", [...lines, `return ${value}`]), "print(run())"],
  "in another file": (lines, value) => [...lines, `print(${value})`],
};
const VALUE_NAMES = [...NAMES, "__price", "_"];

function value([form, { before = [], own = [], lines = [], value, isWhole, isFar }], [owned, member], [placed, place]) {
  const read = `fee${member.call ?? ""}`;
  const classes = [
    ...define("class Owner", [...member.body("fee", 7), ...own]),
    ...define("class Rival", member.body("fee", 20)),
  ];
  const written = (all) =>
    all.flatMap((line) => {
      const [before, isBody] = line.split("BODY");
      if (isBody === undefined) return [line.replaceAll("FEE", read)];
      return member.body("fee", 30).map((each) => before + each);
    });
  const main = [
    "import pickle",
    ...(isFar ? ["import far"] : []),
    "from collections import defaultdict, deque",
    "from dataclasses import dataclass",
    "from enum import Enum",
    "from queue import Queue",
    "from types import SimpleNamespace",
    "from typing import Any, Callable, TypeAlias, cast",
    ...(placed === "in another file" ? ["from kit import Owner, Rival"] : classes),
    ...written(before),
    ...place(lines, isWhole ? value : `${value}.${read}`),
  ];
  const files = { main, kit: placed === "in another file" && classes };
  const outside = isFar ? { outside: { "far.py": `${["import contextlib", ...FAR].join("\n")}\n` } } : {};
  return { ...program([form, owned, placed], files, VALUE_NAMES), ...outside };
}

/** A string that equals the name of the variable, and the parts of a program that decide what it says. */
const SPELLED = {
  "key of a map": { value: '{"fee": 7}.get("fee")' },
  "argument of a function": { before: define("def pick(name)", ["return len(name)"]), value: 'pick("fee")' },
  "name of a type": { before: ["from typing import NewType"], value: 'NewType("fee", int)(7)' },
  "name that a function of that name gets": {
    before: define("def NewType(name, of)", ["return of(len(name))"]),
    value: 'NewType("fee", int)',
  },
  "name of a tuple": {
    before: ["from collections import namedtuple"],
    value: 'namedtuple("fee", "size")',
    after: "(7).size",
  },
  "name of a tuple from the module": {
    before: ["import collections as all"],
    value: 'all.namedtuple("fee", "size")',
    after: "(7).size",
  },
  "name of an enum": { before: ["from enum import Enum"], value: 'Enum("fee", "one two")', after: ".one.value" },
  "shown with its value": { value: "7", isShown: true },
  "shown without its name": { value: "7", after: ":>3" },
};
const SPELLED_WHERE = {
  "in the file": (before, [first, last]) => [...before, first, last],
  "in a function": (before, lines) => [...before, ...define("def run()", lines), "run()"],
};
const spelled = ([form, { before = [], value, after = "", isShown }], [where, place]) => {
  const shown = isShown ? 'print(f"{fee=}")' : after.startsWith(":") ? `print(f"{fee${after}}")` : `print(fee${after})`;
  return program([form, where], { main: place(before, [`fee = ${value}`, shown]) }, VALUE_NAMES);
};

/** A private name behind `import *`: whether the module lists it, and what had the name before. */
const PRIVATE_LIST = {
  listed: ['__all__ = ["_fee"]'],
  "listed behind another": ['__all__ = ["fine"]', '__all__ += ["_fee"]'],
  "not listed": [],
  "left out of the list": ['__all__ = ["fine"]'],
};
const PRIVATE_BEFORE = {
  nothing: [],
  "a function": define("def _fee()", ["return 20"]),
  "an import": ["from other import _rate as _fee"],
  "an import of all names": ["from last import *"],
};
const PRIVATE_BEHIND = {
  nothing: [],
  "a function": define("def _fee()", ["return 9"]),
  "another star": ["from plain import *"],
};
const privately = ([listed, list], [had, before], [followed, after]) => {
  const main = [...before, "from kit import *", ...after, "print(_fee())"];
  const files = {
    main,
    kit: [...list, "fine = 1", ...define("def _fee()", ["return 7"])],
    other: define("def _rate()", ["return 20"]),
    last: ['__all__ = ["_fee"]', ...define("def _fee()", ["return 5"])],
    plain: ["other = 1", ...define("def _fee()", ["return 3"])],
  };
  return program([`private name ${listed}`, `${had} before`, `${followed} behind`], files, [
    "_price",
    "price",
    "_rate",
    "__price",
  ]);
};

function program(id, files, names = NAMES) {
  const written = Object.entries(files).filter(([, lines]) => lines);
  const path = (file) => (file === "pkg" ? "pkg/__init__.py" : `${file}.py`);
  return {
    id: id.join(" | "),
    files: Object.fromEntries(written.map(([file, lines]) => [path(file), `${lines.join("\n")}\n`])),
    names,
    entry: ENTRY,
  };
}

function* reassignedPrograms() {
  const forms = {
    straight: ["x = B()", "print(x.go())"],
    branches: ["if flag:", "    x = B()", "print(x.go())"],
    loop: ["for _ in range(flag):", "    x = B()", "print(x.go())"],
    finally: ["try:", "    if flag: raise ValueError()", "    x = B()", "finally:", "    print(x.go())"],
    with: ["with nullcontext(B()) as x:", "    print(x.go())"],
    walrus: ["(x := B())", "print(x.go())"],
    unpacking: ["x, _ = B(), 0", "print(x.go())"],
    augmented: ["x += B()", "print(x.go())"],
    "nested before and after": ["def inner(): return x.go()", "print(inner())", "x = B()", "print(inner())"],
  };
  const kit = [
    ...define("class A", [
      ...define("def go(self)", ['return "A"']),
      ...define("def __iadd__(self, other)", ["return other"]),
    ]),
    ...define("class B", define("def go(self)", ['return "B"'])),
  ];
  for (const [form, body] of Object.entries(forms)) {
    for (const [where, parameter] of [
      ["module", ""],
      ["local", ""],
      ["parameter", "x"],
      ["typed parameter", "x: A"],
    ]) {
      for (const flag of form === "branches" || form === "loop" || form === "finally" ? [0, 1] : [0]) {
        const lines = [...(parameter ? [] : ["x = A()"]), "print(x.go())", ...body];
        const main = ["from kit import A, B", "from contextlib import nullcontext", `flag = ${flag}`];
        if (where === "module") main.push(...lines);
        else main.push(...define(`def use(${parameter})`, lines), parameter ? "use(A())" : "use()");
        if (form === "finally" && flag) {
          const start = where === "module" ? 3 : main.length - 1;
          main.splice(start, main.length - start, "try:", ...indent(main.slice(start)), "except ValueError: pass");
        }
        yield program(["a name gets another value", where, form, String(flag)], { main, kit }, ["renamed"]);
      }
    }
  }
}

function* each(make, ...tables) {
  const [first, ...rest] = tables;
  if (!first) return yield make();
  for (const entry of Object.entries(first)) yield* each((...others) => make(entry, ...others), ...rest);
}

/** Some of these stop with a mistake, because the forms do not fit together. */
export function* pythonPrograms() {
  yield* each(label, CALLED, GIVEN, BESIDE);
  yield* each(held, HELD, CALLING);
  yield* each(member, MEMBER, GOTTEN, RIVAL, USED);
  yield* each(name, DECLARED, LISTED, PASSED, TAKEN, AROUND);
  yield* each(value, VALUE, MEMBER, PLACED);
  yield* each(spelled, SPELLED, SPELLED_WHERE);
  yield* each(privately, PRIVATE_LIST, PRIVATE_BEFORE, PRIVATE_BEHIND);
  yield* libraryPrograms({ program, define });
  yield* reassignedPrograms();
  yield* writtenPrograms({
    program,
    define,
    places: Object.entries(PLACED),
    writers: Object.entries(MEMBER).filter(([name]) => name === "attribute in __init__" || name === "class variable"),
    uses: Object.entries(USED).filter(([name]) => name === "plain" || name === "through self"),
  });
}
