#!/usr/bin/env node
import { enableCliCompileCache } from "./cli/compile-cache.js";
import { markCliBootstrapActive } from "./cli/bootstrap.js";

// Before anything imports the bundled commands: V8 compiles that file again in every process that has no cache for it.
enableCliCompileCache();
markCliBootstrapActive();

if (process.argv[2] === "--codegraph-shared-owner" && process.send) {
  const { startSharedOwner } = await import("./cli/command-table.js");
  await startSharedOwner();
} else {
  const { main } = await import("./cli.js");
  void main();
}
