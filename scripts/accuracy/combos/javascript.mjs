// The ways in which JavaScript files give a name away, take it and pass it on. A program is one choice of each:
// `source` declares and publishes `Fee`, `middle` may pass it on, and `app` uses it. Every other name stands for another
// number, so code that finds the wrong one prints something else.

/** A name that nothing has, those that another file has already, one that Node gives to a file, and the item's own. */
const NAMES = ["Rate", "Cost", "Sum", "Total", "exports", "Fee"];
const WORTH = { Fee: 7, Cost: 20, Sum: 300, Total: 4000 };

const call = (x) => `${x}()`;
/** What stands at the top of the file, the value that is published, and its form as a key; and how others get the number. */
const DECLARED = {
  function: { make: (name) => ({ top: `function ${name}() { return ${WORTH[name]}; }`, value: name }), read: call },
  constant: {
    make: (name) => ({ top: `const ${name} = { Get: () => ${WORTH[name]} };`, value: name }),
    read: (x) => `${x}.Get()`,
  },
  class: {
    make: (name) => ({ top: `class ${name} { Get() { return ${WORTH[name]}; } }`, value: name }),
    read: (x) => `new (${x})().Get()`,
  },
  "other name": {
    make: (name) => ({ top: `function Own${name}() { return ${WORTH[name]}; }`, value: `Own${name}` }),
    read: call,
  },
  method: {
    make: (name) => ({
      value: `function () { return ${WORTH[name]}; }`,
      key: `${name}() { return ${WORTH[name]}; }`,
    }),
    read: call,
  },
  property: { make: (name) => ({ value: `() => ${WORTH[name]}` }), read: call },
};

const tops = (all) => all.flatMap(({ top }) => top ?? []);
const long = ({ name, value }) => `${name}: ${value}`;
const short = (each) => each.key ?? (each.name === each.value ? each.name : long(each));
const list = (all, form = short) => all.map(form).join(", ");
const isName = ({ value }) => /^\w+$/.test(value);
const clause = ({ name, value }) => (name === value ? name : `${value} as ${name}`);

const PUBLISHED = {
  js: {
    "exports.x = x": (all) => [...tops(all), ...all.map(({ name, value }) => `exports.${name} = ${value};`)],
    "{ x }": (all) => [...tops(all), `module.exports = { ${list(all)} };`],
    "{ x: y }": (all) => [...tops(all), `module.exports = { ${list(all, long)} };`],
    "assign(exports, { x })": (all) => [...tops(all), `Object.assign(exports, { ${list(all)} });`],
    "{ ...all }": (all) => [...tops(all), `const all = { ${list(all)} };`, "module.exports = { ...all };"],
    "module.exports = x": ([first, ...rest]) => [
      ...tops([first, ...rest]),
      `module.exports = ${first.value};`,
      ...rest.map(({ name, value }) => `module.exports.${name} = ${value};`),
    ],
  },
  mjs: {
    "export { x }": (all) => [
      ...tops(all),
      ...all.filter((each) => !isName(each)).map(({ name, value }) => `const ${name} = ${value};`),
      `export { ${all.map((each) => (isName(each) ? clause(each) : each.name)).join(", ")} };`,
    ],
    "export x": (all) =>
      all.flatMap(({ name, top, value }) =>
        top && name === value ? `export ${top}` : [top ?? [], `export const ${name} = ${value};`].flat(),
      ),
    "export default { x }": (all) => [...tops(all), `export default { ${list(all)} };`],
    "export default x": ([first, ...rest]) => [
      ...tops([first, ...rest]),
      `export default ${first.value};`,
      ...rest.map(({ name, value }) => (name === value ? `export { ${name} };` : `export const ${name} = ${value};`)),
    ],
  },
};

