// The leaf stage registry is imported before the name-policy registry: it must initialize on its own.
import { namedImportStageFor } from "../src/indexer/name-import-stages/index.js";
import { describe, expect, it } from "vitest";
import { genericNamedImportStage } from "../src/indexer/navigation-named-core.js";
import { nameLookupPolicyFor } from "../src/indexer/name-lookup-policies/index.js";
import { LANGUAGE_SUPPORTS } from "../src/languages.js";

describe("named/import stages", () => {
  it("gives the shared name lookup and the direct callers the same stage for every language", () => {
    for (const support of LANGUAGE_SUPPORTS) {
      const policyStage = nameLookupPolicyFor(support.id).namedImports ?? genericNamedImportStage;
      expect(policyStage, support.id).toBe(namedImportStageFor(support.id));
    }
  });
});
