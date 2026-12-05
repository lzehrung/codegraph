import type { LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";

export const SQL_DEF: LanguageDefinition = {
  id: "sql",
  extensions: [".sql", ".ddl", ".pgsql", ".mysql"],
  structure: {
    blocks: [
      { type: "statement", nameQuery: "(create_table)", captureId: "create", kind: "statement" },
      { type: "statement", nameQuery: "(create_view)", captureId: "create", kind: "statement" },
      { type: "statement", nameQuery: "(create_materialized_view)", captureId: "create", kind: "statement" },
      { type: "statement", nameQuery: "(create_index)", captureId: "create", kind: "statement" },
      { type: "statement", nameQuery: "(create_function)", captureId: "routine", kind: "function" },
      { type: "statement", nameQuery: "(create_trigger)", captureId: "routine", kind: "function" },
      { type: "statement", nameQuery: "(alter_table)", captureId: "alter", kind: "statement" },
      { type: "statement", nameQuery: "(drop_table)", captureId: "drop", kind: "statement" },
      { type: "statement", nameQuery: "(drop_view)", captureId: "drop", kind: "statement" },
      { type: "statement", nameQuery: "(drop_index)", captureId: "drop", kind: "statement" },
      { type: "statement", nameQuery: "(insert)", captureId: "write", kind: "statement" },
      { type: "statement", nameQuery: "(update)", captureId: "write", kind: "statement" },
      { type: "statement", nameQuery: "(delete)", captureId: "write", kind: "statement" },
      { type: "statement", nameQuery: "(select)", captureId: "select", kind: "statement" },
    ],
    splitPoints: [],
    comments: ["comment"],
  },
  graph: {
    // SQL has no import specifier node; statements are the only capture.
    imports: "(statement) @stmt",
    exports: "",
    locals: "",
    importBindings: "",
  },
  supportsCrossModuleSymbols: false,
};

registerLanguage(SQL_DEF);
