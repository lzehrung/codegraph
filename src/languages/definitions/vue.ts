import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { sfcExternalScriptGraph } from "./sfc-graph.js";

export const VUE_DEF: LanguageDefinition = {
  id: "vue",
  extensions: [".vue"],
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
