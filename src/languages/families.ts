/** Languages whose files can name each other's declarations, by the name of their family. */
const LANGUAGE_FAMILIES: Readonly<Record<string, string>> = {
  ts: "js",
  tsx: "js",
  js: "js",
  vue: "js",
  svelte: "js",
  python: "python",
  java: "jvm",
  kotlin: "jvm",
  csharp: "csharp",
  go: "go",
  rust: "rust",
  c: "cfamily",
  cpp: "cfamily",
  ruby: "ruby",
  terraform: "terraform",
  "terraform-values": "terraform",
  php: "php",
  swift: "swift",
  zig: "zig",
  css: "scss",
  less: "scss",
};

/** The family of the language `languageId`, or the id itself when it has none. */
export function dependencyFamilyOfLanguage(languageId: string): string {
  return LANGUAGE_FAMILIES[languageId] ?? languageId;
}
