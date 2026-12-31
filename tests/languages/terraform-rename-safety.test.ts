import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental, findReferences, supportForFile } from "../../src/index.js";
import { previewRenameWithSession } from "../../src/agent/rename-preview.js";
import { disposeSessionQueryIndex } from "../../src/agent/query-index/session-store.js";
import { searchCodegraphWithSession } from "../../src/agent/search.js";
import { createAgentSession } from "../../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../../src/agent/workspace-symbols.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import { normalizePath } from "../../src/util/paths.js";
import { createTempProjectRoot } from "../helpers/filesystem.js";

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

async function preview(root: string, name: string, kind: string, file = "main.tf") {
  const session = createAgentSession({ root, freshness: { policy: "check" } });
  const { symbols } = await workspaceSymbolsWithSession(session, { root, query: name });
  const target = symbols.find((symbol) => symbol.kind === kind && symbol.location.file === file);
  expect(target, `${kind} ${name}`).toBeDefined();
  return await previewRenameWithSession(session, { root, handle: target!.handle, newName: "fresh_name" });
}

describe("Terraform variables that a values file sets", () => {
  it("knows values files by their whole ending", () => {
    const languages = ["a.tfvars", "a.auto.TFVARS", "a.tfvars.json", "live/terragrunt.hcl"].map(
      (file) => supportForFile(file)?.id,
    );
    expect(languages).toEqual(Array(4).fill("terraform-values"));
    expect(["tfvars.json", "package.json", "job.nomad.hcl", "main.tf"].map((file) => supportForFile(file)?.id)).toEqual(
      [undefined, undefined, undefined, "terraform"],
    );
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

  it("finds a values file by the names that it sets, and shows no value", async () => {
    const values = 'db_password = "hunter2zebra"\ncert = <<EOT\nzebraKey=\nEOT\n';
    const files = { "main.tf": 'variable "db_password" {}\n', "a.tfvars": values };
    await withProject({ ...files, "b.tfvars.json": '{ "db_password": "hunter2zebra" }\n' }, async (root) => {
      for (const cache of ["off", "disk"] as const) {
        const session = createAgentSession({ root, buildOptions: { cache } });
        const find = (query: string) => searchCodegraphWithSession(session, { root, query, mode: "text" });
        const found = await find("db_password");
        expect(new Set(found.results.map(({ file }) => file))).toEqual(
          new Set(Object.keys(files).concat("b.tfvars.json")),
        );
        expect(JSON.stringify(found)).not.toContain("zebra");
        expect((await find("hunter2zebra")).results).toEqual([]);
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

  it.each<[string, Files, string | undefined]>([
    ["a script", { "deploy.py": 'print(outputs["vpc_id"])\n' }, "deploy.py:1:16"],
    ["a variable of the environment", { "deploy.py": 'env = {\n  "TF_VAR_vpc_id": 1\n}\n' }, "deploy.py:2:11"],
    ["a longer name", { "deploy.py": 'print(outputs["vpc_id_old"], my_vpc_id)\n' }, undefined],
    ["documentation", { "README.md": "Read the output `vpc_id`.\n" }, undefined],
  ])("looks for the name in other languages: %s", async (title, files, place) => {
    const main = 'variable "vpc_id" {}\n\nmodule "net" {\n  source = "./net"\n  id     = var.vpc_id\n}\n';
    const net = 'variable "id" {}\n\noutput "vpc_id" {\n  value = var.id\n}\n';
    await withProject({ "main.tf": main, "net/main.tf": net, ...files }, async (root) => {
      const index = await buildProjectIndex(root);
      for (const [kind, file] of [
        ["variable", "main.tf"],
        ["output", "net/main.tf"],
      ] as const) {
        const rename = await preview(root, "vpc_id", kind, file);
        // An output is no variable of the environment.
        const expected = kind === "output" && title.includes("environment") ? undefined : place;
        const sites = rename.unsafeSites.map(
          ({ reason, location: { file, range } }) => `${reason} ${file}:${range.start.line}:${range.start.column}`,
        );
        expect(sites).toEqual(expected ? [`unaccounted_occurrence ${expected}`] : []);
        expect(rename.safe).toBe(!expected);
      }
      expect(await coverageOf(index, root, "main.tf", "vpc_id")).toBe("complete");
      expect(await coverageOf(index, root, "net/main.tf", "vpc_id")).toBe("complete");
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
    });
  });
});
