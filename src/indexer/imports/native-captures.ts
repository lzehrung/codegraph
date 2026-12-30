import { buildByteToStringIndexMap, type ByteToStringIndexMap } from "../../native/byte-index.js";
import { capturesByName, capturesNamed, rangeFromNativeCapture } from "../../native/query-results.js";
import type { NativeCapture, NativeMatch } from "../../native/tree-sitter-native.js";
import { unquote } from "../../util/ast.js";
import type { CFamilyIncludeForm, RubyLoadForm } from "../../util/specifiers.js";
import { utf8ByteOffsetToStringIndex } from "../../util/rust-test-modules.js";
import type { ImportBinding } from "../types.js";
import { importCapture } from "../../languages/graph-captures.js";
import type { ImportResolver, LanguageSpecificImportContext, ResolvedImportTarget } from "./context.js";
import { appendImplicitImportBinding } from "./language-specific.js";
import { specifierExtractionPolicyFor } from "../../graphs/specifiers/language-specifiers.js";

type ImportCaptureExtractionContext = {
  source: string;
  languageId: string;
  isTypeOnly: (stmtText: string) => boolean;
  resolveFrom: ImportResolver;
  pushBinding: (binding: ImportBinding) => void;
  languageContext: LanguageSpecificImportContext;
  applyStatementOverride: (stmtText: string, typeOnly: boolean, statementStartIndex?: number) => Promise<boolean>;
};

function pushNamespaceBinding(
  context: ImportCaptureExtractionContext,
  caps: Record<string, NativeCapture | undefined>,
  from: string,
  resolved: ResolvedImportTarget,
  typeOnly: boolean,
  byteIndexMap: ByteToStringIndexMap,
): void {
  const namespaceCapture = importCapture(caps, "ns");
  if (!namespaceCapture) return;
  context.pushBinding({
    kind: "namespace",
    localNS: namespaceCapture.text,
    from,
    localRange: rangeFromNativeCapture(namespaceCapture, byteIndexMap),
    resolved,
    typeOnly,
  });
}

async function pushStandardBindings(
  context: ImportCaptureExtractionContext,
  match: NativeMatch,
  caps: Record<string, NativeCapture | undefined>,
  stmtText: string,
  from: string | undefined,
  typeOnly: boolean,
  byteIndexMap: ByteToStringIndexMap,
  statementStartIndex: number | undefined,
  includeForm: CFamilyIncludeForm | undefined,
  rubyLoadForm: RubyLoadForm | undefined,
): Promise<void> {
  if (!from) return;
  const resolved = await context.resolveFrom(from, undefined, {
    ...(includeForm ? { includeForm } : {}),
    ...(rubyLoadForm ? { rubyLoadForm } : {}),
  });
  const defaultCapture = importCapture(caps, "def");
  if (defaultCapture) {
    context.pushBinding({
      kind: "default",
      local: defaultCapture.text,
      from,
      localRange: rangeFromNativeCapture(defaultCapture, byteIndexMap),
      resolved,
      typeOnly,
    });
  }
  pushNamespaceBinding(context, caps, from, resolved, typeOnly, byteIndexMap);

  const inames = capturesNamed(match, "iname");
  const aliases = capturesNamed(match, "alias");
  for (let i = 0; i < inames.length; i++) {
    const imported = inames[i]!.text;
    const importedRange = rangeFromNativeCapture(inames[i]!, byteIndexMap);
    const aliasCapture = aliases[i];
    const alias = aliasCapture?.text ?? imported;
    context.pushBinding({
      kind: "named",
      local: alias,
      imported,
      from,
      ...(aliasCapture ? { explicitAlias: true } : {}),
      importedRange,
      localRange: aliasCapture ? rangeFromNativeCapture(aliasCapture, byteIndexMap) : importedRange,
      resolved,
      typeOnly,
    });
  }

  if (importCapture(caps, "wild")) {
    context.pushBinding({
      kind: "star",
      from,
      resolved,
      typeOnly,
      ...(includeForm ? { includeForm } : {}),
    });
    return;
  }

  if (!defaultCapture && !importCapture(caps, "ns") && !inames.length) {
    const aliasCapture = importCapture(caps, "alias");
    const alias = aliasCapture?.text;
    appendImplicitImportBinding(context.languageContext, {
      from,
      resolved,
      typeOnly,
      ...(includeForm ? { includeForm } : {}),
      ...(rubyLoadForm ? { rubyLoadForm } : {}),
      stmtText,
      ...(statementStartIndex !== undefined ? { stmtStartIndex: statementStartIndex, source: context.source } : {}),
      ...(alias ? { alias } : {}),
      ...(aliasCapture ? { localRange: rangeFromNativeCapture(aliasCapture, byteIndexMap) } : {}),
    });
  }
}

export async function collectNativeCaptureImportBindings(
  context: ImportCaptureExtractionContext,
  matches: NativeMatch[],
): Promise<void> {
  const byteIndexMap = buildByteToStringIndexMap(context.source);
  const collection = specifierExtractionPolicyFor(context.languageId).collect;
  const captureIncludeForm = collection?.includeForm;
  const methodLoadForm = collection?.loadForm;
  for (const match of matches) {
    const caps = capturesByName(match);
    const statementCapture = importCapture(caps, "stmt");
    const stmtText = statementCapture?.text ?? "";
    const statementTypeOnly = context.isTypeOnly(stmtText);
    const typeOnly = importCapture(caps, "type_kw") !== undefined || statementTypeOnly;
    const statementStartIndex =
      statementCapture !== undefined
        ? utf8ByteOffsetToStringIndex(context.source, statementCapture.start.index)
        : undefined;
    if (await context.applyStatementOverride(stmtText, statementTypeOnly, statementStartIndex)) {
      continue;
    }
    const fromCapture = importCapture(caps, "from");
    const from = fromCapture ? unquote(fromCapture.text) : undefined;
    // The extracted `from` drops delimiters, so an occurrence's literal/angle/macro form travels
    // separately. A bare C++ module import also has an unquoted target, but it is not an include.
    const includeForm = captureIncludeForm?.(stmtText, fromCapture?.text);
    const methodText = caps["method"]?.text;
    const rubyLoadForm = methodLoadForm?.(methodText);
    await pushStandardBindings(
      context,
      match,
      caps,
      stmtText,
      from,
      typeOnly,
      byteIndexMap,
      statementStartIndex,
      includeForm,
      rubyLoadForm,
    );
  }
}
