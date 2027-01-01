/** Ruby files that only the trial of the Rust rules lists: templates, which nobody reads, and files known by their names. */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildProjectIndex, findReferences, type ProjectIndex } from "../src/index.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

// Which files are Ruby is decided when the languages are registered.
vi.hoisted(() => {
  process.env.CODEGRAPH_ENGINE = "rust";
  process.env.CODEGRAPH_RUST_RUBY = "1";
});

const FILES: Record<string, string> = {
  "app/plan.rb":
    "class Plan\n  def title = 1\n  def ready? = 2\n  def hidden = 3\n  def self.all = 4\n  def set = @size = 5\nend\n",
  "app/use.rb": "Plan.new.title\nPlan.new.hidden\nPlan.new.ready?\n",
  "app/views/show.html.erb": "<h1><%= @plan.title if ready? %></h1>\n<b><%= @size %></b>\n",
  Rakefile: "Plan.all\n",
  "notes/hidden": "hidden\n",
};

describe("Ruby files without a parser or an extension", () => {
  let root = "";
  let index: ProjectIndex;

  beforeAll(async () => {
    root = await createTempProjectRoot(
      "cg-ruby-templates-",
      Object.entries(FILES).map(([file, contents]) => ({ path: file, contents })),
    );
    index = await buildProjectIndex(root, { cache: "off", logLevel: "silent" });
  });
  afterAll(() => vi.unstubAllEnvs());

  async function usesOf(name: string): Promise<string[]> {
    const file = normalizePath(path.join(root, "app/plan.rb"));
    const def = index.byFile.get(fileIdentityKey(file))!.locals.find(({ localName }) => localName === name);
    const line = FILES["app/plan.rb"]!.split("\n").findIndex((text) => text.includes(name));
    const column = FILES["app/plan.rb"]!.split("\n")[line]!.indexOf(name) + 1;
    const found = await findReferences(index, def ? { def } : { file, line: line + 1, column });
    if (found.status !== "ok") throw new Error(found.reason);
    const files = found.references.map((each) => normalizePath(path.relative(root, each.file)));
    return [found.referenceCoverage.state, ...new Set(files)];
  }

  it("leaves a list open for a name that a template spells", async () => {
    expect(await usesOf("title")).toEqual(["partial", "app/plan.rb", "app/use.rb"]);
    expect(await usesOf("ready?")).toEqual(["partial", "app/plan.rb", "app/use.rb"]);
    expect(await usesOf("@size")).toEqual(["partial", "app/plan.rb"]);
    expect(await usesOf("hidden")).toEqual(["complete", "app/plan.rb", "app/use.rb"]);
  });

  it("reads a Rakefile like any other Ruby file", async () => {
    expect(await usesOf("all")).toEqual(["complete", "Rakefile", "app/plan.rb"]);
  });
});
