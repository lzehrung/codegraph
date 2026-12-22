import path from "node:path";

// Language suite, call-form runner, benchmark family (if different), and additional exact path tokens.
export const languages = [
  ["adoc", null],
  ["astro", null],
  ["c", "c", "c-cpp", "c-family"],
  ["cpp", "cpp", "c-cpp", "c-family"],
  ["csharp", "csharp", "dotnet"],
  ["css", null],
  ["go", "go"],
  ["hbs", null],
  ["html", null],
  ["java", "java", "jvm", "jvm"],
  ["javascript", "js", "ecmascript", "js-family", "ecmascript"],
  ["kotlin", "kotlin", "jvm", "jvm"],
  ["less", null],
  ["markdown", null],
  ["mdx", null],
  ["php", "php"],
  ["python", "python"],
  ["rst", null],
  ["ruby", "ruby"],
  ["rust", "rust"],
  ["scss", null],
  ["sql", null],
  ["svelte", null],
  ["swift", "swift"],
  ["terraform", null],
  ["tsx", "tsx", "ecmascript", "js-family", "ecmascript"],
  ["typescript", "ts", "ecmascript", "js-family", "ecmascript"],
  ["vue", null],
  ["zig", "zig"],
].map(([language, matrix, family = language, ...aliases]) => {
  const tokens = [language, matrix, ...aliases].filter(Boolean).join("|");
  return {
    language,
    matrix,
    family,
    matches: new RegExp(`(?:^|[/_.-])(?:${tokens})(?=$|[/_.-])`),
    // A top-level suite named for the language or an alias: tests/<token>.test.ts or tests/<token>-*.test.ts.
    suite: new RegExp(`^tests/(?:${tokens})(?:-[^/]*)?\\.test\\.ts$`),
  };
});

export function* languageEntriesForPath(file) {
  const stem = file.slice(0, file.length - path.posix.extname(file).length);
  for (const entry of languages) if (entry.matches.test(stem)) yield entry;
}
