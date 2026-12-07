import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import type { ImportBinding } from "../../indexer/import-types.js";
import { maskImportBindingTrivia } from "../../indexer/imports/binding-ranges.js";
import {
  inferPhpQualifiedReferenceImportType,
  isPhpConstantRead,
  isPhpQualifiedReferenceNode,
  normalizePhpQualifiedReference,
} from "../../indexer/navigation-php.js";
import { parsePhpImportStatement } from "../../languages/import-statement-parsers.js";
import { getNativeSyntaxTreeExecution } from "../../native/tree-sitter-native.js";
import { ProjectedSyntaxTree } from "../../native/projected-tree.js";
import { sliceText, toRange } from "../../util/ast.js";
import type { ModuleSpecifier } from "../../util/specifiers.js";
import type { SpecifierCollectionHooks } from "../../util/resolution/language-policy-types.js";

/** Namespace imports can name a prefix even when there is no definition of that prefix itself. */
function phpNamespaceImports(source: string, root: SyntaxNodeLike): ImportBinding[] {
  const imports: ImportBinding[] = [];
  const collect = (container: SyntaxNodeLike): void => {
    for (const node of container.namedChildren) {
      if (node.type === "namespace_definition") {
        const body = node.childForFieldName("body");
        if (body) collect(body);
      }
      if (node.type !== "namespace_use_declaration") continue;
      const statement = maskImportBindingTrivia(sliceText(node, source), "php");
      for (const binding of parsePhpImportStatement(statement)) {
        if (binding.kind !== "named" || binding.importType !== "class") continue;
        imports.push({
          kind: "named",
          mechanism: "php",
          from: binding.from,
          imported: binding.imported,
          local: binding.local,
          localRange: toRange(node),
        });
      }
    }
  };
  collect(root);
  return imports;
}

const PHP_CLASS_SPECIFIER_EXPRESSIONS: Readonly<Record<string, true>> = {
  object_creation_expression: true,
  scoped_call_expression: true,
  scoped_property_access_expression: true,
  class_constant_access_expression: true,
};

function extractPhpQualifiedSpecifiersFromTree(source: string, tree: SyntaxTreeLike, output: ModuleSpecifier[]): void {
  const root = tree.rootNode;
  let imports: ImportBinding[] | undefined;
  let qualifiedNames: Map<string, string | null> | undefined;
  const seen = new Map<string, ModuleSpecifier>();
  const walk = (node: SyntaxNodeLike): void => {
    if (isPhpQualifiedReferenceNode(node)) {
      const parent = node.parent;
      if (!parent) return;
      const existingClassForm =
        parent.type === "named_type" ||
        (PHP_CLASS_SPECIFIER_EXPRESSIONS[parent.type] && parent.namedChildren[0]?.id === node.id);
      const role = existingClassForm ? "class" : inferPhpQualifiedReferenceImportType(node);
      if (!role && !isPhpConstantRead(node)) return;
      const phpImportType = role ?? "const";
      const raw = sliceText(node, source);
      let spec: string | null = raw;
      if (!raw.startsWith("\\")) {
        const names = (qualifiedNames ??= new Map());
        const cached = names.get(raw);
        if (cached === undefined) {
          imports ??= phpNamespaceImports(source, root);
          spec = normalizePhpQualifiedReference(raw, source, tree, node, imports);
          names.set(raw, spec);
        } else {
          spec = cached;
        }
      }
      if (!spec) return;
      const key = `${phpImportType}::${raw}::${spec}`;
      const previous = seen.get(key);
      if (previous) {
        // A newly collected occurrence must not hide a class dependency the graph already reported.
        if (existingClassForm && previous.dropIfUnresolved) {
          delete previous.dropIfUnresolved;
          if (raw === spec) delete previous.nameOnly;
        }
        return;
      }
      const entry: ModuleSpecifier = {
        spec,
        ...(raw !== spec ? { raw } : {}),
        phpImportType,
        ...(!existingClassForm || raw !== spec ? { nameOnly: true } : {}),
        // Keep existing external class edges. New dependency forms need a proven file target.
        ...(existingClassForm ? {} : { dropIfUnresolved: true }),
      };
      seen.set(key, entry);
      output.push(entry);
      return;
    }
    if (node.type === "namespace_use_declaration") return;
    for (const child of node.namedChildren) walk(child);
  };
  for (const node of root.namedChildren) {
    // Two declarations of the same namespace can bind different aliases. A
    // braced namespace also stops contributing its name after the closing brace.
    const namespace = node.type === "namespace_definition";
    if (namespace) qualifiedNames = undefined;
    walk(node);
    if (namespace && node.childForFieldName("body")) qualifiedNames = undefined;
  }
}

export const PHP_SPECIFIER_COLLECTION: SpecifierCollectionHooks = {
  prependSpecifiers(support, source, options, output) {
    const tree =
      options?.tree ??
      (() => {
        const execution = getNativeSyntaxTreeExecution(source, support);
        return execution.tree ? new ProjectedSyntaxTree(source, execution.tree) : null;
      })();
    if (tree) extractPhpQualifiedSpecifiersFromTree(source, tree, output);
  },
  statement(stmtText, _source, file, _startIndex, output) {
    for (const parsed of parsePhpImportStatement(stmtText, file)) {
      output.push({
        spec: parsed.from,
        typeOnly: false,
        ...(parsed.kind === "named" ? { phpImportType: parsed.importType } : {}),
      });
    }
    return true;
  },
};
