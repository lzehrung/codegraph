import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  supportForFile,
} from "../src/index.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";
import { disposeSessionQueryIndex } from "../src/agent/query-index/session-store.js";
import { resolveQueryIndexPaths } from "../src/agent/query-index/paths.js";
import { searchCodegraphWithSession } from "../src/agent/search.js";
import { createAgentSession } from "../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { SqliteDatabase } from "../src/sqlite-driver.js";
import { normalizePath } from "../src/util/paths.js";
import { byEngine } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

type Files = Record<string, string>;

const REGION = 'variable "region" {\n  type = string\n}\n\nlocals {\n  place = var.region\n}\n';

async function withProject(files: Files, use: (root: string) => Promise<void>): Promise<void> {
  const entries = Object.entries(files).map(([file, contents]) => ({ path: file, contents }));
  const root = await createTempProjectRoot("cg-terraform-safety-", entries);
  try {
    await use(root);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

/** The coverage of the first place in `file` that holds `name`, with the files that nobody has read. */
async function coverageOf(index: ProjectIndex, root: string, file: string, name: string) {
  const source = await fsp.readFile(path.join(root, file), "utf8");
  const before = source.slice(0, source.search(new RegExp(`\\b${name}\\b`, "u"))).split("\n");
  const at = { line: before.length, column: before.at(-1)!.length + 1 };
  const result = await findReferences(index, { file: normalizePath(path.join(root, file)), ...at });
  if (result.status !== "ok") return result.status;
  const unread = result.referenceCoverage.affectedFiles?.map((each) => path.relative(root, each).replace(/\\/g, "/"));
  return [result.referenceCoverage.state, ...(unread ?? [])].join(" ");
}

async function preview(
  root: string,
  name: string,
  kind: string,
  file = "main.tf",
  extensions = {},
  newName = "fresh_name",
) {
  const buildOptions = { languageExtensions: extensions };
  const session = createAgentSession({ root, buildOptions, freshness: { policy: "check" } });
  const { symbols } = await workspaceSymbolsWithSession(session, { root, query: name });
  const target = symbols.find((symbol) => symbol.kind === kind && symbol.location.file === file);
  expect(target, `${kind} ${name}`).toBeDefined();
  return await previewRenameWithSession(session, { root, handle: target!.handle, newName });
}

/** The search database holds text of the module and none of a values file. */
async function expectNoText(sidecar: string): Promise<void> {
  const database = new SqliteDatabase(sidecar, { readonly: true });
  try {
    const rows = database.prepare("SELECT path FROM files WHERE line_count > 0 OR length(chunk_text) > 100").all();
    expect(rows).toEqual([{ path: "main.tf" }]);
    expect(database.prepare("SELECT count(*) AS n FROM chunks WHERE normalized_text LIKE '%zebra%'").all()).toEqual([
      { n: 0 },
    ]);
  } finally {
    database.close();
  }
}

describe("Terraform variables that a values file sets", () => {
  it("knows values files by their whole ending", async () => {
    const languages = ["a.tfvars", "a.auto.TFVARS", "a.tfvars.json", "live/terragrunt.hcl"].map(
      (file) => supportForFile(file)?.id,
    );
    expect(languages).toEqual(Array(4).fill("terraform-values"));
    const others = ["tfvars.json", "package.json", "job.nomad.hcl", "old-terragrunt.hcl", "main.tf"];
    expect(others.map((file) => supportForFile(file)?.id)).toEqual([...Array(4).fill(undefined), "terraform"]);
    // Nobody can give another file hidden text, because search asks the name of a file alone.
    expect(supportForFile("a.vars", { ".vars": "terraform-values" })).toBeUndefined();
    const files = { "a/terragrunt.hcl": "a = 1\n", "a/old-terragrunt.hcl": "a = 1\n", "x.tfvars": "a = 1\n" };
    await withProject(files, async (root) => {
      const index = await buildProjectIndex(root);
      const found = [...index.byFile.values()].map(({ file }) => path.relative(root, file).replace(/\\/g, "/"));
      expect(found.sort()).toEqual(["a/terragrunt.hcl", "x.tfvars"]);
    });
  });

  it.each<[string, Files, string]>([
    ["no values file", {}, "complete"],
    ["its own directory", { "net/terraform.tfvars": 'region = "eu"\n' }, "partial net/terraform.tfvars"],
    ["JSON", { "net/x.auto.tfvars.json": '{ "region": "eu" }\n' }, "partial net/x.auto.tfvars.json"],
    [
      "every environment below it",
      { "net/env/dev.tfvars": "region = 1\n", "net/env/prod.tfvars": "region = 2\n" },
      "partial net/env/dev.tfvars net/env/prod.tfvars",
    ],
    ["a longer name", { "net/terraform.tfvars": 'regions = "eu"\nmy_region = "eu"\n' }, "complete"],
    [
      "another module",
      { "app/main.tf": 'variable "region" {}\n', "app/terraform.tfvars": 'region = "eu"\n' },
      "complete",
    ],
    [
      "a nearer module",
      { "net/sub/main.tf": 'variable "region" {}\n', "net/sub/env/dev.tfvars": 'region = "eu"\n' },
      "complete",
    ],
    ["another word", { "net/terraform.tfvars": 'db-password = "eu"\n' }, "complete"],
    // Only the Rust engine knows a key from a value. Without it, every word of the file counts.
    [
      "a value",
      { "net/terraform.tfvars": 'place = "region"\n' },
      byEngine("a word in a value of a Terraform variable", "partial net/terraform.tfvars", "complete"),
    ],
    // Nobody can read this one, whatever engine asks.
    ["a file with a mistake", { "net/terraform.tfvars": 'region = "eu\n' }, "partial net/terraform.tfvars"],
    ["a broken JSON file", { "net/a.tfvars.json": '{ "region": ' }, "partial net/a.tfvars.json"],
    [
      "a mistake without the name",
      { "net/terraform.tfvars": 'regions = "eu\n' },
      byEngine("a Terraform variable file with a mistake", "complete", "partial net/terraform.tfvars"),
    ],
    [
      "a mistake in another module",
      { "app/main.tf": "locals {}\n", "app/terraform.tfvars": 'region = "eu\n' },
      "complete",
    ],
    ["no module at all", { "settings/dev.tfvars": 'region = "eu"\n' }, "partial settings/dev.tfvars"],
    [
      "Terragrunt, below another module",
      { "main.tf": "locals {}\n", "live/dev/terragrunt.hcl": "inputs = {\n  region = 1\n}\n" },
      "partial live/dev/terragrunt.hcl",
    ],
    [
      "Terragrunt beside another module",
      { "app/main.tf": "locals {}\n", "app/terragrunt.hcl": "inputs = {\n  region = 1\n}\n" },
      "complete",
    ],
  ])("reads the scope of a values file: %s", async (_title, files, expected) => {
    await withProject({ "net/main.tf": REGION, ...files }, async (root) => {
      expect(await coverageOf(await buildProjectIndex(root), root, "net/main.tf", "region")).toBe(expected);
      const rename = await preview(root, "region", "variable", "net/main.tf");
      expect(rename.safe).toBe(expected === "complete");
      const unchecked = rename.unsafeSites.flatMap((site) => site.uncheckedFiles ?? []);
      expect(["partial", ...unchecked].join(" ")).toBe(expected === "complete" ? "partial" : expected);
      expect(rename.edits.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("warns about a values file that Git ignores, without opening it", async () => {
    const values = { "net/terraform.tfvars": 'password = "hunter2zebra"\n', "app/x.tfvars": "a = 1\n" };
    const files = { ".gitignore": "*.tfvars\n", "net/main.tf": REGION, "app/main.tf": "locals {}\n", ...values };
    await withProject(files, async (root) => {
      runGit(root, ["init", "-q"]);
      const variable = await preview(root, "region", "variable", "net/main.tf");
      expect(variable.safe).toBe(false);
      expect(variable.unsafeSites.map(({ uncheckedFiles }) => uncheckedFiles)).toEqual([["net/terraform.tfvars"]]);
      expect(JSON.stringify(variable)).not.toContain("zebra");
      // The file can only set variables, not locals.
      expect((await preview(root, "place", "variable", "net/main.tf")).safe).toBe(true);
      expect(await coverageOf(await buildProjectIndex(root), root, "net/main.tf", "region")).toBe("complete");
      await fsp.rm(path.join(root, "net/terraform.tfvars"));
      expect((await preview(root, "region", "variable", "net/main.tf")).safe).toBe(true);
    });
  });

  it("looks for a name with hyphens in a values file", async () => {
    const main = { "main.tf": 'variable "db-host" {}\n\nvariable "db-port" {}\n' };
    await withProject({ ...main, "a.tfvars": 'db-host = "x"\n' }, async (root) => {
      const index = await buildProjectIndex(root);
      expect(await coverageOf(index, root, "main.tf", "db-host")).toBe("partial a.tfvars");
      expect(await coverageOf(index, root, "main.tf", "db-port")).toBe("complete");
    });
  });

  it("warns about each kind of values file beside a module, and about no folder", async () => {
    const files = { ".gitignore": "terragrunt.hcl\n", "a/main.tf": REGION, "a/terragrunt.hcl": "inputs = {}\n" };
    const others = { "b/main.tf": REGION, "b/x.tfvars.json": '{ "region": 1 }\n' };
    await withProject({ ...files, ...others, "c/main.tf": REGION, "c/old.tfvars/a.md": "# Old\n" }, async (root) => {
      runGit(root, ["init", "-q"]);
      // With another language for every JSON file, the index does not know what this one sets.
      for (const [folder, unread] of [
        ["a", ["a/terragrunt.hcl"]],
        ["b", ["b/x.tfvars.json"]],
        ["c", []],
      ] as const) {
        const rename = await preview(root, "region", "variable", `${folder}/main.tf`, { ".json": "markdown" });
        expect(rename.unsafeSites.flatMap(({ uncheckedFiles }) => uncheckedFiles ?? [])).toEqual(unread);
        expect(rename.safe).toBe(!unread.length);
      }
    });
  });

  it("lists the callers of a child input that a values file sets too", async () => {
    const main = ["a", "b"].map((name) => `module "${name}" {\n  source = "./${name}"\n  region = 1\n}\n`).join("");
    const files = { "main.tf": main, "a/main.tf": REGION, "b/main.tf": REGION, "a/x.auto.tfvars": "region = 1\n" };
    await withProject(files, async (root) => {
      for (const [folder, line, safe] of [
        ["a", 3, false],
        ["b", 7, true],
      ] as const) {
        const rename = await preview(root, "region", "variable", `${folder}/main.tf`);
        const places = rename.edits.map(({ file, range }) => `${file}:${range.start.line}`).sort();
        expect(places).toEqual([`${folder}/main.tf:1`, `${folder}/main.tf:6`, `main.tf:${line}`]);
        expect(rename.safe).toBe(safe);
      }
    });
  });

  it("neither stores nor shows the text of a file with values in search", async () => {
    const values = 'db_password = "zebra1"\ncert = <<EOT\nzebra2: x\nEOT\ntags = {\n  "zebra3" = 1\n}\n';
    const files = { "main.tf": 'variable "db_password" {}\n', "a.tfvars": values };
    const json = {
      "b.tfvars.json": '{ "db_password": "zebra4" }\n',
      "live/terragrunt.hcl": "inputs = { zebra5 = 1 }\n",
      "more.tf.json": '{ "locals": { "db_password": "zebra6" } }\n',
    };
    await withProject({ ...files, ...json }, async (root) => {
      // The second session with a disk cache reads what the first one stored.
      for (const cache of ["off", "disk", "disk"] as const) {
        const session = createAgentSession({ root, buildOptions: { cache } });
        const find = async (query: string) => await searchCodegraphWithSession(session, { root, query, mode: "text" });
        const found = await find("db_password");
        expect([...new Set(found.results.map(({ file }) => file))]).toEqual(["main.tf"]);
        for (const query of ["zebra1", "zebra2", "zebra3", "zebra4", "zebra5", "zebra6"]) {
          expect((await find(query)).results, query).toEqual([]);
        }
        expect(JSON.stringify(await find("a.tfvars"))).not.toContain("zebra");
        const sidecar = cache === "disk" && resolveQueryIndexPaths((await session.loadProject()).index.cacheRootDir!);
        if (sidecar) await expectNoText(sidecar.sidecar);
        disposeSessionQueryIndex(session);
      }
    });
  });

  it("leaves other declarations of the name complete", async () => {
    const main = 'locals {\n  region = "eu"\n}\n\noutput "place" {\n  value = local.region\n}\n';
    await withProject({ "main.tf": main, "terraform.tfvars": 'region = "eu"\n' }, async (root) => {
      expect(await coverageOf(await buildProjectIndex(root), root, "main.tf", "region")).toBe("complete");
      expect((await preview(root, "region", "variable")).safe).toBe(true);
    });
  });

  it.each(["memory", "disk"] as const)("answers an update like a new index, with a %s cache", async (cache) => {
    await withProject({ "main.tf": REGION }, async (root) => {
      const values = path.join(root, "env", "prod.tfvars");
      await fsp.mkdir(path.dirname(values));
      const steps: Array<[string | null, string]> = [
        [null, "complete"],
        ['region = "eu"\n', "partial env/prod.tfvars"],
        ['regions = "eu"\n', "complete"],
        ['region = "us"\n', "partial env/prod.tfvars"],
        [null, "complete"],
      ];
      for (const [contents, expected] of steps) {
        if (contents === null) await fsp.rm(values, { force: true });
        else await fsp.writeFile(values, contents, "utf8");
        const warm = await buildProjectIndexIncremental(root, { cache });
        const reopened = await buildProjectIndexIncremental(root, { cache });
        const cold = await buildProjectIndex(root, { cache: "off" });
        for (const index of [warm, reopened, cold]) {
          expect(await coverageOf(index, root, "main.tf", "region"), `${contents}`).toBe(expected);
        }
      }
    });
  });
});

describe("Terraform renames that change more than names", () => {
  const MAIN = [
    'resource "aws_db_instance" "orders" {',
    '  engine = "postgres"',
    "}",
    'module "net" {',
    '  source = "./net"',
    "}",
    'data "aws_ami" "linux" {}',
    "locals {",
    "  size = 1",
    "}",
    'output "all" {',
    "  value = [aws_db_instance.orders.id, module.net.id, data.aws_ami.linux.id, local.size]",
    "}",
    "",
  ].join("\n");
  const FILES = { "main.tf": MAIN, "net/main.tf": 'output "id" {\n  value = 1\n}\n' };

  it.each([
    ["orders", "resource", "deletes aws_db_instance.orders and creates it again as aws_db_instance.fresh_name"],
    ["net", "module", "deletes every resource in module.net and creates it again as module.fresh_name"],
  ])("refuses to call the rename of %s safe, because Terraform replaces it", async (name, kind, message) => {
    await withProject(FILES, async (root) => {
      const rename = await preview(root, name, kind);
      expect(rename.safe).toBe(false);
      expect(rename.unsafeSites).toEqual([]);
      expect(rename.conflicts.map(({ reason, file }) => `${reason} ${file}`)).toEqual(["recreates_resource main.tf"]);
      expect(rename.conflicts[0]!.message).toContain(message);
      expect(rename.conflicts[0]!.message).toContain('"moved" block');
      expect(rename.edits).toHaveLength(2);
      expect(await coverageOf(await buildProjectIndex(root), root, "main.tf", name)).toBe("complete");
    });
  });

  it("tells only about the taken name when the new one is the old one", async () => {
    await withProject(FILES, async (root) => {
      const rename = await preview(root, "orders", "resource", "main.tf", {}, "orders");
      expect(rename.conflicts.map(({ reason }) => reason)).not.toContain("recreates_resource");
      expect(rename.safe).toBe(false);
    });
  });

  it.each([
    ["linux", "data"],
    ["size", "variable"],
    ["all", "output"],
  ])("keeps the rename of %s safe, which has no state", async (name, kind) => {
    await withProject(FILES, async (root) => {
      const rename = await preview(root, name, kind);
      expect(rename.conflicts).toEqual([]);
      expect(rename.safe).toBe(true);
    });
  });
});

describe("Terraform addresses in their long and quoted form", () => {
  it("lists `resource.type.name` and the addresses in quotes of depends_on", async () => {
    const main = [
      'resource "aws_vpc" "main" {}',
      'data "aws_vpc" "main" {}',
      'module "main" {',
      '  source = "./net"',
      "}",
      'resource "aws_subnet" "one" {',
      "  vpc_id     = resource.aws_vpc.main.id",
      '  depends_on = ["aws_vpc.main", "data.aws_vpc.main", "module.main"]',
      '  tags       = { near = "aws_vpc.main" }',
      "}",
      "",
    ].join("\n");
    await withProject({ "main.tf": main, "net/main.tf": "locals {}\n" }, async (root) => {
      const places = async (kind: string) =>
        (await preview(root, "main", kind)).edits
          .map(({ range, oldText }) => `${range.start.line}:${range.start.column} ${oldText}`)
          .sort();
      expect(await places("resource")).toEqual(["1:21 main", "7:33 main", "8:26 main"]);
      expect(await places("data")).toEqual(["2:17 main", "8:47 main"]);
      expect(await places("module")).toEqual(["3:9 main", "8:62 main"]);

      const index = await buildProjectIndex(root);
      const file = normalizePath(path.join(root, "main.tf"));
      const goto = async (line: number, column: number) => {
        const result = await goToDefinition(index, { file, line, column });
        return result.status === "ok" ? result.definition.range.start.line : result.status;
      };
      expect(await Promise.all([goto(7, 33), goto(8, 26), goto(8, 47), goto(8, 62)])).toEqual([1, 1, 2, 3]);
      // The same text in a tag is only text.
      expect(await goto(9, 32)).toBe("not_found");
    });
  });
});

/** Terraform loads `.tf.json` beside `.tf`. Nobody here reads it, so a name in it is a doubt and never an answer. */
describe("Terraform modules with files in JSON", () => {
  const MAIN = `${REGION}
resource "aws_vpc" "main" {}

module "net" {
  source = "./net"
  zone   = 1
}

output "all" {
  value = module.net.id
}
`;
  const NET = 'variable "zone" {}\n\nresource "aws_vpc" "main" {}\n\noutput "id" {\n  value = var.zone\n}\n';
  const files = (json: Record<string, unknown>, file = "more.tf.json"): Files => ({
    "main.tf": MAIN,
    "net/main.tf": NET,
    [file]: JSON.stringify(json),
  });

  it("knows them by their whole ending", () => {
    const ids = ["a.tf.json", "a.TF.JSON", "a.json", "tf.json", "a.tfvars.json"].map(
      (file) => supportForFile(file)?.id,
    );
    expect(ids).toEqual(["terraform-json", "terraform-json", undefined, undefined, "terraform-values"]);
  });

  it.each<[string, Files, Record<string, string>]>([
    ["no word of it", files({ output: { other: { value: 1 } } }), {}],
    ["a reference", files({ output: { other: { value: "${var.region}" } } }), { region: "partial more.tf.json" }],
    // The name of a resource means nothing outside of its module. Those of inputs and outputs do.
    [
      "a resource of another module",
      files({ resource: { aws_vpc: { main: {} } } }, "net/more.tf.json"),
      { "net main": "partial net/more.tf.json" },
    ],
    [
      "a call from another module",
      files(
        { module: { net: { source: "../net", zone: 1 } }, output: { b: { value: "${module.net.id}" } } },
        "app/a.tf.json",
      ),
      { zone: "partial app/a.tf.json", id: "partial app/a.tf.json" },
    ],
    [
      "a letter behind an escape",
      { ...files({}), "more.tf.json": '{ "output": { "a": { "value": "${var.\\u0072egion}" } } }' },
      {
        region: "partial more.tf.json",
        main: "partial more.tf.json",
        zone: "partial more.tf.json",
        id: "partial more.tf.json",
      },
    ],
  ])("leaves a list open for a word in them: %s", async (_form, project, expected) => {
    const kinds = { region: "variable", main: "resource", "net main": "resource", zone: "variable", id: "output" };
    await withProject(project, async (root) => {
      const index = await buildProjectIndex(root);
      for (const [name, kind] of Object.entries(kinds)) {
        // Today's rules ask nobody about a resource or an output.
        const hasDoubt = kind === "variable" || byEngine("a word in Terraform in JSON", false, true);
        const wanted = hasDoubt ? (expected[name] ?? "complete") : "complete";
        const file = name === "region" || name === "main" ? "main.tf" : "net/main.tf";
        expect(await coverageOf(index, root, file, name.split(" ").at(-1)!), name).toBe(wanted);
      }
    });
  });

  it("refuses a new name that stands in one of the same module", async () => {
    const json = { variable: { zone: {}, place: {} } };
    await withProject({ ...files(json), "net/other.tf.json": '{ "variable": { "size": {} } }' }, async (root) => {
      const unchecked = async (newName: string) => {
        const { safe, unsafeSites } = await preview(root, "region", "variable", "main.tf", {}, newName);
        expect(safe).toBe(!unsafeSites.length);
        return unsafeSites.flatMap((site) => site.uncheckedFiles ?? []);
      };
      expect(await unchecked("zone")).toEqual(["more.tf.json"]);
      expect(await unchecked("size")).toEqual([]);
      expect(await unchecked("fresh_name")).toEqual([]);
    });
  });

  it("refuses a rename beside a file of the module that Git ignores", async () => {
    for (const file of ["override.tf.json", "override.tf"]) {
      await withProject({ ...files({}), ".gitignore": "override.tf*\n", [file]: "{}" }, async (root) => {
        runGit(root, ["init", "-q"]);
        const { safe, unsafeSites } = await preview(root, "region", "variable");
        expect(safe).toBe(false);
        expect(unsafeSites.flatMap((site) => site.uncheckedFiles ?? [])).toEqual([file]);
        const there = await preview(root, "zone", "variable", "net/main.tf");
        expect(there.safe).toBe(true);
      });
    }
  });
});
