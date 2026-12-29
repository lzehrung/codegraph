import { describe, expect, it } from "vitest";
import { applyPreview, comparePreview } from "../../../scripts/accuracy/jvm/model.mjs";
import { compareClaims } from "../../../scripts/accuracy/shared/gate.mjs";
import { scoreView } from "../../../scripts/accuracy/shared/view-scorer.mjs";

type Place = [number, number, number];
const field: Place = [0, 1, 1];
const real: Place = [0, 2, 1];
const decoy: Place = [0, 3, 1];
const outside: Place = [0, 4, 1];
const undecided: Place = [0, 5, 1];
const files = ["Control.java"];
const site = (at: Place, targets: Place[], role = "name", unknown = false) => ({
  at,
  name: "value",
  role,
  targets,
  alternates: [],
  unknown,
  reason: unknown ? "missing dependency" : undefined,
});
const answers = {
  files,
  sites: [
    site(field, [field], "decl"),
    site(real, [field]),
    site(decoy, [decoy], "decl"),
    site(outside, []),
    site(undecided, [], "name", true),
  ],
  declarations: [{ at: field }, { at: decoy }],
};

const project = { id: "control", files: { "Control.java": "value\nvalue\nvalue\nvalue\nvalue\n" } };
const raw = (offset: number, name: string, role: string, target: number) => ({
  file: files[0],
  offset,
  name,
  role,
  status: "project",
  targets: [[files[0], target]],
  identity: "",
});
const before = {
  errors: [],
  sites: [raw(0, "value", "decl", 0), raw(6, "value", "name", 0), raw(12, "value", "decl", 12)],
};
type Edit = { start: Place; end: Place; before: string; after: string };
const edit = (at: Place, next: string): Edit => ({
  start: at,
  end: [at[0], at[1], at[2] + 5],
  before: "value",
  after: next,
});

async function evaluate(mutation?: "target" | "missing" | "extra" | "rename" | "unknown") {
  const score = await scoreView(
    answers,
    {
      definition(at: Place) {
        if (at === real) return mutation === "target" ? decoy : field;
        if (at === undecided) return mutation === "unknown" ? decoy : null;
        if (at === outside) return null;
        return at;
      },
      references(at: Place) {
        if (at === decoy) return { target: decoy, complete: true, sites: [] };
        const sites = mutation === "missing" ? [] : [real];
        if (mutation === "extra") sites.push(outside);
        if (mutation === "unknown") sites.push(undecided);
        return { target: field, complete: true, sites };
      },
      rename(at: Place, next: string) {
        if (at === decoy) return { safe: false };
        return {
          safe: true,
          edits: mutation === "rename" ? [edit(field, next)] : [edit(field, next), edit(real, next)],
        };
      },
    },
    (at: Place, name: string, next: string, edits: Edit[]) => {
      const request = { at, name, next, edits };
      const applied = applyPreview(project, request);
      if (applied.verdict) return applied;
      const stays = mutation === "rename";
      const nextUse = next.length + 1;
      const nextDecoy = nextUse + (stays ? name.length : next.length) + 1;
      const after = {
        errors: [],
        sites: [
          raw(0, next, "decl", 0),
          raw(nextUse, stays ? name : next, "name", stays ? nextDecoy : 0),
          raw(nextDecoy, name, "decl", nextDecoy),
        ],
      };
      return comparePreview(before, after, request, applied);
    },
  );
  return { reports: [{ project: "compiler-control", ...score }] };
}

const baseline = await evaluate();

describe("JVM compiler diagnostics after a rename", () => {
  const compare = (name: string, oldMessages: string[], errors: [number, string][]) => {
    const next = "renamed";
    const request = {
      at: field,
      name,
      next,
      edits: [{ start: field, end: [0, 1, name.length + 1], before: name, after: next }],
    };
    const applied = applyPreview({ files: { "Control.java": name + " f()" } }, request);
    const error = (offset: number, message: string) => ({ file: files[0], offset, code: "missing", message });
    return comparePreview(
      { errors: oldMessages.map((message) => error(name.length + 1, message)), sites: [raw(0, name, "decl", 0)] },
      { errors: errors.map(([offset, message]) => error(offset, message)), sites: [raw(0, next, "decl", 0)] },
      request,
      applied,
    );
  };

  it.each([
    ["match", "both method parse(String) and method parse(File) match"],
    ["out", "package org.apache.commons.io.output does not exist"],
  ])("recognizes unchanged diagnostics containing %s at a shifted column", (name, message) => {
    expect(compare(name, [message], [[8, message]])).toEqual({ verdict: "equivalent" });
  });

  it("accepts a renamed identifier in an existing message, but consumes the old error only once", () => {
    expect(compare("out", ["missing out"], [[8, "missing renamed"]])).toEqual({ verdict: "equivalent" });
    expect(
      compare(
        "out",
        ["missing out"],
        [
          [8, "missing renamed"],
          [8, "missing out"],
        ],
      ),
    ).toMatchObject({
      verdict: "falseSafe",
      errors: [{ at: [1, 9], message: "missing renamed" }],
    });
  });

  it("rejects a duplicate at another location and a different error at the original location", () => {
    expect(
      compare(
        "out",
        ["missing f"],
        [
          [8, "missing f"],
          [9, "missing f"],
        ],
      ),
    ).toMatchObject({
      verdict: "falseSafe",
      errors: [{ at: [1, 10], message: "missing f" }],
    });
    expect(compare("out", ["missing f"], [[8, "missing g"]])).toMatchObject({
      verdict: "falseSafe",
      errors: [{ at: [1, 9], message: "missing g" }],
    });
  });
});

describe("JVM claim gate", () => {
  it.each([
    ["target", "definition"],
    ["missing", "omittedSite"],
    ["extra", "completeSite"],
    ["rename", "rename"],
  ] as const)("rejects a %s regression", async (mutation, question) => {
    expect(compareClaims(baseline, await evaluate(mutation))).toContainEqual(
      expect.objectContaining({
        kind: "gainedWrong",
        question,
      }),
    );
  });

  it("does not count a use the compiler cannot bind, even when a neighbor has a definite answer", async () => {
    const engine = await evaluate("unknown");
    expect(compareClaims(baseline, engine)).toEqual([]);
    expect(engine.reports[0].counts.claimsUnknown).toBe(1);
    expect(engine.reports[0].refCounts.unknownSites).toBe(1);
    expect(engine.reports[0].renameCounts.exact).toBe(1);
  });
});
