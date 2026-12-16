import type { Place } from "./csharp-java-batch3-fixture.js";

export const cFamilyHeaders = [
  { language: "c", extension: "h" },
  { language: "cpp", extension: "hpp" },
] as const;

export function elaboratedTagFixture(language: "c" | "cpp", extension: "h" | "hpp") {
  const header = `api.${extension}`;
  const file = `use.${language}`;
  const decoy = `decoy.${language}`;
  const rows = [
    { token: "Visible", valueFirst: true },
    { token: "Visible", valueFirst: false },
    { token: "Hidden", valueFirst: true },
    { token: "Hidden", valueFirst: false },
    { token: "Local", valueFirst: true, forward: true },
    { token: "Local", valueFirst: false, forward: true },
  ];
  const sites: { value: Place; type: Place; visibleTag: boolean }[] = [];
  const lines = [`#include "${header}"`];
  for (const { token, valueFirst, forward } of rows) {
    lines.push(`int order_${sites.length}(void) {`);
    const value = `  int ${token} = 1;`;
    const use = `  struct ${token} *p = 0;`;
    const first = lines.length + 1;
    if (valueFirst) lines.push(value);
    if (forward) lines.push(`  struct ${token};`);
    lines.push(use);
    if (!valueFirst) lines.push(value);
    const typeLine = first + Number(valueFirst) + Number(!!forward);
    sites.push({
      value: { file, line: valueFirst ? first : typeLine + 1, token },
      type: { file, line: typeLine, token },
      visibleTag: token === "Visible",
    });
    lines.push("  return p != 0;", "}");
  }
  const tagType = language === "c" ? "struct Visible" : "Visible";
  lines.push(`int unshadowed(void) { ${tagType} *p = 0; return p != 0; }`);
  const sources = {
    [header]: "struct Visible { int field; };\n",
    [file]: `${lines.join("\n")}\n`,
    [decoy]: "struct Hidden { int noise; };\n",
  };
  return {
    sources,
    sites,
    headerUse: { file, line: lines.length, token: "Visible" },
    visible: { file: header, line: 1, token: "Visible" },
    decoy: { file: decoy, line: 1, token: "Hidden" },
  };
}
