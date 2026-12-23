import { parseRustImportStatements } from "../../languages/import-statement-parsers.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import {
  extractRustModPathAttribute,
  isRustSuperSpecifier,
  rustLeadingAttributesIncludeCfgTest,
} from "../../util/resolution/rust.js";
import { isRustCfgTestStatement } from "../../util/rust-test-modules.js";
import { isExportedDeclaration } from "../declaration-visibility.js";
import type { DeclarationHooks, ModuleIndexHooks } from "../language-hook-types.js";
import { attemptParsePreparedFileContext } from "../parse-context.js";
import type { ExportEntry } from "../types.js";
import type { PublicSurfaceHooks } from "../public-surface-types.js";

export const rustPublicSurface: PublicSurfaceHooks = { kind: () => "content" };

export const rustModule: ModuleIndexHooks = {
  moduleResolutionSignature(prepared) {
    const native = prepared.syntaxTree;
    if (!native || native.kinds.includes("ERROR") || native.isMissing.includes(1)) return "unknown";
    if (!native.kinds.includes("mod_item")) return undefined;
    const parsed = (prepared.projectFactsParse ??= attemptParsePreparedFileContext(prepared)).parsed;
    if (!parsed) return "unknown";
    const declarations: string[] = [];
    const collect = (scope: SyntaxNodeLike, prefix: string): void => {
      for (const node of scope.namedChildren) {
        if (node.type !== "mod_item") continue;
        const name = node.childForFieldName("name")?.text;
        if (!name) continue;
        const attribute = extractRustModPathAttribute(prepared.source, name, node.startIndex);
        const testOnly = rustLeadingAttributesIncludeCfgTest(prepared.source, node.startIndex);
        const part = `${prefix}${JSON.stringify([name, attribute, testOnly])}`;
        const body = node.childForFieldName("body");
        if (body) collect(body, part);
        else declarations.push(part);
      }
    };
    collect(parsed.tree.rootNode, "");
    return declarations.length ? declarations.join("\n") : undefined;
  },
};

function writtenRustReexport(entry: { local: string; from: string; imported: string }): ExportEntry {
  return {
    type: "reexport",
    exportedAs: entry.local,
    fromModule: entry.from,
    moduleSpecifier: entry.from,
    sourceSpecifier: entry.imported,
    typeOnly: false,
  };
}

export const rustDeclarations: DeclarationHooks = {
  capturedUsingExport(node, source, imports, exports, support) {
    const atFileScope = node.parent?.type === "source_file";
    const inInlineModule = node.parent?.type === "declaration_list" && node.parent.parent?.type === "mod_item";
    if ((!atFileScope && !inInlineModule) || !isExportedDeclaration(support.id, node)) return;
    const statement = node.text;
    if (isRustCfgTestStatement(source, statement, node.startIndex)) return;
    const normalize = support.normalizeIdentifier;
    for (const entry of parseRustImportStatements(statement)) {
      if (entry.kind === "star" || entry.local === "_") continue;
      if (!atFileScope) {
        // A public inline binding may have callers, but does not publish a name at file scope.
        if (entry.kind === "member" && !entry.explicitAlias && isRustSuperSpecifier(entry.from)) {
          exports.push(writtenRustReexport(entry));
        }
        continue;
      }
      let fromModule: string | undefined;
      for (const binding of imports) {
        if (binding.from !== entry.from) continue;
        if (entry.kind === "member") {
          if (binding.kind !== "named" || normalize(binding.local) !== normalize(entry.local)) continue;
          if (normalize(binding.imported) !== normalize(entry.imported)) continue;
          const at = binding.importedRange?.start.index;
          if (at === undefined || at < node.startIndex || at >= node.endIndex) continue;
        } else {
          if (binding.kind !== "namespace" || normalize(binding.localNS) !== normalize(entry.local)) continue;
        }
        // A grouped `self` has no named range, so identical spellings must agree on the namespace.
        if (
          typeof binding.resolved !== "string" ||
          (fromModule !== undefined && fileIdentityKey(fromModule) !== fileIdentityKey(binding.resolved))
        ) {
          fromModule = undefined;
          break;
        }
        fromModule = binding.resolved;
        if (entry.kind === "member") break;
      }
      if (!fromModule) {
        // An inline module or an external crate has no file. The written path still lists the public name.
        if (entry.kind === "member") exports.push(writtenRustReexport(entry));
        continue;
      }
      const common = { exportedAs: entry.local, fromModule, moduleSpecifier: entry.from, typeOnly: false };
      if (entry.kind === "member") {
        exports.push({ type: "reexport", ...common, sourceSpecifier: entry.imported, forwardsImportBinding: true });
      } else {
        exports.push({ type: "namespaceReexport", ...common, forwardsImportBinding: true });
      }
    }
  },
};
