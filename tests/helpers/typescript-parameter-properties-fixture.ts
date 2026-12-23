import type { Place } from "./csharp-java-batch3-fixture.js";

export const PARAMETER_PROPERTY_SOURCES = {
  "repo.ts": [
    "export class Repo {",
    "  save(value: number): number { return value; }",
    "}",
    "export class Decoy {",
    "  save(value: number): number { return -value; }",
    "}",
    "",
  ].join("\n"),
  "host.ts": [
    'import { Decoy, Repo } from "./repo";',
    "export class Host {",
    "  static repo: Decoy = new Decoy();",
    "  constructor(public /* field */ readonly repo: Repo) {",
    "    repo.save(1);",
    "  }",
    "  run(repo: Decoy) { return this.repo.save(2) + repo.save(3); }",
    "  static runStatic() { return this.repo.save(4); }",
    "}",
    "",
  ].join("\n"),
  "child.ts": [
    'import { Host } from "./host";',
    'import { Repo } from "./repo";',
    "export class Child extends Host {",
    "  inherited() { return this.repo.save(5); }",
    "}",
    "const host = new Child(new Repo());",
    "export const result = host.repo.save(6);",
    "",
  ].join("\n"),
  "shadow.ts": [
    'import { Host } from "./host";',
    'import { Decoy } from "./repo";',
    "export class Redeclares extends Host {",
    "  override readonly repo: Decoy = new Decoy();",
    "  own() { return this.repo.save(7); }",
    "}",
    "",
  ].join("\n"),
};

export const PARAMETER_PROPERTY = { file: "host.ts", line: 4, token: "repo" } satisfies Place;
export const PARAMETER_PROPERTY_USES = [
  { file: "host.ts", line: 5, token: "repo" },
  { file: "host.ts", line: 7, token: "repo", nth: 2 },
  { file: "child.ts", line: 4, token: "repo" },
  { file: "child.ts", line: 7, token: "repo" },
] satisfies Place[];

export const REPO_SAVE = { file: "repo.ts", line: 2, token: "save" } satisfies Place;
export const DECOY_SAVE = { file: "repo.ts", line: 5, token: "save" } satisfies Place;
export const PARAMETER_PROPERTY_CALLS = [
  { use: { file: "host.ts", line: 5, token: "save" }, target: REPO_SAVE, caller: "constructor" },
  { use: { file: "host.ts", line: 7, token: "save" }, target: REPO_SAVE, caller: "run" },
  { use: { file: "host.ts", line: 7, token: "save", nth: 2 }, target: DECOY_SAVE, caller: "run" },
  { use: { file: "host.ts", line: 8, token: "save" }, target: DECOY_SAVE, caller: "runStatic" },
  { use: { file: "child.ts", line: 4, token: "save" }, target: REPO_SAVE, caller: "inherited" },
  { use: { file: "child.ts", line: 7, token: "save" }, target: REPO_SAVE, caller: "module" },
  { use: { file: "shadow.ts", line: 5, token: "save" }, target: DECOY_SAVE, caller: "own" },
] as const satisfies readonly { use: Place; target: Place; caller: string }[];

export function parameterPropertyReferenceFixture(extension: "ts" | "tsx", redeclares: boolean) {
  const sources: Record<string, string> = {};
  for (const [file, source] of Object.entries(PARAMETER_PROPERTY_SOURCES)) {
    if (redeclares || file !== "shadow.ts") sources[file.replace(/\.ts$/, `.${extension}`)] = source;
  }
  const typed = `typed.${extension}`;
  sources[typed] = 'import { Host } from "./host";\nexport function read(a: Host) { return a.repo; }\n';
  return {
    sources,
    declaration: { ...PARAMETER_PROPERTY, file: `host.${extension}` },
    uses: [
      ...PARAMETER_PROPERTY_USES.map((site) => ({ ...site, file: site.file.replace(/\.ts$/, `.${extension}`) })),
      { file: typed, line: 2, token: "repo" },
    ],
  };
}

export function parameterPropertyRedeclarationFixture(baseIndexed: boolean, override: boolean) {
  const sources = {
    [baseIndexed ? "parent.ts" : "node_modules/external-parent/index.d.ts"]: baseIndexed
      ? "export class Parent {\n  repo = 1;\n  read() { return this.repo; }\n}\n"
      : "export declare class Parent { repo: number; }\n",
    "child.ts": [
      `import { Parent } from "${baseIndexed ? "./parent" : "external-parent"}";`,
      "export class Child extends Parent {",
      `  constructor(public ${override ? "override " : ""}repo: number) {`,
      "    super();",
      "    if (repo < 0) throw Error();",
      "  }",
      "  readChild() { return this.repo; }",
      "}",
      "",
    ].join("\n"),
  };
  const child = { file: "child.ts", line: 3, token: "repo" };
  const parent = { file: "parent.ts", line: 2, token: "repo" };
  return {
    sources,
    sites: [
      {
        declaration: child,
        uses: [
          { ...child, line: 5 },
          { ...child, line: 7 },
        ],
      },
      ...(baseIndexed ? [{ declaration: parent, uses: [{ ...parent, line: 3 }] }] : []),
    ],
  };
}
