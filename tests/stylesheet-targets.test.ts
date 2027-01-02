/** Where stylesheets lead, and what an update asks the disk about them. */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  getApiSurface,
  goToDefinition,
  listSymbols,
  symbolId,
  type BuildOptions,
  type ProjectIndex,
} from "../src/index.js";
import { formatAgentSymbolHandle } from "../src/agent/handles.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";
import { searchCodegraphWithSession } from "../src/agent/search.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import { createAgentSession } from "../src/agent/session.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { byEngine, PREFERS_RUST } from "./helpers/engine.js";

const BUILD: BuildOptions = { cache: "off", threads: 1, useNativeWorkers: false, logLevel: "silent" };

async function projectOf(files: Readonly<Record<string, string>>): Promise<string> {
  const contents = Object.entries(files).map(([file, text]) => ({ path: file, contents: text }));
  return await createTempProjectRoot("cg-sheet-targets-", contents);
}

const put = async (root: string, file: string, text: string): Promise<void> => {
  await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fsp.writeFile(path.join(root, file), text);
};

/** The file edges out of stylesheets, as `from -> to`, with the raw text for one that leads to no file. */
function sheetEdges(root: string, { graph }: ProjectIndex): string[] {
  const shown = (file: string): string => path.relative(root, file).replaceAll("\\", "/");
  const from = graph.edges.filter((edge) => /\.(?:css|scss|less)$/.test(edge.from));
  return from
    .map(({ from, to, raw }) => `${shown(from)} -> ${to.type === "file" ? shown(to.path) : `(${raw})`}`)
    .sort();
}

