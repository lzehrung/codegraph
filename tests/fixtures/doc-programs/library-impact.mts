import { analyzeImpactFromDiff, buildProjectIndex } from "@lzehrung/codegraph-core";

const root = process.cwd();
const index = await buildProjectIndex(root);
const report = await analyzeImpactFromDiff(root, index, { provider: "git", base: "HEAD", head: "WORKTREE" });

for (const symbol of report.changedSymbols) {
  for (const call of symbol.callCompatibility ?? []) {
    const { callsiteFile: file, status, expected, actual } = call;
    console.log(
      `${file}:${call.callsiteRange.start.line} ${status}: ${symbol.name} takes ${expected.minArgs}, got ${actual.argCount}`,
    );
  }
}
for (const { file, depth } of report.impacted) {
  console.log(`impacted at depth ${depth}: ${file}`);
}
