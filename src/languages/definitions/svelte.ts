import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { sfcExternalScriptGraph } from "./sfc-graph.js";
import { SCRIPT_BLOCK_IDENTIFIER_VALIDATION } from "./ecmascript-imports.js";

export const SVELTE_DEF: LanguageDefinition = {
  id: "svelte",
  extensions: [".svelte"],
  rustEngineManifests: "node-package",
  identifierValidation: SCRIPT_BLOCK_IDENTIFIER_VALIDATION,
  structure: {
    blocks: [
      { type: "script_element", captureId: "script", kind: "element" },
      { type: "style_element", captureId: "style", kind: "element" },
      { type: "element", captureId: "element", kind: "element" },
    ],
    splitPoints: ["script_element", "style_element"],
    comments: ["comment"],
  },
  graph: sfcExternalScriptGraph(),
  nodeTypes: {
    identifier: ["attribute_value"],
  },
};
registerLanguage(SVELTE_DEF);
