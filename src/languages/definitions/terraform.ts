import type { BlockDefinition, LanguageDefinition } from "../types.js";
import { registerLanguage } from "../registry.js";
import { terraformDeclarationForNameNode, TERRAFORM_IDENTIFIER_PATTERN } from "../terraform/syntax.js";

/** An anchored step between adjacent named nodes, such as block header parts; a comment may sit between them. */
const COMMENT_GAP = ". (comment)* .";

/** A chunk block, of kind `block`, for top-level block keywords that take `labels` labels; the last label names it. */
function labeledChunkBlock(keywords: readonly string[], labels: 1 | 2, captureId: string): BlockDefinition {
  const keywordList = keywords.map((keyword) => `"${keyword}"`).join(" ");
  const leading = labels === 2 ? ` ${COMMENT_GAP} (string_lit)` : "";
  return {
    type: "block",
    nameQuery: `. (identifier) @kw (#any-of? @kw ${keywordList})${leading} ${COMMENT_GAP} (string_lit (template_literal) @chunk.name) ${COMMENT_GAP} (block_start)`,
    captureId,
    kind: "block",
  };
}

/** A chunk block, of kind `block`, for an unlabeled top-level block keyword; the keyword names it. */
function unlabeledChunkBlock(keywords: readonly string[], captureId: string): BlockDefinition {
  const keywordList = keywords.map((keyword) => `"${keyword}"`).join(" ");
  return {
    type: "block",
    nameQuery: `. (identifier) @chunk.name (#any-of? @chunk.name ${keywordList}) ${COMMENT_GAP} (block_start)`,
    captureId,
    kind: "block",
  };
}

/**
 * Terraform (HCL) configuration. Symbols are top-level `variable`, `output`, `module`, `resource`,
 * and `data` blocks and `locals` attributes, named by their quoted label or attribute name. Inputs
 * (`variable`) and `output` values are a module's public interface. References and module calls
 * resolve in `src/languages/terraform/`, not through generic imports or member access.
 */
export const TERRAFORM_DEF: LanguageDefinition = {
  id: "terraform",
  rustEngineManifests: "none",
  hasDescriptions: true,
  extensions: [".tf"],
  referenceBlockPriorities: { block: 2 },
  identifierValidation: { pattern: TERRAFORM_IDENTIFIER_PATTERN },
  structure: {
    blocks: [
      labeledChunkBlock(["resource"], 2, "resource"),
      labeledChunkBlock(["data"], 2, "data"),
      labeledChunkBlock(["module"], 1, "module"),
      labeledChunkBlock(["variable"], 1, "variable"),
      labeledChunkBlock(["output"], 1, "output"),
      unlabeledChunkBlock(["locals"], "locals"),
      labeledChunkBlock(["provider", "check"], 1, "block"),
      labeledChunkBlock(["ephemeral"], 2, "block"),
      unlabeledChunkBlock(["terraform", "moved", "import", "removed"], "block"),
    ],
    splitPoints: [],
    comments: ["comment"],
  },
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier"],
  },
  // Terraform references resolve in src/languages/terraform/, so generic cross-module and member passes skip it.
  supportsCrossModuleSymbols: false,
  isDeclarationName: (node) => terraformDeclarationForNameNode(node) !== null,
};

registerLanguage(TERRAFORM_DEF);
