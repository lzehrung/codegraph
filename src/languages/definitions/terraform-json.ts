import path from "node:path";
import { fileIdentityKey } from "../../util/paths.js";
import { UNICODE_ESCAPE_BLOOM_TOKEN } from "../../util/bloom-filter.js";
import { registerLanguage } from "../registry.js";
import { htmlStubLanguage } from "./html-stub.js";
import { TERRAFORM_VALUES_DEF } from "./terraform-values.js";

/** Parts of a Terraform module in JSON. Nothing here reads them, so every word of them can be a name of the module. */
export const TERRAFORM_JSON_DEF = {
  ...htmlStubLanguage("terraform-json", [".tf.json"]),
  unreadScriptFamily: "terraform",
  // Tools write these files, with values that can be passwords.
  isTextHidden: true as const,
  bloomProbeName: TERRAFORM_VALUES_DEF.bloomProbeName,
  // Behind an escape can be any letter.
  bloomSourceTokens: (source: string, add: (token: string) => void): void => {
    if (source.includes("\\u")) add(UNICODE_ESCAPE_BLOOM_TOKEN);
  },
  // A module call names variables and outputs of another module. Everything else belongs to its own folder.
  unreadScriptSharesNames: true as const,
  unreadScriptReaches: (file: string, definition: { file: string; kind: string }): boolean =>
    ["output", "variable"].includes(definition.kind) ||
    fileIdentityKey(path.dirname(file)) === fileIdentityKey(path.dirname(definition.file)),
};

registerLanguage(TERRAFORM_JSON_DEF);
