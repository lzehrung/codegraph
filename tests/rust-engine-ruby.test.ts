/** Ruby programs as a user of the library sees them. Ruby itself ran each one and said which definition answers. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { goToDefinition, symbolId } from "../src/index.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import type { ProjectIndex } from "../src/index.js";
import {
  coldSnapshot,
  probeAnswers,
  REOPENED,
  requestAt,
  WARM_BUILDS,
  writeFiles,
  type Site,
  type WarmBuild,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

beforeEach(() => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await roots.cleanup();
});

type Program = { files: Record<string, string>; uses: Site[]; declarations: Site[] };

/** Where each use leads and how sure that is, each list with its coverage and its rename, and the calls. */
async function answersTo({ files, uses, declarations }: Program) {
  const root = await roots.create("cg-rust-engine-ruby-");
  await writeFiles(root, files);
  const snapshot = await coldSnapshot(root);
  const { gotos, references, renames, calls } = await probeAnswers(root, snapshot, {
    uses,
    declarations,
    rename: true,
  });
  const sure: string[] = [];
  for (const [at, use] of uses.entries()) {
    const found = await goToDefinition(snapshot.index, await requestAt(root, use));
    sure.push(`${gotos[at]} ${found.status === "ok" ? found.provenance?.confidence : ""}`.trim());
  }
  const lists = references.map((list, at) => {
    const rename = renames[at]!;
    if (typeof list === "string" || typeof rename === "string") return String(list);
    return [list.coverage, rename.safe ? "safe" : "unsafe", ...list.sites].join(" ");
  });
  return { gotos: sure, lists, calls };
}

describe("words that make Ruby methods", () => {
  it("gives a method that a word makes for the class to the class alone", async () => {
    const answers = await answersTo({
      files: {
        "base.rb": "class Base\n  def badge = 1\nend\n",
        "account.rb": 'require_relative "base"\nclass Account < Base\n  define_singleton_method(:badge) { 2 }\nend\n',
        "main.rb":
          'require_relative "account"\ndef of_object = Account.new.badge\ndef of_class = Account.badge\nputs of_object, of_class\n',
      },
      uses: [2, 3].map((line) => ({ file: "main.rb", line, token: "badge" })),
      declarations: [
        { file: "base.rb", line: 2, token: "badge" },
        { file: "account.rb", line: 3, token: "badge" },
      ],
    });
    expect(answers).toEqual({
      gotos: ["base.rb:2:7 high", "account.rb:3:28 high"],
      lists: ["complete safe base.rb:2:7 main.rb:2:29", "complete unsafe account.rb:3:28 main.rb:3:24"],
      calls: ["main.rb:of_class -> account.rb:badge @main.rb:3:24", "main.rb:of_object -> base.rb:badge @main.rb:2:29"],
    });
  });

  it.each([
    ["symbols", ":account, :tier, :plan", 35, "safe"],
    ["a string and symbols", '"account", :tier, :plan', 36, "safe"],
    ["strings", '"account", "tier", "plan"', 37, "unsafe"],
  ])("reads the names of a delegated method from %s", async (_name, words, column, rename) => {
    const answers = await answersTo({
      files: {
        "types.rb": "class Account\n  def tier = 1\nend\nclass Base\n  def tier = 2\nend\n",
        "user.rb": `require "forwardable"\nrequire_relative "types"\nclass User < Base\n  extend Forwardable\n  def_delegator ${words}\n  def account = Account.new\nend\n`,
        "main.rb": 'require_relative "user"\ndef own = User.new.tier\ndef handed = User.new.plan\nputs own, handed\n',
      },
      uses: [
        { file: "main.rb", line: 2, token: "tier" },
        { file: "main.rb", line: 3, token: "plan" },
      ],
      declarations: [
        { file: "types.rb", line: 5, token: "tier" },
        { file: "user.rb", line: 5, token: "plan" },
      ],
    });
    expect(answers.gotos).toEqual(["types.rb:5:7 high", `user.rb:5:${column} high`]);
    // A string that equals the name keeps every method of that name from a new one.
    expect(answers.lists[0]).toBe(`complete ${rename} main.rb:2:20 types.rb:5:7`);
    expect(answers.lists[1]).toMatch(new RegExp(`^complete \\w+ main\\.rb:3:23 user\\.rb:5:${column}$`, "u"));
    expect(answers.calls).toEqual(
      expect.arrayContaining([
        "main.rb:own -> types.rb:tier @main.rb:2:20",
        "main.rb:handed -> user.rb:plan @main.rb:3:23",
      ]),
    );
  });
});

