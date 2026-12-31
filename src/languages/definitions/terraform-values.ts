import { registerLanguage } from "../registry.js";
import { htmlStubLanguage } from "./html-stub.js";

const SET_NAME = /^[\s{]*"?[_\p{ID_Start}][\p{ID_Continue}-]*"?\s*[=:][ \t]/u;

/** Files that give the input variables of a Terraform module their values. Every word of them can name one. */
export const TERRAFORM_VALUES_DEF = {
  ...htmlStubLanguage("terraform-values", [".tfvars", ".tfvars.json", "terragrunt.hcl"]),
  unreadScriptFamily: "terraform",
  // A value can be a password. Search finds the file by the names that it sets.
  searchedText: (source: string): string =>
    source
      .split("\n")
      .map((line) => SET_NAME.exec(line)?.[0] ?? "")
      .join("\n"),
};

registerLanguage(TERRAFORM_VALUES_DEF);
