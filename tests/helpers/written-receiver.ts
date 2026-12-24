import { expect } from "vitest";
import { withBatch3Fixture, type Sources } from "./csharp-java-batch3-fixture.js";
import { coldSnapshot, probeAnswers, requestAt, type Site } from "./warm-builds.js";

/** Check the exact declaration, selector edits and caller of every site, including misses beside a decoy. */
export async function expectWrittenCalls(
  sources: Sources,
  file: string,
  target: Site,
  decoy: Site,
  calls: Record<number, string | null>,
  decoyCalls?: Record<number, string>,
  expectations?: Readonly<{
    target?: boolean;
    decoy?: boolean;
    targetCoverage?: "complete" | "partial";
    decoyCoverage?: "complete" | "partial";
  }>,
): Promise<void> {
  await withBatch3Fixture("cg-written-", sources, async ({ root }) => {
    const snapshot = await coldSnapshot(root);
    for (const mod of snapshot.index.byFile.values()) expect(mod.parseErrorRanges, mod.file).toEqual([]);
    const token = target.token;
    const lines = decoyCalls ? Object.keys({ ...calls, ...decoyCalls }) : Object.keys(calls);
    const uses = lines.map((line) => ({ file, line: Number(line), token }));
    const answers = await probeAnswers(root, snapshot, { uses, declarations: [target, decoy], rename: true });
    const location = async (site: Site) => `${site.file}:${site.line}:${(await requestAt(root, site)).column}`;
    const definition = await location(target);
    const other = await location(decoy);
    const sites = [definition];
    const otherSites = [other];
    const gotos: string[] = [];
    const edges: string[] = [];
    for (const use of uses) {
      const secondary = decoyCalls?.[use.line];
      const caller = secondary ?? calls[use.line];
      const owner = secondary ? decoy : target;
      const destination = secondary ? other : definition;
      gotos.push(caller ? destination : "not_found");
      if (!caller) continue;
      const site = await location(use);
      (secondary ? otherSites : sites).push(site);
      edges.push(`${file}:${caller} -> ${owner.file}:${token} @${site}`);
    }
    expect(answers.gotos).toEqual(gotos);
    expect(answers.calls.filter((edge) => edge.includes(`:${token} @`))).toEqual(edges.sort());
    const safe = !gotos.includes("not_found");
    const coverage = safe ? "complete" : "partial";
    expect(answers.references).toEqual([
      { coverage: expectations?.targetCoverage ?? coverage, sites: sites.sort() },
      { coverage: expectations?.decoyCoverage ?? coverage, sites: otherSites.sort() },
    ]);
    expect(answers.renames).toEqual([
      { safe: expectations?.target ?? safe, sites },
      { safe: expectations?.decoy ?? safe, sites: otherSites },
    ]);
  });
}
