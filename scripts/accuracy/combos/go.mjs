// The ways in which a Go type gets a member from another one. A program is one choice of each: `Owner` has `fee`, `Item`
// embeds it in some form, a rival has `rate` nearer, as near or further away, and one use reads one of the two through `Item`.

const MEMBER = {
  field: { type: "struct{ fee int }", generic: "struct{ fee T }", make: (type) => `${type}{fee: 7}`, call: "" },
  method: {
    type: "struct{}",
    generic: "struct{}",
    also: "func (OWNER) fee() int { return 7 }",
    make: (type) => `${type}{}`,
    call: "()",
  },
  "interface method": {
    type: "interface{ fee() int }",
    generic: "interface{ fee() T }",
    also: "type Cash struct{}\n\nfunc (Cash) fee() int { return 7 }",
    make: (type, kit) => `${type}(${kit}Cash{})`,
    call: "()",
  },
};

/** `lines` stand beside `Owner`, or in the file of `Item` if `Owner` is in a package of its own. */
const EMBEDDED = {
  direct: { field: "Owner" },
  pointer: { field: "*Owner", value: (made) => `&${made}` },
  alias: { lines: ["type Alias = Owner"], field: "Alias" },
  "pointer to an alias": { lines: ["type Alias = Owner"], field: "*Alias", value: (made) => `&${made}` },
  "chain of aliases": { lines: ["type First = Owner", "type Alias = First"], field: "Alias" },
  instance: { isGeneric: true, field: "Owner[int]" },
  "alias of an instance": { isGeneric: true, lines: ["type Alias = Owner[int]"], field: "Alias" },
  "other package": { isOther: true, field: "kit.Owner" },
  "alias of another package": { isOther: true, lines: ["type Alias = kit.Owner"], field: "Alias" },
  "alias in another package": { isOther: true, beside: "type Alias = Owner", field: "kit.Alias" },
  "defined from it": { lines: ["type Made Owner"], field: "Made", value: (made) => `Made(${made})` },
  "two levels": { lines: ["type Inner struct{ Owner }"], field: "Inner", value: (made) => `Inner{Owner: ${made}}` },
  "two levels, alias": {
    lines: ["type Alias = Owner", "type Inner struct{ Alias }"],
    field: "Inner",
    value: (made) => `Inner{Alias: ${made}}`,
  },
};

const RIVAL = {
  field: { type: "type Rival struct{ rate int }", own: "rate int", make: "Rival{rate: 20}", call: "" },
  method: {
    type: "type Rival struct{}\n\nfunc (Rival) rate() int { return 20 }",
    also: "func (Item) rate() int { return 20 }",
    make: "Rival{}",
    call: "()",
  },
};
const PLACES = {
  "own rival": ({ own, also }) => ({ lines: also ? [also] : [], field: own, key: own && "rate: 20" }),
  "rival beside": ({ type, make }) => ({ lines: [type], field: "Rival", key: `Rival: ${make}` }),
  "rival behind": ({ type, make }) => ({
    lines: [type, "type Mid struct{ Rival }"],
    field: "Mid",
    key: `Mid: Mid{Rival: ${make}}`,
  }),
};

/** How code reads `name` through an item. A `call` is empty for a field. */
const USED = {
  selector: (name, call) => ({ value: `item.${name}${call}` }),
  "method value": (name, call) => ({ lines: [`got := item.${name}`], value: `got${call}` }),
  "method expression": (name, call) => call && { value: `Item.${name}(item)` },
  interface: (name, call) =>
    call && { top: `type Getter interface{ ${name}() int }`, lines: ["var got Getter = item"], value: `got.${name}()` },
  assertion: (name, call) => call && { lines: [`_, isOne := any(item).(interface{ ${name}() int })`], value: "isOne" },
  constraint: (name, call) =>
    call && { top: `func read[T interface{ ${name}() int }](of T) int { return of.${name}() }`, value: "read(item)" },
  conversion: (name, call) =>
    !call && name === "fee" && { top: "type Twin struct{ fee int }", value: "Twin(owner).fee", isPlain: true },
};

function program([owned, member], [embedded, form], rival, name, [used, use]) {
  const { lines = [], beside, field, value = (made) => made, isGeneric, isOther } = form;
  const [place, kind, there] = rival;
  const found = use(name, name === "fee" ? member.call : there?.call);
  if (!found || (found.isPlain && (isGeneric || isOther))) return undefined;
  const kit = isOther ? "kit." : "";
  const also = member.also?.replace("OWNER", isGeneric ? "Owner[T]" : "Owner");
  const owner = [`type Owner${isGeneric ? "[T any]" : ""} ${isGeneric ? member.generic : member.type}`, also, beside];
  const near = there ? PLACES[place](there) : { lines: [] };
  const made = member.make(`${kit}Owner${isGeneric ? "[int]" : ""}`, kit);
  const key = field.replace(/^\*|\[.*|^kit\./g, "");
  const item = [`${key}: ${value(made)}`, near.key].filter(Boolean).join(", ");
  const body = [
    `owner := ${made}`,
    `item := Item{${item}}`,
    ...(found.lines ?? []),
    "_ = item",
    `return fmt.Sprint(owner.fee${member.call}, " ", ${found.value})`,
  ];
  const parts = [
    isOther ? 'import (\n\t"fmt"\n\n\t"example.test/shop/kit"\n)' : 'import "fmt"',
    ...(isOther ? [] : owner),
    ...lines,
    ...near.lines,
    `type Item struct {\n${[field, near.field]
      .filter(Boolean)
      .map((each) => `\t${each}\n`)
      .join("")}}`,
    found.top,
    `func Run() string {\n${body.map((line) => `\t${line}\n`).join("")}}`,
  ];
  const text = (clause, all) => {
    const whole = `${[clause, ...all].filter(Boolean).join("\n\n")}\n`;
    // Another package only sees names with a capital letter.
    return isOther ? whole.replace(/\b(fee|rate)\b/g, (word) => word[0].toUpperCase() + word.slice(1)) : whole;
  };
  const files = {
    "shop.go": text("package shop", parts),
    ...(isOther && { "kit/kit.go": text("package kit", owner) }),
  };
  const rivalId = there ? `${place}, ${kind}` : "-";
  return {
    id: [`${owned}, ${embedded}`, rivalId, `${used} of ${name}`].join(" | "),
    files: { "go.mod": "module example.test/shop\n\ngo 1.27.0\n", ...files },
    runner: "Run",
    names: isOther ? ["Price", "Rate", "Fee"] : ["price", "rate", "fee"],
  };
}

/** Some of these do not compile, because the forms do not fit together. */
export function* goPrograms() {
  const rivals = Object.keys(PLACES).flatMap((place) =>
    Object.entries(RIVAL).map(([kind, there]) => [place, kind, there]),
  );
  for (const owned of Object.entries(MEMBER)) {
    for (const embedded of Object.entries(EMBEDDED)) {
      for (const rival of [[], ...rivals]) {
        for (const name of rival.length ? ["fee", "rate"] : ["fee"]) {
          for (const used of Object.entries(USED)) yield program(owned, embedded, rival, name, used);
        }
      }
    }
  }
}
