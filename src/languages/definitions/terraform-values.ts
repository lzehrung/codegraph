import { registerLanguage } from "../registry.js";
import { htmlStubLanguage } from "./html-stub.js";

/** Files that give the input variables of a Terraform module their values. Without the Rust engine, every word of them can
 * name one. */
export const TERRAFORM_VALUES_DEF = {
  ...htmlStubLanguage("terraform-values", [".tfvars", ".tfvars.json", "terragrunt.hcl"]),
  rustEngineManifests: "none" as const,
  hasOlderRules: true as const,
  unreadScriptFamily: "terraform",
  unreadScriptSharesNames: true as const,
  // A value can be a password.
  isTextHidden: true as const,
  // A Bloom filter holds `db-password` as two tokens.
  bloomProbeName: (name: string): string => name.slice(name.lastIndexOf("-") + 1),
};

registerLanguage(TERRAFORM_VALUES_DEF);
