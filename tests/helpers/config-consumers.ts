import path from "node:path";
import { expect } from "vitest";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { buildProjectIndex, type ProjectIndex } from "../../src/index.js";
import { normalizePath } from "../../src/util/paths.js";
import { coldSnapshot, probeAnswers, type ProbeSites, type ProbedAnswers } from "./warm-builds.js";

export function json(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function workSource(value: number): string {
  return `export function work(): number {\n  return ${value};\n}\n`;
}

export const ALIAS_CLIENT =
  'import { work } from "@use/worker";\n\nexport function dispatch(): number {\n  return work();\n}\n';

/**
 * A project whose `@use/worker` alias, set by a TypeScript config, decides which of two declarations of `work` a client
 * reaches. `one/worker.ts` and `two/worker.ts` are the two targets, and `other/decoy.ts` declares `work` as well, for an
 * importer that never touches the alias: whichever way the alias points, that importer stays with its own declaration.
 * `src/client.ts` (`ALIAS_CLIENT`) is left out, so that a test can add it, or give the client another directory.
 */
export const ALIAS_SOURCES: Readonly<Record<string, string>> = {
  "package.json": json({ name: "config-consumers", type: "module" }),
  ".gitignore": "node_modules/\n",
  "one/worker.ts": workSource(1),
  "two/worker.ts": workSource(2),
  "other/decoy.ts": workSource(3),
  "other/client.ts": 'import { work } from "./decoy";\n\nexport function unrelated(): number {\n  return work();\n}\n',
};

/** A config that points `@use/*` at `directory`, from the directory of the config file that holds it. */
export function aliasConfig(baseUrl: string, directory: "one" | "two"): string {
  return json({ compilerOptions: { baseUrl, paths: { "@use/*": [`${directory}/*`] } } });
}

/** Where `@use/worker` goes: one of the two declarations, or nowhere (no config resolves it). */
export type AliasTarget = "one" | "two" | "none";

/** Where the client of the alias fixtures lives, unless a test moves it. */
const ALIAS_CLIENT_FILE = "src/client.ts";

/**
 * The sites that the consumers are asked about: the import and the call in `client` (none for a project without one),
 * and the three declarations of `work`, with rename previews for each.
 */
function aliasProbe(client: string | null): ProbeSites {
  return {
    uses: client
      ? [
          { file: client, line: 1, token: "work" },
          { file: client, line: 4, token: "work" },
        ]
      : [],
    declarations: [
      { file: "one/worker.ts", line: 1, token: "work" },
      { file: "two/worker.ts", line: 1, token: "work" },
      { file: "other/decoy.ts", line: 1, token: "work" },
    ],
    rename: true,
  };
}

/**
 * What every consumer answers about `client` and the three declarations when the alias goes to `target`:
 * go-to-definition from both client sites, the reference sites and coverage of each declaration, the detailed call
 * edges, and the sites each rename edits. The decoy keeps its own importer in every case, and the declaration that the
 * alias does not reach keeps only itself. A project without a client (`null`) has no client site and no client call.
 */
export function aliasAnswers(target: AliasTarget, client: string | null = ALIAS_CLIENT_FILE): ProbedAnswers {
  const clientSites = client ? [`${client}:1:10`, `${client}:4:10`] : [];
  const declarationSites = (directory: "one" | "two"): string[] => {
    const own = `${directory}/worker.ts:1:17`;
    return (target === directory ? [...clientSites, own] : [own]).sort();
  };
  const decoySites = ["other/client.ts:1:10", "other/client.ts:4:10", "other/decoy.ts:1:17"];
  const reached = target === "none" ? "not_found" : `${target}/worker.ts:1:17`;
  const calls = ["other/client.ts:unrelated -> other/decoy.ts:work @other/client.ts:4:10"];
  if (client && target !== "none") calls.push(`${client}:dispatch -> ${target}/worker.ts:work @${client}:4:10`);
  const sitesOf = [declarationSites("one"), declarationSites("two"), decoySites];
  return {
    gotos: client ? [reached, reached] : [],
    references: sitesOf.map((sites) => ({ coverage: "complete", sites })),
    calls: calls.sort(),
    renames: sitesOf.map((sites) => ({ safe: true, sites })),
  };
}

export type AliasCheck = {
  /** The project-relative path of the client, or `null` for a project without one. `src/client.ts` unless given. */
  client?: string | null;
  /** Names the step in a failure. */
  label?: string;
};

/**
 * Holds `snapshot` to the answers for `target` and to a cold build of the same tree: the exact answers say what a
 * correct index gives, and the cold build says that the snapshot gives what an index built from nothing gives.
 */
export async function expectAliasAnswers(
  root: string,
  snapshot: AgentProjectSnapshot,
  target: AliasTarget,
  { client = ALIAS_CLIENT_FILE, label }: AliasCheck = {},
): Promise<void> {
  const probe = aliasProbe(client);
  const answers = await probeAnswers(root, snapshot, probe);
  expect(answers, label).toEqual(aliasAnswers(target, client));
  expect(answers, label).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
}

/** How the configs an index read relate to the configs a cold build of the same tree reads. */
export type ReadSetRelation = "equal" | "contains";

/** The config files that `index`'s resolution read, as sorted project-relative paths, with the signature of that read set. */
function readSetOf(root: string, index: ProjectIndex): { files: string[]; signature: string | undefined } {
  const inputs = index.resolverConfigInputs;
  const files = (inputs?.readFiles ?? []).map((file) => normalizePath(path.relative(root, file))).sort();
  return { files, signature: inputs?.signature };
}

/**
 * Holds the configs that `index` read to those of a cold build of the tree as it is: the same files and signature
 * (`equal`), or at least every config the cold build reads (`contains`). An update that takes the last source from below
 * a config keeps that config among the ones it read, which costs a refresh at worst; one that misses a config the cold
 * build reads would answer from a stale config, so `contains` is the least that every step owes. `step` names the step
 * in a failure.
 */
export async function expectReadSet(
  root: string,
  index: ProjectIndex,
  relation: ReadSetRelation,
  step: string,
): Promise<void> {
  const expected = readSetOf(root, await buildProjectIndex(root, { threads: 1, logLevel: "silent", cache: "memory" }));
  const actual = readSetOf(root, index);
  if (relation === "equal") {
    expect(actual.files, step).toEqual(expected.files);
    expect(actual.signature, step).toBe(expected.signature);
  } else {
    expect(actual.files, step).toEqual(expect.arrayContaining(expected.files));
  }
}
