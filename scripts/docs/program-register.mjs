import { register } from "node:module";

// Loaded with `node --import`. The documentation generator passes the repository root in CODEGRAPH_DOC_ROOT.
register("./program-loader.mjs", import.meta.url, { data: { root: process.env.CODEGRAPH_DOC_ROOT } });
