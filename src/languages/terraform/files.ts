import path from "node:path";

/** Terraform skips dotfiles, editor backups, and autosaves even in a module it loads. */
export function isTerraformIgnoredBasename(name: string): boolean {
  return name.startsWith(".") || name.endsWith("~") || (name.startsWith("#") && name.endsWith("#"));
}

/** A discovered path ending in `.tf` that Terraform would not load. */
export function isIgnoredTerraformFile(file: string): boolean {
  return /\.tf$/iu.test(file) && isTerraformIgnoredBasename(path.basename(file));
}
