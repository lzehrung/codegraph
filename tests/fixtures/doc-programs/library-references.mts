import { buildProjectIndex, findReferencesById, resolveSymbolTarget } from "@lzehrung/codegraph-core";

const index = await buildProjectIndex(process.cwd());
const target = resolveSymbolTarget(index, "src/pricing.ts::priceWithTax");
if (target.status !== "exact") throw new Error(`Cannot pick one declaration: ${target.status}`);

const references = await findReferencesById(index, target.target.handle);
if (references.status !== "ok") throw new Error(references.reason);

console.log(`indexed ${index.byFile.size} files with ${index.graph.edges.length} import edges`);
console.log(`handle: ${target.target.handle}`);
console.log(`coverage: ${references.referenceCoverage.state}`);
for (const { file, range, via } of references.references) {
  const role = via?.importBinding ? ` (${via.importBinding} binding)` : "";
  console.log(`${file}:${range.start.line}:${range.start.column}${role}`);
}
