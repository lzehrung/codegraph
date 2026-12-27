import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { sfcExternalScriptGraph } from "./sfc-graph.js";
import { SCRIPT_BLOCK_IDENTIFIER_VALIDATION } from "./ecmascript-imports.js";

export const VUE_DEF: LanguageDefinition = {
  id: "vue",
  extensions: [".vue"],
  rustEngineManifests: "node-package",
  identifierValidation: SCRIPT_BLOCK_IDENTIFIER_VALIDATION,
  structure: {
    blocks: [
      { type: "template_element", captureId: "template", kind: "element" },
      { type: "script_element", captureId: "script", kind: "element" },
      { type: "style_element", captureId: "style", kind: "element" },
    ],
    splitPoints: ["template_element", "script_element", "style_element"],
    comments: ["comment"],
  },
  graph: sfcExternalScriptGraph(),
  nodeTypes: {
    identifier: ["attribute_value"],
  },
};
registerLanguage(VUE_DEF);
