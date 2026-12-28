// The ways in which Python code gets a member from a class, a name from a module and an argument by its label. A program is
// one choice of each. `fee` is worth 7 and its rival `rate` 20, so code that finds the wrong one prints something else.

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
    ...(use.top?.(read) ?? []),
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

function label([called, { lines, callee, after = "", more, isShort }], [given, give], [beside, other]) {
  if (isShort && given !== "label") return undefined;
  const reads = [`${give(callee)}${after}`, more, other.more, "len([1])"].filter(Boolean).join(", ");
  const main = ["from functools import partial", ...lines, ...other.lines, `print(${reads})`];
  return program([called, given, beside], { main });
}

function program(id, files) {
  const written = Object.entries(files).filter(([, lines]) => lines);
  const path = (file) => (file === "pkg" ? "pkg/__init__.py" : `${file}.py`);
  return {
    id: id.join(" | "),
    files: Object.fromEntries(written.map(([file, lines]) => [path(file), `${lines.join("\n")}\n`])),
    names: NAMES,
    entry: ENTRY,
  };
}

function* each(make, ...tables) {
  const [first, ...rest] = tables;
  if (!first) return yield make();
  for (const entry of Object.entries(first)) yield* each((...others) => make(entry, ...others), ...rest);
}

/** Some of these stop with a mistake, because the forms do not fit together. */
export function* pythonPrograms() {
  yield* each(label, CALLED, GIVEN, BESIDE);
  yield* each(member, MEMBER, GOTTEN, RIVAL, USED);
  yield* each(name, DECLARED, LISTED, PASSED, TAKEN, AROUND);
}
