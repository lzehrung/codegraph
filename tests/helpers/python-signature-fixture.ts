import { expect } from "vitest";
import type { ProjectIndex } from "../../src/index.js";
import {
  expectGoto,
  expectReferences,
  type Batch3Fixture,
  type Place,
  type Target,
} from "./csharp-java-batch3-fixture.js";
import { markedSource } from "./marked-source.js";
import { placeKeys } from "./rename-edits.js";
import { probeAnswers, snapshotOf, type ProbedAnswers } from "./warm-builds.js";

const REPO = markedSource("repo.py", [
  "class Repo:  # declaration",
  "    @staticmethod",
  "    def save(): return 1",
  "",
]);
const DATE = markedSource("dates.py", ["class date: pass  # declaration", ""]);
const SIGNATURES = markedSource("signatures.py", [
  "from repo import Repo  # import",
  "from dates import date  # import date",
  "__all__ = []",
  "class T: pass",
  "def a(r: Repo): return Repo.save()  # static",
  'def b(r: "Repo", *args: Repo, **kw: Repo): return Repo()  # variadic',
  "def c(r: Repo = None): return Repo()  # default",
  "def d(r: list[Repo]): return Repo()  # generic type",
  "def e(r: T.Repo): return Repo()  # qualified",
  "def g(Repo): return Repo()  # untyped shadow",
  "async def h(r: Repo | None, *, k: Repo): return Repo()  # async",
  "def i(r): return Repo()  # untyped control",
  "class K:",
  "    def m(self, r: Repo) -> Repo: return Repo()  # ordinary method",
  "z = lambda r: Repo()  # lambda",
  "def n(Repo: Repo, /): return Repo  # shadow plain",
  "def o(Repo: Repo = None, /): return Repo  # shadow typed default",
  "class L:",
  "    Repo = 1  # class attribute",
  "    def p(self, Repo: Repo = Repo) -> Repo: return Repo  # method shadow",
  "    def q(self, r: Repo): return Repo()  # method body control",
  "def next(date: date) -> date: return date  # date collision",
  "def generic[Repo](value: Repo | None = Repo) -> Repo | None: return value  # type parameter",
  "def enclosing(Repo):  # outer parameter",
  "    def inner(Repo: Repo) -> Repo: return Repo  # inner parameter",
  "    return inner",
  "T = 1  # type decoy",
  "class Box[T]:",
  "    def get(self, value: T) -> T: return value  # class type parameter",
  "class Container[Repo]:",
  "    def get(self, value: Repo | None) -> Repo: return value  # imported type parameter",
  "def outer[T]():",
  "    def get(value: T) -> list[T]: return [value]  # enclosing function type parameter",
  "    return get",
  "from typing import overload",
  "def decorate(fn): return fn",
  "@decorate",
  "def decorated(value: Repo) -> list[Repo]: return [value]  # decorated annotation",
  "@overload",
  "def overloaded(value: Repo) -> Repo: ...  # overload annotation",
  "def overloaded(value): return value",
  "",
]);