/** What stands at the top of a file that takes `names` from another one, and the expression for each of them. */
const IMPORTED = {
  js: {
    "require().x": (from) => ({ use: (name) => `require("${from}").${name}` }),
    "x = require().x": (from, names) => ({
      top: names.map((name) => `const ${name} = require("${from}").${name};`),
      use: (name) => name,
    }),
    "{ x } = require()": (from, names) => ({
      top: [`const { ${names.join(", ")} } = require("${from}");`],
      use: (name) => name,
    }),
    "{ x: y } = require()": (from, names) => ({
      top: [`const { ${names.map((name) => `${name}: My${name}`).join(", ")} } = require("${from}");`],
      use: (name) => `My${name}`,
    }),
    "lib = require()": (from) => ({ top: [`const lib = require("${from}");`], use: (name) => `lib.${name}` }),
    "x = require()": (from) => ({
      top: [`const Fee = require("${from}");`],
      use: (name) => (name === "Fee" ? name : `Fee.${name}`),
    }),
  },
  mjs: {
    "import { x }": (from, names) => ({ top: [`import { ${names.join(", ")} } from "${from}";`], use: (name) => name }),
    "import { x as y }": (from, names) => ({
      top: [`import { ${names.map((name) => `${name} as My${name}`).join(", ")} } from "${from}";`],
      use: (name) => `My${name}`,
    }),
    "import * as lib": (from) => ({ top: [`import * as lib from "${from}";`], use: (name) => `lib.${name}` }),
    "import lib": (from) => ({ top: [`import lib from "${from}";`], use: (name) => `lib.${name}` }),
    "import x": (from, names) => ({
      top: [`import Fee${names.length > 1 ? `, { ${names.slice(1).join(", ")} }` : ""} from "${from}";`],
      use: (name) => name,
    }),
  },
};
/** The same in both kinds of files. Only the last file of a chain can wait for them everywhere. */
const AWAITED = {
  "lib = await import()": (from) => ({ top: [`const lib = await import("${from}");`], use: (name) => `lib.${name}` }),
  "{ x } = await import()": (from, names) => ({
    top: [`const { ${names.join(", ")} } = await import("${from}");`],
    use: (name) => name,
  }),
  "x = (await import()).default": (from) => ({
    top: [`const Fee = (await import("${from}")).default;`],
    use: (name) => (name === "Fee" ? name : `Fee.${name}`),
  }),
};

const SUM = { name: "Sum", top: `function Sum() { return ${WORTH.Sum}; }`, value: "Sum" };
/** Middle files that take no single name, or only name it in a clause; `inside` is the object that then holds it. */
const PASSED_ON = {
  js: {
    "{ ...require(), own }": { text: (from) => [`module.exports = { ...require("${from}"), Sum };`], all: true },
    "{ own, ...require() }": { text: (from) => [`module.exports = { Sum, ...require("${from}") };`], all: true },
    "assign(exports, require())": {
      text: (from) => [`Object.assign(exports, require("${from}"), { Sum });`],
      all: true,
    },
    "module.exports = require()": {
      text: (from) => [`module.exports = require("${from}");`, "module.exports.Sum = Sum;"],
      all: true,
    },
    "exports.lib = require()": {
      text: (from) => [`exports.lib = require("${from}");`, "exports.Sum = Sum;"],
      inside: "lib",
    },
  },
  mjs: {
    "export *": { text: (from) => [`export * from "${from}";`, "export { Sum };"], all: true },
    "export * as lib": { text: (from) => [`export * as lib from "${from}";`, "export { Sum };"], inside: "lib" },
    "export { x } from": { text: (from) => [`export { Fee } from "${from}";`, "export { Sum };"] },
    "export { x as default } from": {
      text: (from) => [`export { Fee as default } from "${from}";`, "export { Sum };"],
    },
    "export { default as x } from": {
      text: (from) => [`export { default as Fee } from "${from}";`, "export { Sum };"],
    },
  },
};

/** How the app uses the item, from the expression for it. Not every form has a use for every expression. */
const holder = (x) => (/^[\w.]+\.Fee$/.test(x) ? x.slice(0, -".Fee".length) : undefined);
const USED = {
  plain: (x, read) => ({ value: read(x) }),
  "string key": (x, read) => holder(x) && { value: read(`${holder(x)}["Fee"]`) },
  "taken apart": (x, read) => holder(x) && { top: `const { Fee } = ${holder(x)};`, value: read("Fee") },
  "in other hands": (x, read) => holder(x) && { top: `const kit = [${holder(x)}][0];`, value: read("kit.Fee") },
  "shorthand key": (x, read) => ({
    top: `const kit = { ${short({ name: "Fee", value: x })} };`,
    value: read("kit.Fee"),
  }),
  element: (x, read) =>
    /^[\w.]+$/.test(x) && {
      top: `const React = { createElement: (Tag) => ${read("Tag")} };`,
      value: `<${x} />`,
      isElement: true,
    },
};

const pairs = (table) =>
  Object.entries(table).flatMap(([end, forms]) => Object.entries(forms).map((form) => [end, ...form]));

