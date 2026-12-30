// The leaf stage registry is imported before the name-policy registry: it must initialize on its own.
import { namedImportStageFor } from "../src/indexer/name-import-stages/index.js";
import { describe, expect, it } from "vitest";
import { genericNamedImportStage } from "../src/indexer/navigation-named-core.js";
import { nameLookupPolicyFor } from "../src/indexer/name-lookup-policies/index.js";
import { SCOPE_NODE_ROWS } from "../src/indexer/scope-nodes.js";
import { LANGUAGE_SUPPORTS } from "../src/languages.js";

describe("named/import stages", () => {
  it("gives the shared name lookup and the direct callers the same stage for every language", () => {
    for (const support of LANGUAGE_SUPPORTS) {
      const policyStage = nameLookupPolicyFor(support.id).namedImports ?? genericNamedImportStage;
      expect(policyStage, support.id).toBe(namedImportStageFor(support.id));
    }
  });

  it("keeps generic arity out of the generic stage", () => {
    const rowsWithArity = Object.entries(SCOPE_NODE_ROWS).filter(([, row]) => row.bindingRules?.typeArgumentArity);
    expect(rowsWithArity.map(([languageId]) => languageId)).toEqual(["csharp"]);
    for (const [languageId] of rowsWithArity) {
      expect(namedImportStageFor(languageId), languageId).not.toBe(genericNamedImportStage);
    }
  });
});
