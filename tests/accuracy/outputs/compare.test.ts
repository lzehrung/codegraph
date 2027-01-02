import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compareOutputs } from "../../../scripts/accuracy/outputs/compare.mjs";

const families = ["csharp", "rust"] as const;

it.each(families)(
  "compares identical %s outputs in either mode before and after an edit",
  async (project) => {
    const dist = fileURLToPath(new URL("../../../dist/", import.meta.url));
    const root = fileURLToPath(new URL(`./cases/${project}/`, import.meta.url));
    const plan = JSON.parse(fs.readFileSync(new URL(`./${project}-plan.json`, import.meta.url), "utf8"));
    const output = await compareOutputs(root, plan, { dist, engine: "typescript" }, { dist, engine: "rust" });
    expect(output.warm).toEqual([{}, {}]);
    expect(output.disk).toEqual([{}, {}]);
    expect(output.engines.map((route) => route[project]?.engine)).toEqual(["rust", "rust"]);
    expect(output.before).toEqual({});
    expect(output.after).toEqual({});
  },
  20_000,
);