/** The definition of the last `name` in a line: `file:line`, or its status. */
async function openAt(root: string, index: ProjectIndex, file: string, line: number, name: string): Promise<string> {
  const text = (await fsp.readFile(path.join(root, file), "utf8")).split("\n")[line - 1]!;
  const column = text.lastIndexOf(name) + 1;
  const found = await goToDefinition(index, { file: path.join(root, file), line, column });
  if (found.status !== "ok") return found.status;
  return `${path.relative(root, found.definition.file).replaceAll("\\", "/")}:${found.definition.range.start.line}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the files that stylesheets lead to", () => {
  it("has an edge to a sheet that Git ignores, and makes no claim about its names", async () => {
    const root = await projectOf({
      ".gitignore": "*.gen.*\n_generated.scss\n",
      "src/f.css": '@import "./y.gen.css";\n',
      "src/y.gen.css": ".y {}\n",
      "src/g.less": '@import "gen.gen";\n',
      "src/gen.gen.less": ".g {}\n",
      "src/h.module.css": '.h { composes: part from "./part.gen.css"; }\n',
      "src/part.gen.css": ".part {}\n",
      "src/p.scss": '@use "../styles/generated" as g;\n.p { color: g.$ink; }\n',
      "styles/_generated.scss": "$ink: red;\n",
      "src/q.scss": '@import "../styles/generated";\n$ink: blue !default;\n.q { color: $ink; }\n',
      "src/r.scss": '@import "nowhere";\n@use "sass:math";\n',
    });
    await fsp.mkdir(path.join(root, ".git"));
    const index = await buildProjectIndex(root, BUILD);
    expect(sheetEdges(root, index)).toEqual([
      "src/f.css -> src/y.gen.css",
      "src/g.less -> src/gen.gen.less",
      "src/h.module.css -> src/part.gen.css",
      "src/p.scss -> styles/_generated.scss",
      "src/q.scss -> styles/_generated.scss",
      "src/r.scss -> (nowhere)",
      "src/r.scss -> (sass:math)",
    ]);
    if (!PREFERS_RUST) return;
    expect(await openAt(root, index, "src/p.scss", 2, "$ink")).toBe("not_found");
    const own = await findReferences(index, { file: path.join(root, "src/q.scss"), line: 2, column: 1 });
    expect(own.status === "ok" && own.referenceCoverage.state).toBe("partial");
  });

  it("follows a package sheet only if the build resolves node_modules", async () => {
    const root = await projectOf({
      "src/b.css": '@import "kit/dist/kit.css";\n',
      "src/c.less": '@import "kit/less/kit.less";\n',
      "node_modules/kit/package.json": '{"name": "kit", "version": "1.0.0"}\n',
      "node_modules/kit/dist/kit.css": ".kit {}\n",
      "node_modules/kit/less/kit.less": ".kit {}\n",
    });
    expect(sheetEdges(root, await buildProjectIndex(root, BUILD))).toEqual([
      "src/b.css -> (kit/dist/kit.css)",
      "src/c.less -> (kit/less/kit.less)",
    ]);
    const graph = { resolveNodeModules: true };
    expect(sheetEdges(root, await buildProjectIndex(root, { ...BUILD, graph }))).toEqual([
      "src/b.css -> node_modules/kit/dist/kit.css",
      "src/c.less -> node_modules/kit/less/kit.less",
    ]);
  });

  it("keeps the edges of an unchanged sheet, and sees an asset that came or went with the next change", async () => {
    const counted = async (size: number): Promise<{ root: string; asked: number[]; lost: number }> => {
      const files: Record<string, string> = { "src/main.ts": "export const main = 1;\n" };
      for (let at = 0; at < size; at += 1) {
        const missing = `@import url("lib${at}/theme.css");\n.late { background: url("./late.png"); }\n`;
        const uses = '.a { background: url("./icon.svg"); }\n.b { background: url("../shared/bg.png"); }\n';
        for (const end of ["css", "scss", "less"]) files[`src/c${at}/Card.module.${end}`] = missing + uses;
        files[`src/c${at}/icon.svg`] = "<svg/>";
      }
      const root = await projectOf({ ...files, "src/shared/bg.png": "png" });
      const disk: BuildOptions = { ...BUILD, cache: "disk" };
      const first = sheetEdges(root, await buildProjectIndexIncremental(root, disk));
      expect(first.filter((edge) => edge.endsWith("icon.svg"))).toHaveLength(3 * size);
      const isAsset = (target: unknown): boolean => /\.(?:svg|png)$|theme\.css$/.test(String(target));
      // Whatever else stands, or could stand, in the folder of a sheet. The listed files themselves have to be looked at.
      const isBeside = (target: unknown): boolean =>
        /[\\/]src[\\/](?:c\d|shared)[\\/]/.test(String(target)) && !/Card\.module\.\w+$/.test(String(target));
      const spies = (["stat", "lstat", "realpath", "access"] as const).map((name) => vi.spyOn(fsp, name));
      const asked: number[] = [];
      let lost = 0;
      for (const change of ["nothing", "nothing", "script"]) {
        if (change === "script") await put(root, "src/main.ts", "export const main = 2;\n");
        clearMemoryCache();
        for (const spy of spies) spy.mockClear();
        expect(sheetEdges(root, await buildProjectIndexIncremental(root, disk))).toEqual(first);
        const isCounted = change === "script" ? isAsset : isBeside;
        const targets = spies.flatMap(({ mock }) => mock.calls.map(([target]) => String(target)));
        asked.push(targets.filter(isCounted).length);
        lost = targets.filter((target) => target.includes("theme")).length;
      }
      vi.restoreAllMocks();
      return { root, asked, lost };
    };
    const [few, many] = [await counted(2), await counted(6)];
    if (PREFERS_RUST) {
      expect(few.asked.slice(0, 2)).toEqual([0, 0]);
      expect(many.asked.slice(0, 2)).toEqual([0, 0]);
      expect(many.asked[2]).toBeLessThanOrEqual(6 * 3 + 1);
    }
    // A stylesheet that is not there can only come as a new file of the project.
    expect([few.lost, many.lost]).toEqual([0, 0]);

    const { root } = few;
    await fsp.rm(path.join(root, "src/c0/icon.svg"));
    await put(root, "src/c1/late.png", "png");
    await put(root, "src/main.ts", "export const main = 3;\n");
    clearMemoryCache();
    const updated = sheetEdges(root, await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" }));
    expect(updated).toContain("src/c0/Card.module.css -> (./icon.svg)");
    // The older rules take note of a new asset only with a change of the sheet.
    if (!PREFERS_RUST) return;
    expect(updated).toEqual(sheetEdges(root, await buildProjectIndex(root, BUILD)));
    expect(updated).toContain("src/c1/Card.module.css -> src/c1/late.png");
    await put(root, "src/c0/lib0/theme.css", ".theme {}\n");
    clearMemoryCache();
    const gained = sheetEdges(root, await buildProjectIndexIncremental(root, { ...BUILD, cache: "disk" }));
    expect(gained).toEqual(sheetEdges(root, await buildProjectIndex(root, BUILD)));
    expect(gained).toContain("src/c0/Card.module.scss -> src/c0/lib0/theme.css");
  });
});

describe("the names of stylesheets", () => {
  it("keeps the namespace of a loaded module inside its file", async () => {
    const root = await projectOf({
      "_tokens.scss": "$gap: 1px;\n@mixin tokens { top: $gap; }\n",
      "a.scss": '@use "sass:math";\n@use "tokens";\n.a { width: math.div(tokens.$gap, 2); }\n',
      "b.module.scss": '@use "tokens" as t;\n.b { width: t.$gap; }\n',
      "app.ts": 'import * as sheet from "./b.module.scss";\nexport const x = sheet.b;\n',
    });
    const index = await buildProjectIndex(root, BUILD);
    const surface = getApiSurface(index).flatMap(({ exports }) => exports.map(({ name }) => name));
    expect(surface).toContain("$gap");
    expect(surface.filter((name) => ["math", "tokens", "t"].includes(name))).toEqual(["tokens"]);
    const { edges } = await buildSymbolGraphDetailed(index);
    expect(edges.filter(({ to }) => /a\.scss::(?:math|tokens)|module\.scss::t\b/.test(to))).toEqual([]);
    const session = createAgentSession({ root, buildOptions: BUILD });
    for (const [query, listed] of [
      ["math", []],
      ["tokens", ["_tokens.scss tokens"]],
      ["t", ["_tokens.scss tokens"]],
    ] as const) {
      const { symbols } = await workspaceSymbolsWithSession(session, { root, query });
      const sheets = symbols.filter(({ location }) => location.file.endsWith(".scss"));
      expect(
        sheets.map(({ location, name }) => `${location.file} ${name}`),
        query,
      ).toEqual(listed);
      const { results } = await searchCodegraphWithSession(session, { root, query, mode: "symbol" });
      const found = results.filter(({ kind, file }) => kind === "symbol" && /^(?:a|b\.module)\.scss$/.test(file));
      expect(
        found.filter(({ label }) => label !== "a" && label !== "b"),
        query,
      ).toEqual([]);
    }
    if (!PREFERS_RUST) return;
    expect(await openAt(root, index, "a.scss", 3, "tokens")).toBe("a.scss:2");
    // No list has it, and its handle still works.
    const own = await goToDefinition(index, { file: path.join(root, "b.module.scss"), line: 2, column: 13 });
    if (own.status !== "ok") throw new Error(own.reason);
    const { line, column } = own.definition.range.start;
    const portable = formatAgentSymbolHandle({ file: "b.module.scss", name: "t", line, column });
    for (const handle of [symbolId(own.definition), portable]) {
      const renamed = await previewRenameWithSession(session, { root, handle, newName: "kit" });
      expect([renamed.safe, renamed.edits.map(({ range }) => range.start.line)], handle).toEqual([true, [1, 2]]);
    }
  });

  it("lists and finds the suffix that a rule adds to its parent selector", async () => {
    const text = ".card {\n  &__title { top: 0; }\n  &--big { top: 0; }\n  .icon { top: 0; }\n}\n";
    const root = await projectOf({ "card.scss": text });
    const index = await buildProjectIndex(root, BUILD);
    const file = path.join(root, "card.scss");
    expect(listSymbols(index, { file }).map(({ name }) => name)).toEqual(["card", "__title", "--big", "icon"]);
    expect(await openAt(root, index, "card.scss", 2, "__title")).toBe("card.scss:2");
    const uses = await findReferences(index, { file, line: 3, column: 4 });
    expect(uses.status === "ok" && [uses.referenceCoverage.state, uses.references.length]).toEqual(["partial", 1]);
    const session = createAgentSession({ root, buildOptions: BUILD });
    const { symbols } = await workspaceSymbolsWithSession(session, { root, query: "title" });
    expect(symbols.map(({ name }) => name)).toEqual(["__title"]);
  });

  it.each(["scss", "less"])("leaves a global block of a .%s module out of its exports", async (end) => {
    const sheet =
      ".table {\n  :global {\n    .cell { top: 0; }\n    .selected { top: 0; }\n    :local .own { top: 0; }\n  }\n}\n" +
      ".selected { top: 1px; }\n";
    const root = await projectOf({
      [`t.module.${end}`]: sheet,
      "use.ts": `import s from "./t.module.${end}";\nexport const a = s.selected;\nexport const b = s.cell;\nexport const c = s.own;\n`,
    });
    const index = await buildProjectIndex(root, BUILD);
    const local = byEngine("a default import of a CSS Module class", "not_found", `t.module.${end}:8`);
    expect(await openAt(root, index, "use.ts", 2, "selected")).toBe(local);
    expect(await openAt(root, index, "use.ts", 3, "cell")).toBe("not_found");
    if (end === "scss") expect(await openAt(root, index, "t.module.scss", 8, "selected")).toBe("t.module.scss:8");
    if (!PREFERS_RUST) return;
    expect(await openAt(root, index, "use.ts", 4, "own")).toBe(`t.module.${end}:5`);
    const uses = await findReferences(index, { file: path.join(root, "use.ts"), line: 2, column: 20 });
    if (uses.status !== "ok") throw new Error(uses.reason);
    const sites = uses.references.map(({ file, range }) => `${path.basename(file)}:${range.start.line}`);
    expect(sites.sort()).toEqual([`t.module.${end}:8`, "use.ts:2"]);
  });

  it("opens the class of a CSS module from every kind of script", async () => {
    const read = "const k = s.card;";
    const root = await projectOf({
      "ui/c.module.scss": ".card { top: 0; }\n",
      "ui/Use.tsx": `import s from "./c.module.scss";\nexport const V = () => <p className={s.card} />;\n`,
      "ui/Use.svelte": `<script lang="ts">\nimport s from "./c.module.scss";\n${read}\n</script>\n`,
      "ui/Use.vue": `<script setup lang="ts">\nimport s from "./c.module.scss";\n${read}\n</script>\n`,
      "ui/plain.scss": ".card { top: 0; }\n",
      "ui/Plain.vue": `<script setup lang="ts">\nimport s from "./plain.scss";\n${read}\n</script>\n`,
      "ui/index.ts": 'export { default as styles } from "./c.module.scss";\n',
      "via.ts": 'import { styles } from "./ui";\nexport const v = styles.card;\n',
      "alias.ts": 'import s from "@/ui/c.module.scss";\nexport const a = s.card;\n',
      "tsconfig.json": '{"compilerOptions": {"baseUrl": ".", "paths": {"@/*": ["./*"]}}}\n',
    });
    const index = await buildProjectIndex(root, BUILD);
    const found = byEngine("a default import of a CSS Module class", "not_found", "ui/c.module.scss:1");
    for (const [file, line] of [
      ["ui/Use.tsx", 2],
      ["ui/Use.svelte", 3],
      ["ui/Use.vue", 3],
      ["via.ts", 2],
      ["alias.ts", 2],
    ] as const) {
      expect(await openAt(root, index, file, line, "card"), file).toBe(found);
    }
    // Only a module hands its classes to scripts.
    expect(await openAt(root, index, "ui/Plain.vue", 3, "card")).toBe("not_found");
  });
});
