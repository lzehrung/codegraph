#!/usr/bin/env node
import { enableCliCompileCache } from "./cli/compile-cache.js";
import { markCliBootstrapActive } from "./cli/bootstrap.js";

// Before anything imports the bundled commands: V8 compiles that file again in every process that has no cache for it.
enableCliCompileCache();
markCliBootstrapActive();

const { main } = await import("./cli.js");
void main();