describe("text that the Ruby grammar once lost", () => {
  // No parse error keeps a list open now. Even calls in the class go to the module it prepends first.
  it.each([
    { token: "evaluate_branch_nodes", caller: "calculate_node", line: 10, column: 5, first: 2, shadowed: 7 },
    { token: "calculate_node", caller: "calculate", line: 5, column: 29, first: 5, shadowed: 9 },
  ])(
    "includes the call of $token in the prepended method's list",
    async ({ token, caller, line, column, first, shadowed }) => {
      const { gotos, lists, calls } = await answersTo({
        files: {
          "discount.rb":
            "module Discount\n  def evaluate_branch_nodes(node)\n    super\n  end\n  def calculate_node(node)\n    super\n  end\nend\n",
          "calculator.rb":
            'require_relative "discount"\nclass Calculator\n  prepend Discount\n  def calculate(children)\n    children.each { |child| calculate_node(child) }\n  end\n  def evaluate_branch_nodes(node) = node\n  private\n  def calculate_node(node)\n    evaluate_branch_nodes(node)\n  end\nend\n',
        },
        uses: [{ file: "calculator.rb", line, token }],
        declarations: [
          { file: "discount.rb", line: first, token },
          { file: "calculator.rb", line: shadowed, token },
        ],
      });
      const site = `calculator.rb:${line}:${column}`;
      expect(gotos).toEqual([`discount.rb:${first}:7 high`]);
      expect(lists).toEqual([
        `complete unsafe ${site} discount.rb:${first}:7`,
        `complete unsafe calculator.rb:${shadowed}:7`,
      ]);
      expect(calls).toContain(`calculator.rb:${caller} -> discount.rb:${token} @${site}`);
    },
  );
  // Both readers use the grammar, so both have to find what stands below such a call.
  it.each(
    [
      [
        "a call that hands on a block without a name",
        '  def card(compact, &)\n    if compact\n      tag.div class: "card", &\n    else\n      tag.div class: "full", &\n    end\n  end\n',
      ],
      ["symbols of punctuation", "  def card(compact, &block)\n    [:$', :$`]\n  end\n"],
    ].flatMap(([name, text]) => ["rust", "typescript"].map((engine) => [name!, engine, text!] as const)),
  )("finds the method below %s, with the %s engine", async (_name, engine, text) => {
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    const view = `class CardView\n${text}  def caption\n    2\n  end\nend\n`;
    const line = view.split("\n").indexOf("  def caption") + 1;
    const { gotos, lists, calls } = await answersTo({
      files: {
        "card_view.rb": view,
        "other.rb": "class Other\n  def caption = 3\nend\n",
        "render.rb":
          'require_relative "card_view"\nrequire_relative "other"\ndef render\n  CardView.new.caption\nend\n',
      },
      uses: [{ file: "render.rb", line: 4, token: "caption" }],
      declarations: [
        { file: "card_view.rb", line, token: "caption" },
        { file: "other.rb", line: 2, token: "caption" },
      ],
    });
    expect(gotos[0]).toContain(`card_view.rb:${line}:7`);
    expect(lists).toEqual([
      `complete safe card_view.rb:${line}:7 render.rb:4:16`,
      expect.stringContaining("safe other.rb:2:7") as string,
    ]);
    expect(calls).toContain("render.rb:render -> card_view.rb:caption @render.rb:4:16");
  });
});

