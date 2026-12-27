import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { contradictions, markedDeclarations, markersOf } from "../../../scripts/accuracy/python/markers.mjs";
import { ANSWERS, projects, renamed } from "../../../scripts/accuracy/python/projects.mjs";
import { decodeAnswers, usesByDeclaration } from "../../../scripts/accuracy/shared/answers.mjs";
import { inputDigest } from "../../../scripts/accuracy/shared/projects.mjs";
import { positionKey } from "../../../scripts/accuracy/shared/scorer.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";

type Position = number[];
type Site = { at: Position; name: string; role: string; targets: Position[]; alternates: Position[]; reason?: string };
type Edit = { start: Position; end: Position; before: string; after: string };

const manifest = JSON.parse(readFileSync(path.join(ANSWERS, "manifest.json"), "utf8"));
const cases = new Map(
  projects()
    .filter((project) => project.dir.startsWith("tests/accuracy/python/cases/"))
    .map((project) => [path.basename(project.dir), project]),
);

function load(name: string) {
  const { id, root, files } = cases.get(name)!;
  const data = decodeAnswers(gunzipSync(readFileSync(path.join(ANSWERS, `${id}.json.gz`))).toString("utf8"));
  const texts = new Map<string, string>(
    files.map((file: string) => [file, readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n")]),
  );
  return { id, root, files, data, texts };
}

/** The answers of one case, with its marked declarations and the names on a line that has a snippet. */
function open(name: string) {
  const { data, texts } = load(name);
  const declared: Map<string, Position> = markedDeclarations(data, markersOf(data.files, texts));
  const sites = (file: string, snippet: string, token: string): Site[] => {
    const line = texts
      .get(file)!
      .split("\n")
      .findIndex((text) => text.includes(snippet));
    if (line < 0) throw new Error(`No line with ${snippet} in ${file}.`);
    const index = data.files.indexOf(file);
    return data.sites.filter((s: Site) => s.at[0] === index && s.at[1] === line + 1 && s.name === token);
  };
  return { data, sites, at: (id: string) => declared.get(id)! };
}

const edit = (start: Position, before: string, after: string): Edit => ({
  start,
  end: [start[0], start[1], start[2] + before.length],
  before,
  after,
});

describe("Python answers", () => {
  it.each([...cases.keys()])("say what the comments in %s say", (name) => {
    const { id, root, files, data, texts } = load(name);
    const set = manifest.sets.find((entry: { id: string }) => entry.id === id);
    expect(inputDigest(root, files), "regenerate the answers").toBe(set.inputSha256);
    const { failures, checked } = contradictions(data, texts);
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(4);
  });

  it("keeps a module apart from the name that its file declares first", () => {
    const { data, sites, at } = open("relative-imports");
    const [config] = sites("main.py", "from tool import config", "config");
    expect(config.targets).toEqual([at("config-version")]);
    const uses = usesByDeclaration(data.sites).get(positionKey(at("config-version")));
    expect(uses).toContainEqual(sites("tool/config.py", "return VERSION", "VERSION")[0].at);
    expect(uses).not.toContainEqual(config.at);
  });

  it("gives a reason for each name without a declaration, and marks what nobody can know", () => {
    const keywords = open("keyword-arguments");
    const reason = (snippet: string, token: string) => keywords.sites("main.py", snippet, token)[0].reason;
    expect(reason("thickness=width", "thickness")).toBe("kwargs");
    expect(reason("textwrap.shorten", "width")).toBe("outside-keyword");
    expect(reason("textwrap.shorten", "print")).toBe("builtin");
    const [loose] = open("super-chain").sites("bases.py", "self.greet().upper()", "greet");
    expect(loose).toMatchObject({ targets: [], reason: "no-member", unknown: true });
  });

  it("links the names that one rename has to change, and those that none may change", () => {
    const record = ({ data, at }: ReturnType<typeof open>, id: string) =>
      data.declarations.find((d: { at: Position }) => positionKey(d.at) === positionKey(at(id)));
    const chain = open("super-chain");
    const overridden = [chain.at("middle-greet"), chain.at("base-greet")];
    expect(record(chain, "leaf-greet").optional).toEqual(expect.arrayContaining(overridden));
    expect(record(chain, "base-init").rename).toBe("external");
    const slots = open("slots");
    expect(record(slots, "width").renameAdded).toEqual([[[0, 2, 19], "", ""]]);
    expect(record(slots, "border").renameAdded).toEqual([[[0, 2, 28], "", ""]]);
  });
});

describe("Python answer scorer", () => {
  it("accepts another write of a variable, but not a definition that no call can reach", async () => {
    const { data, sites, at } = open("rebinding");
    const [call] = sites("codec.py", "decode(encode(value))", "decode");
    const [early] = sites("codec.py", "for text in texts", "decode");
    const [printed] = sites("main.py", "print(size)  #", "size");
    const answers = new Map([
      [positionKey(call.at), at("old-decode")],
      [positionKey(early.at), at("old-decode")],
      [positionKey(printed.at), at("size")],
    ]);
    const probe = {
      definition: (p: Position) => answers.get(positionKey(p)) ?? null,
      references: () => null,
      rename: () => null,
    };
    const score = await scoreView(data, probe, () => ({ verdict: "equivalent" }));
    expect(score.counts).toMatchObject({ right: 2, wrong: 1 });
    expect(score.wrong).toMatchObject([{ at: ["codec.py", call.at[1], call.at[2]], name: "decode" }]);
  });

  it("misses keyword labels in a list that claims to be complete, and has every safe rename checked", async () => {
    const { data, sites, at } = open("keyword-arguments");
    const shape = at("shape");
    const [label] = sites("main.py", 'draw(shape="box"', "shape");
    const [read] = sites("main.py", "{color} {shape}", "shape");
    const checked: string[] = [];
    const probe = {
      definition: () => null,
      references: (p: Position) =>
        positionKey(p) === positionKey(shape) ? { target: p, complete: true, sites: [read.at] } : null,
      rename: (p: Position, next: string) =>
        positionKey(p) === positionKey(shape)
          ? { safe: true, edits: [shape, read.at, label.at].map((place) => edit(place, "shape", next)) }
          : null,
    };
    const check = (_at: Position, name: string, next: string, edits: Edit[]) => {
      checked.push(`${name} ${next} ${edits.length}`);
      return Promise.resolve({ verdict: "equivalent" });
    };
    const score = await scoreView(data, probe, check, { renamed });
    expect(score.falseComplete).toMatchObject([{ name: "shape", missing: [["main.py", label.at[1], label.at[2]]] }]);
    expect(score.renameCounts).toMatchObject({ exact: 1, equivalent: 0 });
    expect(checked).toEqual(["shape codegraphTruthName 3"]);
  });

  describe("on a project with more than 1,000 declarations", () => {
    /** Projects with as many declarations in each file as given, one per line. */
    function declared(counts: Record<string, number>) {
      const sites = Object.values(counts).flatMap((count, file) =>
        Array.from({ length: count }, (_, i) => {
          const at = [file, i + 1, 1];
          return { at, name: `name${i}`, role: "write", targets: [at], alternates: [], declares: true };
        }),
      );
      return { files: Object.keys(counts), sites, declarations: sites.map(({ at }) => ({ at })) };
    }

    /** The places whose rename is checked for an engine that calls the renames on some lines safe. */
    async function checkedPlaces(
      data: ReturnType<typeof declared>,
      {
        isSafe = () => true,
        sampleRenames = true,
      }: { isSafe?: (line: number) => boolean; sampleRenames?: boolean } = {},
    ) {
      const places: string[] = [];
      const requested: string[] = [];
      const names = new Map(data.sites.map((site) => [positionKey(site.at), site.name]));
      const probe = {
        definition: () => null,
        references: () => null,
        rename([file, line, column]: Position, next: string) {
          const p = [file, line, column];
          requested.push(`${data.files[file]}:${line}`);
          return { safe: isSafe(line), edits: [edit(p, names.get(positionKey(p))!, next)] };
        },
      };
      const check = ([file, line]: Position) => {
        places.push(`${data.files[file]}:${line}`);
        return Promise.resolve({ verdict: "equivalent" });
      };
      const { renamesChecked, renameCounts } = await scoreView(data, probe, check, { sampleRenames });
      expect(renameCounts.exact, "no count is scaled up").toBe(places.length);
      expect(renamesChecked.checked).toBe(places.length);
      expect(renamesChecked.of).toBe(places.length);
      return { places: places.sort(), requested: requested.sort() };
    }

    it("asks two engines about the same declarations", async () => {
      const data = declared({ "a.py": 1500, "b.py": 1500 });
      const isSafe = (line: number) => line % 3 > 0;
      const first = await checkedPlaces(data);
      const second = await checkedPlaces(data, { isSafe });
      expect(first.requested).toEqual(first.places);
      expect(first.places.length).toBeGreaterThan(200);
      expect(first.places.length).toBeLessThan(400);
      expect(second.requested).toEqual(first.requested);
      expect(second.places).toEqual(first.places.filter((place) => isSafe(Number(place.split(":")[1]))));
    });

    it("chooses the same declarations if a file or a declaration is added", async () => {
      const before = await checkedPlaces(declared({ "a.py": 1500, "b.py": 1500 }));
      const after = await checkedPlaces(declared({ "_new.py": 40, "a.py": 1540, "b.py": 1500 }));
      const isOld = (place: string) => !place.startsWith("_new.py") && Number(place.split(":")[1]) <= 1500;
      expect(after.places.filter(isOld)).toEqual(before.places);
      expect(after.places.length).toBeGreaterThan(before.places.length);
    });

    it("checks every rename of a smaller project, and of a large one if asked to", async () => {
      expect((await checkedPlaces(declared({ "a.py": 1000 }))).places).toHaveLength(1000);
      expect((await checkedPlaces(declared({ "a.py": 1001 }))).places.length).toBeLessThan(200);
      expect((await checkedPlaces(declared({ "a.py": 1001 }), { sampleRenames: false })).places).toHaveLength(1001);
    });
  });

  it.each([
    ["Box", "Fresh"],
    ["_box", "_fresh"],
    ["__box", "__fresh"],
    ["__box__", "__fresh__"],
    ["__test__", "__fresh__"],
    ["test_box", "test_fresh"],
    ["TestBox", "TestFresh"],
    ["Tester", "Fresh"],
    ["testing", "fresh"],
  ])("renames %s to a name of the same kind", (name, expected) => {
    expect(renamed(name, (bare: string) => (/^\p{Lu}/u.test(bare) ? "Fresh" : "fresh"))).toBe(expected);
  });
});
