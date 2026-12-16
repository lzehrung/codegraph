import type { Place } from "./csharp-java-batch3-fixture.js";

export function headerCallableFixture(language: "c" | "cpp", extension: "h" | "hpp") {
  const header = `shapes.${extension}`;
  const source = `shapes.${language}`;
  const consumer = `main.${language}`;
  const local = `local.${language}`;
  const files = {
    [header]: ["int area(int width);"],
    [source]: [
      `#include "${header}"`,
      "int area(int width) { return width * width; }",
      "int control(void) { return 1; }",
      "int use_control(void) { return control(); }",
    ],
    [consumer]: [`#include "${header}"`, "int use_area(void) { return area(2); }"],
    [local]: ["static int area(int width) { return width; }", "int use_local(void) { return area(3); }"],
  };
  const prototype = { file: header, line: 1, token: "area" };
  const definition = { file: source, line: 2, token: "area" };
  const call = { file: consumer, line: 2, token: "area" };
  const control = { file: source, line: 3, token: "control" };
  const controlUse = { file: source, line: 4, token: "control" };
  const decoy = { file: local, line: 1, token: "area" };
  const decoyUse = { file: local, line: 2, token: "area" };
  const otherCallables: { prototype: Place; definition: Place; call: Place; safeRename: boolean }[] = [];
  if (extension === "hpp") {
    files[header]!.push(
      "int area(int width, int height);",
      "namespace geom { int area(int width); }",
      "int scale(int width, int factor = 2);",
    );
    files[source]!.push(
      "int area(int width, int height) { return width * height; }",
      "namespace geom { int area(int width) { return width * width; } }",
      "int scale(int width, int factor) { return width * factor; }",
    );
    files[consumer]!.push(
      "int use_rectangle() { return area(4, 5); }",
      "int use_qualified() { return geom::area(6); }",
      "int use_scale() { return scale(6); }",
    );
    files[local]!.push(
      "static int scale(int width, int factor) { return width - factor; }",
      "int use_local_scale() { return scale(6, 2); }",
    );
    otherCallables.push(
      {
        prototype: { file: header, line: 2, token: "area" },
        definition: { file: source, line: 5, token: "area" },
        call: { file: consumer, line: 3, token: "area" },
        safeRename: false,
      },
      {
        prototype: { file: header, line: 3, token: "area" },
        definition: { file: source, line: 6, token: "area" },
        call: { file: consumer, line: 4, token: "area" },
        safeRename: true,
      },
      {
        prototype: { file: header, line: 4, token: "scale" },
        definition: { file: source, line: 7, token: "scale" },
        call: { file: consumer, line: 5, token: "scale" },
        safeRename: false,
      },
    );
  }
  const sources = Object.fromEntries(Object.entries(files).map(([name, lines]) => [name, lines.join("\n") + "\n"]));
  return { sources, prototype, definition, call, control, controlUse, decoy, decoyUse, otherCallables };
}

export const uncertainHeaderCallables = [
  {
    name: "different signature spellings",
    header: "using Width = int;\nint area(Width width);\n",
    implementation: "int area(int width) { return width; }",
  },
  {
    name: "same-arity type overloads",
    header: "int area(double width);\nint area(float width);\n",
    implementation: "int area(int width) { return width; }",
  },
  {
    name: "a function template",
    header: "template <typename T> T area(T width);\n",
    implementation: "template <typename T> T area(T width) { return width; }",
  },
  {
    name: 'an extern "C" block',
    header: 'extern "C" {\nint area(int width);\n}\n',
    implementation: "int area(int width) { return width; }",
  },
].map(({ name, header, implementation }) => ({
  name,
  definition: { file: "shapes.cpp", line: 3, token: "area" },
  affectedHeader: "shapes.hpp",
  sources: {
    "shapes.hpp": header,
    "shapes.cpp": `#include "shapes.hpp"\n#include "member.hpp"\n${implementation}\n`,
    "member.hpp": "struct Box { int area(int width); };\n",
    "unrelated.hpp": "int area(int width);\n",
  },
}));

export const namespaceHeaderCallableSources = {
  "api.hpp": [
    "namespace impl {",
    "int make(int value);",
    "inline int twice(int value) { return make(value) * 2; }",
    "}",
    "namespace api { using impl::make; }",
    "",
  ].join("\n"),
  "api.cpp": '#include "api.hpp"\nnamespace impl { int make(int value) { return value; } }\n',
  "main.cpp": '#include "api.hpp"\nint use() { return impl::make(1); }\n',
  "bridge.hpp": '#include "api.hpp"\n',
  "nested.cpp": '#include "bridge.hpp"\nint use_nested() { return impl::make(2); }\n',
  "decoy.cpp": '#include "api.hpp"\nnamespace other { int make(int value) { return -value; } }\n',
};

export const namespaceHeaderCallableSites = {
  definition: { file: "api.cpp", line: 2, token: "make" },
  prototype: { file: "api.hpp", line: 2, token: "make" },
  inlineCall: { file: "api.hpp", line: 3, token: "make" },
  usingDeclaration: { file: "api.hpp", line: 5, token: "make" },
  consumerCall: { file: "main.cpp", line: 2, token: "make" },
  nestedCall: { file: "nested.cpp", line: 2, token: "make" },
} as const;
