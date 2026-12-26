// Only the sealed go-answers runner loads or checks Go code. Ship a list of
// in-memory compiler requests, not one Docker process per declaration.
import fs from "node:fs";
import path from "node:path";
import { compileCorpus } from "../../maintainer/compile-corpus.mjs";
import { CHECK_TAG } from "./schema.mjs";

export async function checkViews(root, views) {
  const request = path.join(root, ".codegraph-renames.json");
  fs.writeFileSync(request, JSON.stringify(views), { flag: "wx" });
  try {
    let output = "";
    const status = await compileCorpus(["go-answers", root, CHECK_TAG], { out: (text) => (output += text) });
    if (status) throw new Error(`Sealed Go judge failed (exit ${status})`);
    const result = JSON.parse(output);
    if (result.length !== views.length) throw new Error("Missing Go view results");
    return result;
  } finally {
    fs.unlinkSync(request);
  }
}