describe("names that a framework looks up", () => {
  it("takes the `let` of the nearest group of tests, and none of another group", async () => {
    const use = (line: number, file = "report_spec.rb"): Site => ({ file, line, token: "amount" });
    const answers = await answersTo({
      files: {
        "report_spec.rb":
          "RSpec.describe 'reports' do\n  let(:amount) { 1 }\n  context 'priority' do\n    let(:amount) { 2 }\n    it { expect(amount).to eq(2) }\n  end\n  context 'plain' do\n    it { expect(amount).to eq(1) }\n  end\nend\n",
        "other_spec.rb": "RSpec.describe 'orders' do\n  let(:amount) { 3 }\n  it { expect(amount).to eq(3) }\nend\n",
      },
      uses: [use(5), use(8), use(3, "other_spec.rb")],
      declarations: [use(4), use(2), use(2, "other_spec.rb")],
    });
    expect(answers.gotos).toEqual(["report_spec.rb:4:10 high", "report_spec.rb:2:8 high", "other_spec.rb:2:8 high"]);
    expect(answers.lists).toEqual([
      "complete unsafe report_spec.rb:4:10 report_spec.rb:5:17",
      "complete unsafe report_spec.rb:2:8 report_spec.rb:8:17",
      "complete unsafe other_spec.rb:2:8 other_spec.rb:3:15",
    ]);
  });

  it.each([
    [":authorize", "core.rb:2:7 low", "partial unsafe"],
    ["'authorize'", "core.rb:2:7 low", "partial unsafe"],
    [":authorise", "not_found", "complete safe"],
  ])("only expects a method behind `before_action %s`", async (word, found, list) => {
    const answers = await answersTo({
      files: {
        "core.rb": "class BaseController\n  def authorize = 1\nend\nclass OtherController\n  def authorize = 2\nend\n",
        "report.rb": `require_relative "core"\nclass ReportController < BaseController\n  before_action ${word}, only: :show\n  def show = authorize\nend\n`,
      },
      uses: [
        { file: "report.rb", line: 3, token: word.replaceAll(/\W/gu, "") },
        { file: "report.rb", line: 4, token: "authorize" },
      ],
      declarations: [2, 5].map((line) => ({ file: "core.rb", line, token: "authorize" })),
    });
    expect(answers.gotos).toEqual([found, "core.rb:2:7 high"]);
    expect(answers.lists[0]).toBe(`${list} core.rb:2:7 report.rb:4:14`);
    expect(answers.lists[1]).toMatch(/core\.rb:5:7$/u);
    expect(answers.calls).toEqual(["report.rb:show -> core.rb:authorize @report.rb:4:14"]);
  });
});

describe("a new name that Ruby reads as a word of its own", () => {
  it.each([
    ["headline", false],
    ["headline + 1", false],
    ["self.headline", true],
    ["Report.new.headline", true],
    ["send(:headline)", true],
  ])("is refused for a method that is called as `%s`", async (call, safe) => {
    const root = await roots.create("cg-rust-engine-ruby-words-");
    await writeFiles(root, { "report.rb": `class Report\n  def headline = 1\n  def show = ${call}\nend\n` });
    const snapshot = await coldSnapshot(root);
    const found = await goToDefinition(snapshot.index, { file: `${root}/report.rb`, line: 2, column: 7 });
    if (found.status !== "ok") throw new Error(found.reason);
    const rename = (newName: string) =>
      previewRenameInSnapshot(snapshot, { root, handle: symbolId(found.definition), newName });
    for (const word of ["class", "nil"]) expect((await rename(word)).safe, word).toBe(safe);
    expect((await rename("title")).safe).toBe(true);
  });
});

describe("the files that a Ruby file depends on", () => {
  it("are those of a new index after it was opened again and after the next edit", async () => {
    const root = await roots.create("cg-rust-engine-ruby-files-");
    const edges = (index: ProjectIndex): string[] =>
      index.graph.edges.map(({ from, to }) => JSON.stringify([from, to])).sort();
    const expectSame = async (build: WarmBuild["build"], count: number): Promise<void> => {
      const kept = edges(await build(root, { timings: {} }));
      expect(kept).toEqual(edges((await coldSnapshot(root)).index));
      expect(kept).toHaveLength(count);
    };
    await writeFiles(root, {
      "base.rb": "class Base; end\n",
      "other.rb": "class Other; end\n",
      "user.rb": "class User < Base; end\n",
      "late.rb": "class Late; end\n",
    });
    const disk = WARM_BUILDS.find(({ name }) => name.startsWith("disk"))!;
    await expectSame(REOPENED.build, 1);
    await expectSame(REOPENED.build, 1);
    await writeFiles(root, { "late.rb": "class Late < Other; end\n" });
    await expectSame(disk.build, 2);
  });
});
