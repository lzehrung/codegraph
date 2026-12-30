/**
 * The Rust engine beside the compiler, on the small programs that the other tests of C# are made of. Those tests also state
 * what the TypeScript engine leaves open. Here only the language counts.
 */
import { describe, expect, it } from "vitest";
import { readPrograms } from "../../../scripts/accuracy/csharp/programs.mjs";
import { usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import type { EngineGeneration } from "../../../src/engine/contracts.js";
import { loadBinding } from "../../../src/native/runtime.js";

type Place = readonly number[];
type Site = { at: Place; name: string; role: string; targets: Place[]; alternates: Place[]; unknown?: boolean };
type Declaration = { at: Place; optional?: Place[]; dropped?: Place[] };
type Program = { files: string[]; texts: string[]; sites: Site[]; declarations: Declaration[] };

const PROGRAMS: Program[] = readPrograms();
const [FILE_WORDS, DECLARATION_WORDS, SITE_WORDS] = [4, 14, 11];
const FOUND = 0;
/** From this `how` on, the engine only says what a name most likely means. */
const LIKELY = 4;
const key = (place: Place): string => place.join(":");

/** One program in the engine, whose answers name files by their place in the program. */
class Asked {
  private readonly generation: EngineGeneration;
  private readonly numbers = new Map<number, number>();
  private readonly places = new Map<string, string>();
  private readonly declared = new Map<string, number>();

  constructor({ files, texts }: Program) {
    const state = loadBinding();
    if (!state.loaded || !state.binding.EngineGeneration) throw new Error("The addon is not built");
    const listed = files.map((file) => ({ path: `C:/p/${file}`, language: "csharp", signature: "1" }));
    const update = state.binding.EngineGeneration.empty("C:/p", true).update(listed);
    const read = Array.from(update.stale(), (at) => texts[at]!);
    const yes = read.map(() => true);
    this.generation = update.finish(
      read,
      read.map(() => undefined),
      yes,
      yes,
      [],
      1,
    );
    const paths = new Map(listed.map(({ path }, at) => [path, at]));
    for (const number of this.generation.files()) this.numbers.set(paths.get(this.generation.path(number))!, number);
    const { files: heads, decls } = this.generation.declarations(Uint32Array.from(this.numbers.values()));
    let row = 0;
    for (let head = 0; head < heads.length; head += FILE_WORDS) {
      for (let left = heads[head + 1]!; left; left -= 1, row += DECLARATION_WORDS) {
        const place = key([this.fileOf(heads[head]!), decls[row + 4]!, decls[row + 5]!]);
        this.places.set(key([heads[head]!, decls[row]!]), place);
        if (!this.declared.has(place)) this.declared.set(place, decls[row]!);
      }
    }
  }

  private fileOf(number: number): number {
    return [...this.numbers].find(([, own]) => own === number)![0];
  }

  /** The place of the declaration that a name leads to, and whether that is only likely. */
  definition([file, line, column]: Place): { place?: string; isLikely: boolean } {
    const { kind, file: found, decl, how } = this.generation.definition(this.numbers.get(file!)!, line!, column!);
    const place = kind === FOUND ? this.places.get(key([found, decl])) : undefined;
    return { ...(place ? { place } : {}), isLikely: how >= LIKELY };
  }

  /** The uses of the declaration at a place, if the engine says that these are all. */
  completeList(at: Place): Set<string> | undefined {
    const decl = this.declared.get(key(at));
    if (decl === undefined) return undefined;
    const { complete, sites } = this.generation.references(this.numbers.get(at[0]!)!, decl);
    if (!complete) return undefined;
    const uses = new Set<string>();
    for (let site = 0; site < sites.length; site += SITE_WORDS) {
      uses.add(key([this.fileOf(sites[site]!), sites[site + 1]!, sites[site + 2]!]));
    }
    return uses;
  }
}

const shown = ({ files, texts }: Program, [file, line, column]: Place): string => {
  const text = texts[file!]!.split("\n")[line! - 1]!;
  return `${files[file!]}:${line}:${column} ${text.slice(0, column! - 1)}|${text.slice(column! - 1)}`;
};

/** What stands at a place, up to the end of the word. */
const wordAt = ({ texts }: Program, [file, line, column]: Place): string => {
  return /^@?\w*/u.exec(texts[file!]!.split("\n")[line! - 1]!.slice(column! - 1))![0];
};

describe("C# programs of a few lines", () => {
  it("lead each name to what the compiler binds it to, or say that nobody knows", () => {
    const wrong: string[] = [];
    let [known, open, likely, unlucky] = [0, 0, 0, 0];
    for (const program of PROGRAMS) {
      const asked = new Asked(program);
      for (const site of program.sites) {
        const { at, role, targets, alternates } = site;
        if (role === "implicit" || site.unknown) continue;
        const { place: found, isLikely } = asked.definition(at);
        const right = [...targets, ...alternates].map(key);
        if (found && isLikely) likely += 1;
        if (found && right.includes(found)) {
          if (!isLikely) known += 1;
        } else if (found) {
          // Nobody ranks the overloads that are left, so another method of the same name can be the one that runs.
          const opened = found.split(":").map(Number);
          const isOverload = [...targets, ...alternates].some(
            (target) => target[0] === opened[0] && wordAt(program, target) === wordAt(program, opened),
          );
          if (isLikely && isOverload) unlucky += 1;
          else wrong.push(shown(program, at));
        } else if (right.length) open += 1;
      }
    }
    expect(wrong).toEqual([]);
    expect(known).toBeGreaterThan(10_000);
    // Most of these stand beside `from _ in` and `[.. var rest]`, which the grammar cannot read.
    expect(open / known).toBeLessThan(0.015);
    expect(unlucky / likely).toBeLessThan(0.5);
  });

  it("have no list that is called complete and lacks a use, or holds one of something else", () => {
    const wrong: string[] = [];
    let complete = 0;
    for (const program of PROGRAMS) {
      const asked = new Asked(program);
      const sites = new Map(program.sites.map((site) => [key(site.at), site]));
      const isUse = (place: string): boolean => sites.get(place)?.role !== "decl";
      const uses: Map<string, Place[]> = usesByDeclaration(program.sites.filter(({ role }) => role !== "implicit"));
      for (const { at, optional = [], dropped = [] } of program.declarations) {
        const list = asked.completeList(at);
        if (!list) continue;
        complete += 1;
        const allowed = new Set([...optional, ...dropped].map(key));
        const wanted = new Set((uses.get(key(at)) ?? []).map(key).filter((use) => isUse(use) && !allowed.has(use)));
        const isExtra = (use: string): boolean => {
          const site = sites.get(use);
          return !!site && !site.unknown && isUse(use) && !wanted.has(use) && !allowed.has(use);
        };
        const lacks = [...wanted].some((use) => !list.has(use));
        if (lacks || [...list].some(isExtra)) wrong.push(shown(program, at));
      }
    }
    expect(wrong).toEqual([]);
    expect(complete).toBeGreaterThan(8_000);
  });
});
