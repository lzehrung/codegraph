// The same method and decoy in every file: only the acquisition of the receiver changes.
const values = {
  constructor: ["", "Row{7}"],
  defaultConstructor: ["", "Row()"],
  new: ["Row* p = new Row{7};", "*p", "delete p;"],
  auto: ["auto value = Row{7};", "value"],
  makeUnique: ["auto p = std::make_unique<Row>(7);", "*p"],
  makeShared: ["auto p = std::make_shared<Row>(7);", "*p"],
  referenceParameter: ["", "parameter"],
  pointerParameter: ["", "*pointer"],
  copy: ["Row value = parameter;", "value"],
  alias: ["using Alias = Row; Alias value{7};", "value"],
  reference: ["Row& value = parameter;", "value"],
  constReference: ["const auto& value = parameter;", "value"],
  member: ["Holder holder{Row{7}};", "holder.value"],
  memberPointer: ["Holder holder{Row{7}}; auto* h = &holder;", "h->value"],
  array: ["Row items[]{Row{7}};", "items[0]"],
  vector: ["std::vector<Row> items{Row{7}};", "items[0]"],
  vectorFront: ["std::vector<Row> items{Row{7}};", "items.front()"],
  rangeFor: ["std::array items{Row{7}}; for (auto& item : items) {", "item", "}"],
  iterator: ["std::vector<Row> items{Row{7}};", "*items.begin()"],
  mapLookup: ["std::map<int, Row> items{{1, Row{7}}};", "items.at(1)"],
  optional: ["std::optional<Row> item{Row{7}};", "item.value()"],
  structuredBinding: ["auto [item, ignored] = std::pair{Row{7}, 0};", "item"],
  lambdaParameter: ["auto call = [&](Row& item) {", "item", "}; call(parameter);"],
  lambdaCapture: ["auto call = [&, item = Row{7}] {", "item", "}; call();"],
  staticCast: ["", "static_cast<const Row&>(parameter)"],
  dynamicCast: ["Base* base = pointer;", "*dynamic_cast<Row*>(base)"],
  factory: ["", "makeRow()"],
  functionPointer: ["Row (*factory)() = makeRow;", "factory()"],
  this: ["", "*this"],
  basePointer: ["Base* base = pointer;", "*base", "", "base"],
  conditional: ["", "(true ? parameter : *this)"],
  parenthesized: ["", "(parameter)"],
  variant: ["std::variant<int, Row> value{Row{7}};", "std::get<Row>(value)"],
};
const header = `#pragma once
struct Base { virtual int /*#base*/measure() const { return 2; } };
struct Row : Base {
  int number;
  explicit Row(int n = 7) : number(n) {}
  int /*#answer*/measure() const override { return number; }
  int exercise(Row&, Row*);
};
struct Holder { Row value; };
struct Decoy { int measure() const { return -1; } };
inline Row makeRow() { return Row{7}; }
`;

function places(call) {
  return [
    `sum += ${call};`,
    `int local = ${call}; sum += local;`,
    `sum += static_cast<int>(${call});`,
    `if (${call} == 7) ++sum;`,
    `switch (${call}) { case 7: ++sum; break; }`,
    `for (int i = ${call}; i > 0; --i) ++sum;`,
    `sum += [&] { return ${call}; }();`,
    `sum += true ? ${call} : 0;`,
    `sum += std::array{${call}}[0];`,
    `sum += sizeof(decltype(${call}));`,
  ].join("\n");
}

const cValues = {
  pointer: ["struct Row row = {7, seven}; struct Row *p = &row;", "p->/*@field*/value"],
  nested: ["struct Holder { struct Row row; } h = {{7, seven}};", "h.row./*@field*/value"],
  array: ["struct Row rows[] = {{7, seven}};", "rows[0]./*@field*/value"],
  functionPointer: ["struct Row row = {7, seven};", "row./*@callback*/callback()"],
  typedef: ["/*@alias*/Alias row = {7, seven};", "row./*@field*/value"],
  enum: ["enum Kind kind = /*@enumerator*/SEVEN;", "kind"],
  static: ["", "/*@own*/seven()"],
};

export function* cppPlaces() {
  for (const [id, [setup, value, end = "", target = "answer"]] of Object.entries(values)) {
    const receiver = value.startsWith("*") ? `${value.slice(1)}->` : `${value}.`;
    yield {
      id: `program-cpp-${id}`,
      language: "cpp",
      run: true,
      files: {
        "row.hpp": header,
        "main.cpp": `#include "row.hpp"
#include <array>
#include <map>
#include <memory>
#include <optional>
#include <utility>
#include <variant>
#include <vector>
#include <cstdio>
int Row::exercise(Row& parameter, Row* pointer) {
  int sum = 0;
  ${setup}
  ${places(`${receiver}/*@${target}*/measure()`)}
  ${end}
  return sum;
}
int main() { Row r{7}; std::printf("%d\\n", r.exercise(r, &r)); }
`,
      },
    };
  }
  for (const [id, [setup, value]] of Object.entries(cValues)) {
    yield {
      id: `program-c-${id}`,
      language: "c",
      run: true,
      files: {
        "row.h": `struct Row { int /*#field*/value; int (*/*#callback*/callback)(void); };
typedef struct Row /*#alias*/Alias;
enum Kind { /*#enumerator*/SEVEN = 7 };
int decoy(void);
`,
        "decoy.c": `static int /*#other*/seven(void) { return -1; }
int decoy(void) { return /*@other*/seven(); }
`,
        "main.c": `#include "row.h"
#include <stdio.h>
static int /*#own*/seven(void) { return 7; }
int main(void) {
  ${setup}
  int sum = ${value};
  sum += ${value};
  if (${value} == 7) ++sum;
  switch (${value}) { case 7: ++sum; break; }
  for (int i = ${value}; i > 0; --i) ++sum;
  sum += 1 ? ${value} : 0;
  printf("%d %d\\n", sum, decoy());
  return 0;
}
`,
      },
    };
  }
}
