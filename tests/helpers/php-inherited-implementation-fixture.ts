import { expect } from "vitest";
import type { ProjectIndex } from "../../src/indexer/types.js";
import {
  phpGotoAnswer,
  phpReferencesAnswer,
  phpRenameAnswer,
  type PhpReferencesAnswer,
  type PhpRenameAnswer,
  type PhpScopeSite,
} from "./php-composer-scope-fixture.js";
import { byEngine } from "./engine.js";

/**
 * `Child` takes `m` from `Base` and implements `I`, which declares `m` too. Goto follows the class chain, but a rename of
 * either method alone leaves `Child` without an implementation of `I::m`. The Rust engine renames both, and the older rules
 * keep partial references, naming `Child`, and an unsafe rename. `Decoy::m` belongs to no interface, and `Own` declares `J::m` itself, so the implementation
 * lookup links it: both keep complete references and a safe rename. Each variant calls the inherited method through
 * another receiver.
 */
export type PhpInheritedImplementationVariant = Readonly<{
  receiver: string;
  child: string;
  use: string;
  site: PhpScopeSite;
}>;

export const PHP_INHERITED_IMPLEMENTATION_VARIANTS: readonly PhpInheritedImplementationVariant[] = [
  {
    receiver: "a typed parameter",
    child: "<?php\nnamespace App;\nclass Child extends Base implements I\n{\n}\n",
    use: "function f(Child $c): int { return $c->m(); }",
    site: { file: "Use.php", line: 3, token: "m(" },
  },
  {
    receiver: "`$this`",
    child:
      "<?php\nnamespace App;\nclass Child extends Base implements I\n{\n    public function run(): int { return $this->m(); }\n}\n",
    use: "function f(Child $c): int { return $c->run(); }",
    site: { file: "Child.php", line: 5, token: "m(" },
  },
];

/** A file declaring `owner` with one method `m`, on line 5, whose declaration ends with `body`. */
const method = (owner: string, body: string): string =>
  `<?php\nnamespace App;\n${owner}\n{\n    public function m(): int${body}\n}\n`;

export function phpInheritedImplementationSources(variant: PhpInheritedImplementationVariant): Record<string, string> {
  return {
    "I.php": method("interface I", ";"),
    "J.php": method("interface J", ";"),
    "Base.php": method("class Base", " { return 1; }"),
    "Own.php": method("class Own implements J", " { return 2; }"),
    "Decoy.php": method("class Decoy", " { return 3; }"),
    "Child.php": variant.child,
    "Use.php": [
      "<?php",
      "namespace App;",
      variant.use,
      "function g(I $i): int { return $i->m(); }",
      "function d(Decoy $d): int { return $d->m(); }",
      "function h(J $j): int { return $j->m(); }",
      "",
    ].join("\n"),
  };
}

const inheritedSite = (variant: PhpInheritedImplementationVariant): string =>
  `${variant.site.file}:${variant.site.line}`;

export async function expectPhpInheritedImplementationGoto(
  index: ProjectIndex,
  root: string,
  variant: PhpInheritedImplementationVariant,
): Promise<void> {
  const project = { root, sources: phpInheritedImplementationSources(variant) };
  const answers: Record<string, string> = {};
  for (const site of [
    variant.site,
    { file: "Use.php", line: 4, token: "m(" },
    { file: "Use.php", line: 5, token: "m(" },
    { file: "Use.php", line: 6, token: "m(" },
  ]) {
    answers[`${site.file}:${site.line}`] = await phpGotoAnswer(index, project, site);
  }
  expect(answers).toEqual({
    [inheritedSite(variant)]: "Base.php:5",
    "Use.php:4": "I.php:5",
    "Use.php:5": "Decoy.php:5",
    "Use.php:6": "J.php:5",
  });
}

export async function expectPhpInheritedImplementationReferences(
  index: ProjectIndex,
  root: string,
  variant: PhpInheritedImplementationVariant,
): Promise<void> {
  const project = { root, sources: phpInheritedImplementationSources(variant) };
  const references = async (file: string): Promise<PhpReferencesAnswer> =>
    await phpReferencesAnswer(index, project, { file, line: 5, token: "m(" });
  const complete = (sites: string[]): PhpReferencesAnswer => ({ state: "complete", reasons: [], affected: [], sites });
  const inherited = (sites: string[]): PhpReferencesAnswer =>
    byEngine(
      "a PHP method that a base gives to an interface",
      { state: "partial", reasons: ["strategy_unavailable"], affected: ["Child.php"], sites },
      complete(sites),
    );
  expect(await references("I.php")).toEqual(inherited(["I.php:5", "Use.php:4"]));
  expect(await references("Base.php")).toEqual(inherited(["Base.php:5", inheritedSite(variant)]));
  expect(await references("Decoy.php")).toEqual(complete(["Decoy.php:5", "Use.php:5"]));
  expect(await references("J.php")).toEqual(complete(["J.php:5", "Use.php:6"]));
}

export async function expectPhpInheritedImplementationRenames(
  root: string,
  variant: PhpInheritedImplementationVariant,
): Promise<void> {
  const rename = async (file: string): Promise<PhpRenameAnswer> =>
    await phpRenameAnswer(root, { file, line: 5, name: "m" }, "n");
  const unsafe = ["unresolved_reference: Reference coverage is partial (strategy_unavailable)."];
  const alone = (edits: string[]): PhpRenameAnswer => ({ safe: false, edits, unsafe });
  // `Child` has to keep a method of the interface, so both take the new name, with every call of either.
  const edits = ["Base.php:5", "I.php:5", "Use.php:4", inheritedSite(variant)].sort();
  const together: PhpRenameAnswer = { safe: true, edits, unsafe: [] };
  expect(await rename("I.php")).toEqual(
    byEngine("a PHP method that a base gives to an interface", alone(["I.php:5", "Use.php:4"]), together),
  );
  expect(await rename("Base.php")).toEqual(
    byEngine("a PHP method that a base gives to an interface", alone(["Base.php:5", inheritedSite(variant)]), together),
  );
  expect(await rename("Decoy.php")).toEqual({ safe: true, edits: ["Decoy.php:5", "Use.php:5"], unsafe: [] });
  expect(await rename("J.php")).toEqual({ safe: true, edits: ["J.php:5", "Own.php:5", "Use.php:6"], unsafe: [] });
}
