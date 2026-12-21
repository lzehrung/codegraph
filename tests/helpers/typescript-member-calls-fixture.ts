import type { Place } from "./csharp-java-batch3-fixture.js";

export const TYPESCRIPT_MEMBER_CALL_SOURCES = {
  "base.ts": "export class Base<T> { mount(value: T): T { return value; } }\n",
  "child.ts": [
    'import { Base } from "./base";',
    'import { Other } from "./decoy";',
    "export interface Ready { ready(): boolean; }",
    "export class Child extends Base<Other> implements Ready { ready(): boolean { return true; } }",
  ].join("\n"),
  "decoy.ts": "export class Other { mount(value: Other): Other { return value; } }\n",
  "contract.ts": "export interface Router<T> { match(value: T): T; }\n",
  "handler.ts": [
    'import type { Router } from "./contract";',
    "export function route<T>(this: Router<T>, value: T): T { return value; }",
    "export const inactive = 0;",
  ].join("\n"),
  "router.ts": [
    'import type { Router } from "./contract";',
    'import { inactive, route } from "./handler";',
    "export class Concrete<T> implements Router<T> {",
    "  match: typeof route<T> = route;",
    "}",
  ].join("\n"),
  "use.ts": [
    'import { Child } from "./child";',
    'import { Other } from "./decoy";',
    'import { Concrete } from "./router";',
    'import type { Router } from "./contract";',
    "export function inherited() { return new Child().mount(new Other()); }",
    "export function decoy() { return new Other().mount(new Other()); }",
    'export function concrete() { return new Concrete<string>().match("field"); }',
    'export function throughInterface(router: Router<string>) { return router.match("interface"); }',
    "const router = new Concrete<string>();",
    'router.match("module");',
    "export function inheritedLocal() {",
    "  const child = new Child();",
    "  return child.mount(new Other());",
    "}",
  ].join("\n"),
};

export const TYPESCRIPT_MEMBER_CALL_CASES = [
  { use: { file: "use.ts", line: 5, token: "mount" }, target: { file: "base.ts", line: 1, token: "mount" } },
  { use: { file: "use.ts", line: 6, token: "mount" }, target: { file: "decoy.ts", line: 1, token: "mount" } },
  { use: { file: "use.ts", line: 7, token: "match" }, target: { file: "router.ts", line: 4, token: "match" } },
  { use: { file: "use.ts", line: 8, token: "match" }, target: { file: "contract.ts", line: 1, token: "match" } },
  { use: { file: "use.ts", line: 10, token: "match" }, target: { file: "router.ts", line: 4, token: "match" } },
  { use: { file: "use.ts", line: 13, token: "mount" }, target: { file: "base.ts", line: 1, token: "mount" } },
] as const satisfies readonly { use: Place; target: Place }[];