const MIDDLES = [
  undefined,
  ...pairs(PASSED_ON).map(([end, id, { text, all, inside }]) => ({
    id,
    end,
    make: (from, names) => ({
      lines: [SUM.top, ...text(from)],
      names: [inside ?? "Fee", ...(all ? names.slice(1) : []), "Sum"],
      inside,
    }),
  })),
  ...pairs(IMPORTED).flatMap(([end, taken, take]) =>
    Object.entries(PUBLISHED[end]).map(([published, publish]) => ({
      id: `${taken}; ${published}`,
      end,
      make(from) {
        const { top = [], use } = take(from, ["Fee"]);
        return { lines: [...top, ...publish([{ name: "Fee", value: use("Fee") }, SUM])], names: ["Fee", "Sum"] };
      },
    })),
  ),
];
const TAKEN = Object.entries(IMPORTED).flatMap(([end, forms]) =>
  Object.entries({ ...forms, ...AWAITED }).map(([form, take]) => ({
    id: AWAITED[form] && end === "mjs" ? `${form} at the top` : form,
    end,
    take,
  })),
);

/** A CommonJS file that waits for something leaves a promise behind. */
function entry(file, end, lines) {
  const isWaiting = end === "js" && lines.some((line) => line.includes("await "));
  const text = isWaiting
    ? ["const main = async () => {", ...lines.map((line) => `  ${line}`), "};", "module.exports = main();"]
    : lines;
  return { files: { [file]: text }, entry: { file, runAs: `app.${end}` }, names: NAMES };
}
const written = (files) =>
  Object.fromEntries(Object.entries(files).map(([file, text]) => [file, `${text.join("\n")}\n`]));

function program([declared, { make, read }], [end, published, publish], middle, { id: taken, end: last, take }, used) {
  const files = { [`source.${end}`]: publish(["Fee", "Cost"].map((name) => ({ name, ...make(name) }))) };
  let from = `./source.${end}`;
  let given = { names: ["Fee", "Cost"] };
  if (middle) {
    given = middle.make(from, given.names);
    from = `./middle.${middle.end}`;
    files[from.slice(2)] = given.lines;
  }
  const { top = [], use } = take(from, given.names);
  const [first, ...rest] = given.names;
  const item = given.inside ? `${use(first)}.Fee` : use(first);
  const [way, form] = used;
  const found = form(item, read);
  if (!found) return undefined;
  const others = rest.map((name) => (name === "Cost" ? read : call)(use(name)));
  const body = [
    `const Total = () => ${WORTH.Total};`,
    found.top ?? [],
    `console.log(${[found.value, ...others, "Total()"].join(", ")});`,
  ];
  const app = entry(`app.${found.isElement ? "jsx" : last}`, last, [...top, ...body.flat()]);
  return {
    ...app,
    id: [`${declared}, ${published}`, middle?.id ?? "-", `${taken}, ${way}`].join(" | "),
    files: written({ ...files, ...app.files }),
    prints: ["Fee", ...rest, "Total"].map((name) => WORTH[name]).join(" "),
  };
}

/** Something whose members have the names. */
const ITEMS = {
  "object with methods": "{ Fee() { return 7; }, Cost() { return 20; } }",
  "object with functions": "{ Fee: () => 7, Cost: () => 20 }",
  "class with methods": "new (class Item { Fee() { return 7; } Cost() { return 20; } })()",
  "class with fields": "new (class Item { Fee = () => 7; Cost = () => 20; })()",
};

/** A package that no engine reads. It keeps one thing, which it is given in some way and gives back in another. */
const KEEPER = [
  "const state = {}, items = [];",
  "let current;",
  "function keep(item) { current = state.item = items[0] = item; }",
  "const keepResult = (make) => keep(make());",
  "const keepLater = async (item) => keep(await item);",
  "class Keeper { constructor(item) { keep(item ?? this.make()); } }",
  "const get = () => state.item;",
  "const load = async () => { await null; return state.item; };",
  "const each = (use) => use(state.item);",
  "class Holder { item = state.item; get() { return state.item; } }",
];
const KEPT = ["state", "items", "keep", "keepResult", "keepLater", "Keeper", "get", "load", "each", "Holder"];
const PACKAGE = {
  "node_modules/outside/package.json": ['{ "exports": { "require": "./index.js", "import": "./index.mjs" } }'],
  "node_modules/outside/index.js": [
    ...KEEPER,
    `module.exports = { ${KEPT.join(", ")}, get current() { return current; } };`,
  ],
  "node_modules/outside/index.mjs": [...KEEPER, `export { ${KEPT.join(", ")}, current };`],
};

