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
import { previewRenameInSnapshot, previewRenameWithSession } from "../src/agent/rename-preview.js";
import { disposeSessionQueryIndex } from "../src/agent/query-index/session-store.js";
import { resolveQueryIndexPaths } from "../src/agent/query-index/paths.js";
import { searchCodegraphWithSession } from "../src/agent/search.js";
import { createAgentSession } from "../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { SqliteDatabase } from "../src/sqlite-driver.js";
import { normalizePath } from "../src/util/paths.js";
import { byEngine, PREFERS_RUST } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { coldSnapshot, probeAnswers, type ProbeSites } from "./helpers/warm-builds.js";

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
    [
      "computed Terragrunt inputs",
      { "net/terragrunt.hcl": 'inputs = { prod = { region = "us" } }[local.env]\n' },
      "partial net/terragrunt.hcl",
    ],
    [
      "merged Terragrunt inputs",
      { "net/terragrunt.hcl": 'inputs = merge({ region = "us" }, local.inputs)\n' },
      "partial net/terragrunt.hcl",
    ],
    [
      "Terragrunt generates source",
      {
        "net/terragrunt.hcl": 'generate "provider" {\n  path = "provider.tf"\n  contents = "region = var.region"\n}\n',
      },
      "partial net/terragrunt.hcl",
    ],
    [
      "Terragrunt passes arguments",
      {
        "live/terragrunt.hcl":
          'terraform {\n  extra_arguments "common" {\n    arguments = ["-var", "region=eu"]\n  }\n}\n',
      },
      "partial live/terragrunt.hcl",
    ],
    [
      "Terragrunt has no arguments",
      { "net/terragrunt.hcl": 'terraform {\n  extra_arguments "common" {\n    commands = ["plan"]\n  }\n}\n' },
      "complete",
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

  it.skipIf(!PREFERS_RUST).each([
    ["dev.auto.tfvars", 'location = "privateValue"\n'],
    ["prod.tfvars.json", '{"location":"privateValue"}'],
    ["terragrunt.hcl", 'inputs = { location = "privateValue" }\n'],
  ])("does not take a name that %s already sets or show its value", async (file, text) => {
    await withProject({ "main.tf": REGION, [file]: text }, async (root) => {
      const taken = await preview(root, "region", "variable", "main.tf", {}, "location");
      expect(taken.safe).toBe(false);
      expect(taken.conflicts).toMatchObject([
        { reason: "shadowing", file, location: { range: { start: { line: 1 } } } },
      ]);
      expect(JSON.stringify(taken)).not.toContain("privateValue");
      expect((await preview(root, "region", "variable")).safe).toBe(true);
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

  it.each([
    ["orders", "resource", '"aws_db_instance" orders', "aws_db_instance.orders"],
    ["orders", "resource", 'aws_db_instance "orders"', "aws_db_instance.orders"],
    ["orders", "resource", "aws_db_instance orders", "aws_db_instance.orders"],
    ["net", "module", "net", "module.net"],
  ])("reports the state address of an unquoted label (%s, %s, %s)", async (name, kind, labels, address) => {
    const main =
      kind === "module"
        ? MAIN.replace('module "net"', `module ${labels}`)
        : MAIN.replace('resource "aws_db_instance" "orders"', `resource ${labels}`);
    await withProject({ ...FILES, "main.tf": main }, async (root) => {
      const indexed = byEngine("unquoted Terraform labels", false, true);
      const session = createAgentSession({ root });
      const { symbols } = await workspaceSymbolsWithSession(session, { root, query: name });
      const target = symbols.find((symbol) => symbol.kind === kind && symbol.location.file === "main.tf");
      expect(!!target).toBe(indexed);
      if (!target) return;
      const rename = await previewRenameWithSession(session, { root, handle: target.handle, newName: "fresh_name" });
      expect(rename.safe).toBe(false);
      expect(rename.conflicts).toEqual([
        expect.objectContaining({
          reason: "recreates_resource",
          message: expect.stringContaining(`from = ${address}`),
        }),
      ]);
      expect(rename.edits.map(({ oldText, range }) => [oldText, range.start.line])).toEqual([
        [name, kind === "module" ? 4 : 1],
        [name, 12],
      ]);
    });
  });

  it.skipIf(!PREFERS_RUST)(
    "keeps ephemeral resources and actions apart from a managed resource with the same name",
    async () => {
      const main = [
        'ephemeral "random_password" "main" { length = 8 }',
        'action "aws_lambda_invoke" "main" {}',
        'output "secret" {',
        "  value = ephemeral.random_password.main.result",
        "  ephemeral = true",
        "}",
        'resource "terraform_data" "main" {',
        "  lifecycle {",
        "    action_trigger {",
        "      events = [after_create]",
        "      actions = [action.aws_lambda_invoke.main]",
        "    }",
        "  }",
        "}",
        'output "id" { value = terraform_data.main.id }',
        "",
      ].join("\n");
      await withProject({ "main.tf": main }, async (root) => {
        const site = (line: number) => ({ file: "main.tf", line, token: "main" });
        const answer = await probeAnswers(root, await coldSnapshot(root), {
          uses: [4, 11, 15].map(site),
          declarations: [1, 2, 7].map(site),
          rename: true,
        });
        const password = ["main.tf:1:30", "main.tf:4:37"];
        const action = ["main.tf:11:43", "main.tf:2:29"];
        const resource = ["main.tf:15:38", "main.tf:7:28"];
        expect(answer.gotos).toEqual(["main.tf:1:30", "main.tf:2:29", "main.tf:7:28"]);
        expect(answer.references).toEqual(
          [password, action, resource].map((sites) => ({ coverage: "complete", sites })),
        );
        expect(answer.renames).toEqual([
          { safe: true, sites: password },
          { safe: true, sites: action },
          { safe: false, sites: resource },
        ]);
      });
    },
  );
  it("keeps a provider argument when repairing an existing input name", async () => {
    const main = 'module "net" {\n  source = "./net"\n  provider = "east"\n}\n';
    const child = 'variable "provider" {}\noutput "place" { value = var.provider }\n';
    await withProject({ "main.tf": main, "net/main.tf": child }, async (root) => {
      const rename = await preview(root, "provider", "variable", "net/main.tf");
      expect(rename.safe).toBe(true);
      expect(rename.edits.map(({ file, range }) => [file, range.start.line])).toEqual([
        ["main.tf", 3],
        ["net/main.tf", 1],
        ["net/main.tf", 2],
      ]);
    });
  });

  it("does not take a meta value for a declaration named count or self", async () => {
    const main = [
      'data "aws_caller_identity" "self" {}',
      'output "count" { value = data.aws_caller_identity.self.account_id }',
      'resource "terraform_data" "work" {',
      "  count = 1",
      "  input = count.index",
      "  lifecycle {",
      "    postcondition {",
      '      condition = self.id != ""',
      '      error_message = "Missing id"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    await withProject({ "main.tf": main }, async (root) => {
      for (const [name, kind, lines] of [
        ["self", "data", [1, 2]],
        ["count", "output", [2]],
      ] as const) {
        const rename = await preview(root, name, kind);
        expect(rename.safe).toBe(true);
        expect(rename.edits.map(({ range }) => range.start.line)).toEqual(lines);
      }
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
  it.each([
    ['resource "terraform_data" "r"', "", "module.net.vpc_id", ""],
    ['data "example_item" "d"', "", "module.net.vpc_id", ""],
    ['module "child"', '  source = "./other"\n', "module.net.vpc_id", ""],
    ['output "result"', "  value = 1\n", "module.net.vpc_id", ""],
    ['resource "terraform_data" "r"', "", "module.net[0].vpc_id", "count = 1"],
    ['resource "terraform_data" "r"', "", 'module.net["a"].vpc_id', "for_each = { a = 1 }"],
  ])("edits the output named by depends_on in %s (%s%s)", async (block, body, dependency, instances) => {
    const main = `module "net" {
  source = "./net"
  ${instances}
}
${block} {
  depends_on = [${dependency}]
${body}}
`;
    const child = 'output "vpc_id" { value = 1 }\n';
    await withProject({ "main.tf": main, "net/main.tf": child, "other/main.tf": child }, async (root) => {
      const answer = await probeAnswers(root, await coldSnapshot(root), {
        uses: [{ file: "main.tf", line: 6, token: "vpc_id" }],
        declarations: [{ file: "net/main.tf", line: 1, token: "vpc_id" }],
        rename: true,
      });
      const sites = [`main.tf:6:${17 + dependency.indexOf("vpc_id")}`, "net/main.tf:1:9"];
      expect(answer.gotos).toEqual(["net/main.tf:1:9"]);
      expect(answer.references).toEqual([{ coverage: "complete", sites }]);
      expect(answer.renames).toEqual([{ safe: true, sites }]);
    });
  });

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

/** Terraform loads `.tf.json` alongside HCL, although Codegraph does not index it as Terraform. */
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

  it.each<[string, string[], string[]]>([
    ["more.tf.json", ["more.tf.json"], ["more.tf.json"]],
    ["net/other.tf.json", [], ["net/other.tf.json"]],
    ["elsewhere/other.tf.json", [], []],
    [".hidden.tf.json", [], []],
  ])("checks JSON names only beside the declaration or a written use: %s", async (file, rootNames, childNames) => {
    await withProject(files({ output: { other: { value: 1 } } }, file), async (root) => {
      const index = await buildProjectIndex(root);
      expect([...index.byFile.values()].map(({ file }) => normalizePath(path.relative(root, file))).sort()).toEqual([
        "main.tf",
        "net/main.tf",
      ]);
      expect(await coverageOf(index, root, "main.tf", "region")).toBe("complete");
      expect(await coverageOf(index, root, "net/main.tf", "zone")).toBe("complete");
      for (const [location, name, names] of [
        ["main.tf", "region", rootNames],
        ["net/main.tf", "zone", childNames],
      ] as const) {
        const rename = await preview(root, name, "variable", location);
        expect(rename.safe).toBe(!names.length);
        expect(rename.unsafeSites.flatMap((site) => site.uncheckedFiles ?? [])).toEqual(names);
      }
    });
  });

  it("still resolves a JavaScript import of the JSON file", async () => {
    await withProject(
      {
        ...files({ locals: { site: "west" } }),
        "entry.ts": 'import data from "./more.tf.json";\nexport const site = data.locals.site;\n',
      },
      async (root) => {
        const index = await buildProjectIndex(root);
        const file = normalizePath(path.join(root, "entry.ts"));
        const answer = await goToDefinition(index, { file, line: 2, column: 21 });
        expect(answer).toMatchObject({
          status: "ok",
          definition: { file: normalizePath(path.join(root, "more.tf.json")), localName: "default" },
        });
      },
    );
  });

  it("refuses a rename beside a file of the module that Git ignores", async () => {
    for (const file of ["override.tf.json", "override.tf"]) {
      await withProject(
        { "main.tf": MAIN, "net/main.tf": NET, ".gitignore": "override.tf*\n", [file]: "{}" },
        async (root) => {
          runGit(root, ["init", "-q"]);
          const { safe, unsafeSites } = await preview(root, "region", "variable");
          expect(safe).toBe(false);
          expect(unsafeSites.flatMap((site) => site.uncheckedFiles ?? [])).toEqual([file]);
          const there = await preview(root, "zone", "variable", "net/main.tf");
          const besideUse = file === "override.tf.json";
          expect(there.safe).toBe(!besideUse);
          expect(there.unsafeSites.flatMap((site) => site.uncheckedFiles ?? [])).toEqual(besideUse ? [file] : []);
        },
      );
    }
  });
});

describe("Terraform module source updates", () => {
  it.each(["removed", "replaced by a file"])("warns about an indexed use whose folder was %s", async (state) => {
    const main = 'module "net" {\n  source = "../net"\n  region = "east"\n}\n';
    await withProject({ "net/main.tf": REGION, "live/main.tf": main }, async (root) => {
      const snapshot = await coldSnapshot(root);
      const folder = path.join(root, "live");
      await fsp.rename(folder, path.join(root, "moved"));
      if (state !== "removed") await fsp.writeFile(folder, "not a folder");
      const answer = await previewRenameInSnapshot(snapshot, { root, handle: "net/main.tf:1:11", newName: "area" });
      expect(answer.safe).toBe(false);
      expect(answer.edits.map(({ file, range }) => [file, range.start.line])).toEqual([
        ["net/main.tf", 1],
        ["net/main.tf", 6],
      ]);
      expect(answer.unsafeSites.map((site) => site.reason)).toEqual(["unresolved_reference"]);
      // The warning points at the missing file or lists it among the declaration's unchecked files.
      const [warning] = answer.unsafeSites;
      expect(warning!.uncheckedFiles ?? [warning!.location.file]).toEqual(["live/main.tf"]);
    });
  });

  it("keeps a variable and output complete when another called folder has no indexed files", async () => {
    const main = [
      'module "app" {',
      '  source = "./app"',
      '  name = "one"',
      "}",
      'module "elsewhere" {',
      '  source = "./missing"',
      '  name = "two"',
      "}",
      'output "first" { value = module.app.api_url }',
      'output "second" { value = module.elsewhere.api_url }',
      "",
    ].join("\n");
    const child = 'variable "name" {}\noutput "api_url" { value = var.name }\n';
    await withProject({ "main.tf": main, "app/main.tf": child }, async (root) => {
      const answer = await probeAnswers(root, await coldSnapshot(root), {
        uses: [9, 10].map((line) => ({ file: "main.tf", line, token: "api_url" })),
        declarations: [
          { file: "app/main.tf", line: 1, token: "name" },
          { file: "app/main.tf", line: 2, token: "api_url" },
        ],
        rename: true,
      });
      expect(answer.gotos).toEqual(["app/main.tf:2:9", "not_found"]);
      const sites = [
        ["app/main.tf:1:11", "app/main.tf:2:32", "main.tf:3:3"],
        ["app/main.tf:2:9", "main.tf:9:37"],
      ];
      expect(answer.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
      expect(answer.renames).toEqual(sites.map((sites) => ({ safe: true, sites })));
    });
  });

  it.skipIf(!PREFERS_RUST).each(["memory", "disk"] as const)(
    "redirects output references and renames after adding, removing and restoring an override (%s)",
    async (cache) => {
      const child = 'output "endpoint" { value = 1 }\n';
      const main = 'module "net" { source = "./first" }\noutput "show" { value = module.net.endpoint }\n';
      const override = 'module "net" { source = "./second" }\n';
      const files = { "main.tf": main, "first/main.tf": child, "second/main.tf": child };
      await withProject(files, async (root) => {
        const probe: ProbeSites = {
          uses: [{ file: "main.tf", line: 2, token: "endpoint" }],
          declarations: ["first/main.tf", "second/main.tf"].map((file) => ({ file, line: 1, token: "endpoint" })),
          rename: true,
          detail: true,
        };
        const open = () => createAgentSession({ root, buildOptions: { cache }, freshness: { policy: "check" } });
        const held = open();
        await held.loadProject();
        const changes = [
          [".dev_override.tf", true, false],
          ["dev_override.tf", true, true],
          ["dev_override.tf", false, false],
          [".override.tf", true, false],
          ["override.tf", true, true],
        ] as const;
        for (const [name, add, redirect] of changes) {
          const file = path.join(root, name);
          if (add) await fsp.writeFile(file, override);
          else await fsp.rm(file);
          held.markChanged?.();
          expect((await held.checkFreshness?.())?.state).toBe(name.startsWith(".") ? "fresh" : "stale");
          held.invalidate?.();
          const cold = await probeAnswers(root, await coldSnapshot(root), probe);
          expect(cold.gotos).toEqual([`${redirect ? "second" : "first"}/main.tf:1:9`]);
          expect(
            cold.renames.map((rename) => (typeof rename === "string" ? rename : [rename.safe, rename.sites.length])),
          ).toEqual(
            redirect
              ? [
                  [true, 1],
                  [true, 2],
                ]
              : [
                  [true, 2],
                  [true, 1],
                ],
          );
          const warm = await held.loadProject();
          const overrides = warm.files
            .filter((file) => file.endsWith("override.tf"))
            .map((file) => path.basename(file));
          expect(overrides).toEqual(redirect ? [name] : []);
          expect(await probeAnswers(root, warm, probe)).toEqual(cold);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, { cache });
            clearMemoryCache();
            expect(await probeAnswers(root, await open().loadProject(), probe)).toEqual(cold);
          }
        }
        if (cache === "disk") closeDiskCacheDatabase(root, { cache });
      });
    },
  );

  it("ignores hidden overrides and editor backups in discovery and rename safety", async () => {
    const main = 'module "net" { source = "./net" }\noutput "show" { value = module.net.id }\n';
    const bad = 'module "net" { source = "./missing" }\n';
    const files = {
      "main.tf": main,
      "net/main.tf": 'output "id" { value = 1 }\n',
      ".dev_override.tf": bad,
      "#override.tf#": bad,
      "override.tf~": bad,
    };
    await withProject(files, async (root) => {
      const index = await buildProjectIndex(root);
      expect([...index.byFile.values()].map(({ file }) => normalizePath(path.relative(root, file))).sort()).toEqual([
        "main.tf",
        "net/main.tf",
      ]);
      const rename = await preview(root, "id", "output", "net/main.tf");
      expect(rename.safe).toBe(true);
      expect(rename.edits.map(({ file }) => file).sort()).toEqual(["main.tf", "net/main.tf"]);
    });
  });
});