export const PYTHON_SIGNATURE_SOURCES = {
  [SIGNATURES.name]: SIGNATURES.text,
  [REPO.name]: REPO.text,
  [DATE.name]: DATE.text,
  "decoy.py": "class Repo:\n    def save(self): return -1\nclass date: pass\n",
};
const repoDecl = REPO.at("Repo", "# declaration");
const dateDecl = DATE.at("date", "# declaration");
const repoUses = [
  ...["# static", "# default", "# generic type"].flatMap((marker) =>
    [1, 2].map((nth) => SIGNATURES.at("Repo", marker, nth)),
  ),
  // The first one is a string, which an annotation reads like a name.
  ...[1, 2, 3, 4].map((nth) => SIGNATURES.at("Repo", "# variadic", nth)),
  ...[1, 2, 3].flatMap((nth) => [
    SIGNATURES.at("Repo", "# async", nth),
    SIGNATURES.at("Repo", "# ordinary method", nth),
  ]),
  SIGNATURES.at("Repo", "# qualified", 2),
  SIGNATURES.at("Repo", "# untyped control"),
  SIGNATURES.at("Repo", "# method body control", 2),
  SIGNATURES.at("Repo", "# lambda"),
  SIGNATURES.at("Repo", "# shadow plain", 2),
  SIGNATURES.at("Repo", "# shadow typed default", 2),
  SIGNATURES.at("Repo", "# type parameter", 3),
  ...["# decorated annotation", "# overload annotation"].flatMap((marker) =>
    [1, 2].map((nth) => SIGNATURES.at("Repo", marker, nth)),
  ),
];
const dateUses = [2, 3].map((nth) => SIGNATURES.at("date", "# date collision", nth));
const dateParameter = SIGNATURES.at("date", "# date collision");
const dateBody = SIGNATURES.at("date", "# date collision", 4);
const shadowed = [
  ...["# untyped shadow", "# shadow plain", "# shadow typed default"].map((marker) => ({
    declaration: SIGNATURES.at("Repo", marker),
    body: SIGNATURES.at("Repo", marker, marker === "# untyped shadow" ? 2 : 3),
  })),
  { declaration: dateParameter, body: dateBody },
  { declaration: SIGNATURES.at("Repo", "# method shadow"), body: SIGNATURES.at("Repo", "# method shadow", 5) },
  { declaration: SIGNATURES.at("Repo", "# inner parameter"), body: SIGNATURES.at("Repo", "# inner parameter", 4) },
];
const repoReferences = [repoDecl, SIGNATURES.at("Repo", "# import"), ...repoUses];
const dateReferences = [dateDecl, SIGNATURES.at("date", "# import date"), ...dateUses];
const typeDecoy = SIGNATURES.at("T", "# type decoy");
const gotoCases: Array<readonly [Place, Target]> = [
  ...repoUses.map((use) => [use, repoDecl] as const),
  ...dateUses.map((use) => [use, dateDecl] as const),
  ...shadowed.map(({ declaration, body }) => [body, declaration] as const),
  ...[2, 3, 4].map(
    (nth) => [SIGNATURES.at("Repo", "# method shadow", nth), SIGNATURES.at("Repo", "# class attribute")] as const,
  ),
  [SIGNATURES.at("Repo", "# method body control"), SIGNATURES.at("Repo", "# class attribute")],
  ...[2, 3].map(
    (nth) => [SIGNATURES.at("Repo", "# inner parameter", nth), SIGNATURES.at("Repo", "# outer parameter")] as const,
  ),
  ...[2, 4].map(
    (nth) => [SIGNATURES.at("Repo", "# type parameter", nth), SIGNATURES.at("Repo", "# type parameter")] as const,
  ),
  ...[1, 2].flatMap((nth) => [
    [SIGNATURES.at("T", "# class type parameter", nth), SIGNATURES.at("T", "class Box[")] as const,
    [SIGNATURES.at("T", "# enclosing function type parameter", nth), SIGNATURES.at("T", "def outer[")] as const,
    [SIGNATURES.at("Repo", "# imported type parameter", nth), SIGNATURES.at("Repo", "class Container[")] as const,
  ]),
  [SIGNATURES.at("Repo", "# qualified"), "not_found"],
  [SIGNATURES.at("save", "# static"), REPO.at("save", "def save")],
];

export async function expectPythonSignatureGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const [site, target] of gotoCases) await expectGoto(fixture, index, site, target);
}

export async function expectPythonSignatureReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  await expectReferences(fixture, index, repoDecl, repoReferences, "complete");
  await expectReferences(fixture, index, dateDecl, dateReferences, "complete");
  await expectReferences(fixture, index, typeDecoy, [typeDecoy], "complete");
  for (const { declaration, body } of shadowed) {
    await expectReferences(fixture, index, declaration, [declaration, body], "complete");
  }
}

export async function pythonSignatureAnswers(
  root: string,
  index: ProjectIndex,
  repoLine: number | null = 1,
): Promise<ProbedAnswers> {
  return probeAnswers(root, await snapshotOf(root, index), {
    uses: [
      SIGNATURES.site("Repo", "# static"),
      SIGNATURES.site("save", "# static"),
      SIGNATURES.site("date", "# date collision", 3),
      SIGNATURES.site("T", "# class type parameter"),
      SIGNATURES.site("Repo", "# imported type parameter"),
    ],
    declarations: [
      ...(repoLine === null ? [] : [{ file: REPO.name, token: "Repo", line: repoLine }]),
      DATE.site("date", "# declaration"),
      SIGNATURES.site("T", "# type decoy"),
    ],
    rename: true,
  });
}

export async function expectPythonSignatureRenameAndCalls(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const answers = await pythonSignatureAnswers(fixture.root, index);
  expect(answers.renames).toEqual([
    { safe: true, sites: placeKeys(fixture.sources, repoReferences) },
    { safe: true, sites: placeKeys(fixture.sources, dateReferences) },
    { safe: true, sites: placeKeys(fixture.sources, [typeDecoy]) },
  ]);
  expect(answers.calls.filter((edge) => edge.startsWith("signatures.py:a ->"))).toEqual([
    `signatures.py:a -> repo.py:save @${placeKeys(fixture.sources, [SIGNATURES.at("save", "# static")])[0]}`,
  ]);
}