/** Each takes one name from the package. `lib` gives the expression for it. */
const HANDED_OVER = {
  argument: ["keep", (lib) => `${lib}(item);`],
  "argument of new": ["Keeper", (lib) => `new (${lib})(item);`],
  "result of a callback": ["keepResult", (lib) => `${lib}(() => item);`],
  "assigned property": ["state", (lib) => `${lib}.item = item;`],
  "method of a subclass": ["Keeper", (lib) => `new (class extends ${lib} { make() { return item; } })();`],
  promise: ["keepLater", (lib) => `${lib}(Promise.resolve(item));`],
};
const GIVEN_BACK = {
  property: ["state", (lib, say) => [`${say(`${lib}.item`)};`]],
  "taken apart": ["state", (lib, say) => [`const { item } = ${lib};`, `${say("item")};`]],
  element: ["items", (lib, say) => [`${say(`${lib}[0]`)};`]],
  "loop over it": ["items", (lib, say) => [`for (const item of ${lib}) ${say("item")};`]],
  "the name itself": ["current", (lib, say) => [`${say(lib)};`]],
  result: ["get", (lib, say) => [`${say(`${lib}()`)};`]],
  "awaited result": ["load", (lib, say) => [`${say(`(await ${lib}())`)};`]],
  "argument of a callback": ["each", (lib, say) => [`${lib}((item) => ${say("item")});`]],
  "property of an object": ["Holder", (lib, say) => [`${say(`new (${lib})().item`)};`]],
  "result of a method": ["Holder", (lib, say) => [`${say(`new (${lib})().get()`)};`]],
  "property of a subclass": [
    "Holder",
    (lib, say) => [`class Own extends ${lib} { say() { ${say("this.item")}; } }`, "new Own().say();"],
  ],
};

function kept([declared, item], [given, [handed, give]], { id: taken, end, take }, [back, [got, form]]) {
  const from = (name) => take("outside", [name]);
  const [giver, taker] = [from(handed), from(got)];
  const source = `source.${end}`;
  const isWaiting = giver.top?.some((line) => line.includes("await "));
  if (isWaiting && end === "js") return undefined;
  const say = (x) => `console.log(${x}.Fee(), ${x}.Cost(), Total())`;
  const app = entry(`app.${end}`, end, [
    end === "js" ? `require("./${source}");` : `import "./${source}";`,
    ...(taker.top ?? []),
    `const Total = () => ${WORTH.Total};`,
    ...form(taker.use(got), say),
  ]);
  return {
    ...app,
    id: [`${declared}, ${given}`, "a package keeps it", `${taken}, ${back}`].join(" | "),
    files: written({
      ...PACKAGE,
      [source]: [...(giver.top ?? []), `const item = ${item};`, give(giver.use(handed))],
      ...app.files,
    }),
    prints: [WORTH.Fee, WORTH.Cost, WORTH.Total].join(" "),
  };
}

/**
 * Without a middle file all forms meet each other. With one, every way to publish, to pass on and to take do, and the
 * declarations and uses take turns. Some of these programs do not run, because the forms do not fit together.
 */
function* combined() {
  const [declarations, uses] = [DECLARED, USED].map(Object.entries);
  let turn = 0;
  for (const middle of MIDDLES) {
    for (const published of pairs(PUBLISHED)) {
      for (const taken of TAKEN) {
        if (!middle) {
          for (const declared of declarations)
            for (const used of uses) yield program(declared, published, middle, taken, used);
          continue;
        }
        const declared = declarations[turn % declarations.length];
        turn += 1;
        const fitting = uses.map((used) => program(declared, published, middle, taken, used)).filter(Boolean);
        yield fitting[turn % fitting.length];
      }
    }
  }
}

/** Every way into the package meets every way out of it and every import. The items take turns. */
function* keptOutside() {
  const items = Object.entries(ITEMS);
  let turn = 0;
  for (const given of Object.entries(HANDED_OVER))
    for (const taken of TAKEN)
      for (const back of Object.entries(GIVEN_BACK)) yield kept(items[turn++ % items.length], given, taken, back);
}

/** Each program once. Two forms can come out the same: a function without a name has no short form as a key. */
export function javascriptPrograms() {
  const known = new Map();
  for (const each of [...combined(), ...keptOutside()]) {
    const text = JSON.stringify(each?.files);
    if (each && !known.has(text)) known.set(text, each);
  }
  return known.values();
}
