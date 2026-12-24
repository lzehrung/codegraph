import { expect } from "vitest";
import { buildProjectIndex, findReferences, goToDefinition, type ProjectIndex } from "../../src/index.js";
import { withBatch3Fixture } from "./csharp-java-batch3-fixture.js";
import { probeAnswers, requestAt, siteOf, snapshotOf } from "./warm-builds.js";

export const PYTHON_ATTRIBUTE_SOURCES = {
  "repo.py": "class Repo:\n    limit: int = 10\n    def save(self): pass\n",
  "decoy.py": "class Repo:\n    limit: int = 99\n    def save(self): pass\n",
  "svc.py": [
    "from __future__ import annotations",
    "from decoy import Repo as Other",
    "from typing import Optional, TYPE_CHECKING",
    "if TYPE_CHECKING:",
    "    from repo import Repo",
    "class Svc:",
    "    repo: Optional[Repo] = None",
    "    decoy: Other",
    "    def run(self):",
    "        if self.repo:",
    "            self.repo.save()",
    "        self.decoy.save()",
    "        return self.repo.limit",
    "def exercise(s: Svc): s.repo.save()",
    "",
  ].join("\n"),
};

const uses = [11, 12, 14].map((line) => ({ file: "svc.py", line, token: "save" }));
const declarations = ["repo.py", "decoy.py"].map((file) => ({ file, line: 3, token: "save" }));
const limit = { file: "svc.py", line: 13, token: "limit" };

export async function pythonAttributeAnswers(root: string, index: ProjectIndex) {
  return probeAnswers(root, await snapshotOf(root, index), {
    uses: [...uses, limit],
    declarations,
    rename: true,
    detail: true,
  });
}

export async function expectPythonAttributeConsumers() {
  await withBatch3Fixture("cg-python-attribute-consumers-", PYTHON_ATTRIBUTE_SOURCES, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const answers = await pythonAttributeAnswers(root, index);
    expect(answers.gotos).toEqual(["repo.py:3:9", "decoy.py:3:9", "repo.py:3:9", "repo.py:2:5"]);
    expect(answers.calls).toEqual([
      "svc.py:exercise -> repo.py:save @svc.py:14:30",
      "svc.py:run -> decoy.py:save @svc.py:12:20",
      "svc.py:run -> repo.py:save @svc.py:11:23",
    ]);
    expect(answers.uses).toContain("svc.py:run -> repo.py:limit @svc.py:13:26");
    expect(answers.uses?.filter((edge) => edge.includes(" -> decoy.py:limit"))).toEqual([]);
    expect(answers.renames).toMatchObject([
      { safe: true, sites: ["repo.py:3:9", "svc.py:11:23", "svc.py:14:30"] },
      { safe: true, sites: ["decoy.py:3:9", "svc.py:12:20"] },
    ]);
  });
}

export async function expectPythonAttributeGoto() {
  await withBatch3Fixture("cg-python-attribute-goto-", PYTHON_ATTRIBUTE_SOURCES, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const expected = ["repo.py:3:9", "decoy.py:3:9", "repo.py:3:9", "repo.py:2:5"];
    for (const [i, use] of [...uses, limit].entries()) {
      const actual = await goToDefinition(index, await requestAt(root, use));
      expect(actual.status === "ok" && siteOf(root, actual.definition.file, actual.definition.range)).toBe(expected[i]);
    }
  });
}

export async function expectPythonAttributeReferences() {
  await withBatch3Fixture("cg-python-attribute-references-", PYTHON_ATTRIBUTE_SOURCES, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const expected = [
      ["repo.py:3:9", "svc.py:11:23", "svc.py:14:30"],
      ["decoy.py:3:9", "svc.py:12:20"],
    ];
    for (const [i, declaration] of declarations.entries()) {
      const actual = await findReferences(index, await requestAt(root, declaration));
      expect(actual.status).toBe("ok");
      if (actual.status !== "ok") continue;
      expect(actual.referenceCoverage.state).toBe("complete");
      expect(actual.references.map(({ file, range }) => siteOf(root, file, range)).sort()).toEqual(expected[i]);
    }
  });
}
