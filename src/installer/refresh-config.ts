import { applyEdits, createScanner, getNodeValue, modify, parseTree, type Node, type ParseError } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import { isPlainRecord } from "../util/guards.js";

export type ConfigValue = string | number | boolean | readonly string[];
export type ConfigForm = {
  id: string;
  entry: readonly string[];
  fields: Readonly<Record<string, ConfigValue>>;
};

export type OwnedFieldDiff = { field: string; before?: ConfigValue; after?: ConfigValue };

export type ConfigRefresh =
  | { action: "not-installed" }
  | { action: "skipped"; fields: string[]; remedy: string }
  | { action: "unchanged"; form: string }
  | { action: "update"; form: string; content: string; diff: OwnedFieldDiff[] };

export const OPENCODE_LEGACY_ENTRY = ["mcp", "codegraph"] as const;
export const OPENCODE_ENTRY = ["mcp", "servers", "codegraph"] as const;

export function skipEditedFields(fields: string[]): ConfigRefresh {
  return {
    action: "skipped",
    fields,
    remedy:
      "Keep your settings and merge the current snippet manually, or restore the original installer fields and retry.",
  };
}

export function differingFields(actual: unknown, form: ConfigForm): string[] {
  const entry = form.entry.join(".");
  if (!isPlainRecord(actual)) return [entry];
  const fields: string[] = [];
  for (const [key, expected] of Object.entries(form.fields)) {
    const value = Object.hasOwn(actual, key) ? actual[key] : undefined;
    if (Array.isArray(expected) && Array.isArray(value)) {
      const index = expected.findIndex((item, offset) => item !== value[offset]);
      if (index !== -1) fields.push(`${entry}.${key}[${index}]`);
    } else if (!isDeepStrictEqual(value, expected)) {
      fields.push(`${entry}.${key}`);
    }
  }
  return fields;
}

export function planJsonConfigRefresh(
  source: string,
  current: ConfigForm,
  candidates: readonly ConfigForm[],
  allowComments: boolean,
): ConfigRefresh {
  if (!candidates.length || !source.trim()) return { action: "not-installed" };
  const root = parseRefreshJson(source, allowComments);
  const currentNode = configNode(root, current.entry);
  if (current.entry === OPENCODE_ENTRY) {
    const oldNode = configNode(root, OPENCODE_LEGACY_ENTRY);
    if (oldNode && currentNode) {
      return {
        action: "skipped",
        fields: [current.entry.join(".")],
        remedy:
          "Both OpenCode entries exist. Back up your settings and reconcile the entries manually before retrying.",
      };
    }
    const servers = configNode(root, ["mcp", "servers"]);
    if (oldNode && servers?.children?.some((property) => property.children?.[1]?.type !== "object")) {
      return {
        action: "skipped",
        fields: ["mcp.servers"],
        remedy: "An OpenCode setting already uses this name. Keep it and migrate Codegraph manually.",
      };
    }
  }
  let nearest: string[] | undefined;
  for (const previous of candidates) {
    const sameEntry = previous.entry === current.entry;
    const oldNode = sameEntry ? currentNode : configNode(root, previous.entry);
    if (!oldNode) continue;
    const oldValue = getNodeValue(oldNode) as unknown;
    const fields = differingFields(oldValue, previous);
    for (const key of Object.keys(current.fields)) {
      if (!Object.hasOwn(previous.fields, key) && uniqueProperty(oldNode, key)) {
        fields.push(`${previous.entry.join(".")}.${key}`);
      }
    }
    if (!fields.length) {
      // Duplicate owned fields are ambiguous even when their last parsed values match.
      for (const key of Object.keys(previous.fields)) uniqueProperty(oldNode, key);
      if (previous.id === current.id) return { action: "unchanged", form: current.id };
      const diff = diffConfigForms(previous, current);
      const content = sameEntry
        ? updateJsonArguments(source, oldNode, previous, current)
        : migrateOpenCodeEntry(source, oldNode);
      return { action: "update", form: current.id, content, diff };
    }
    if (!nearest || fields.length < nearest.length) nearest = fields;
  }
  if (nearest) return skipEditedFields(nearest);
  if (currentNode) return skipEditedFields([current.entry.join(".")]);
  return { action: "not-installed" };
}

function diffConfigForms(previous: ConfigForm, current: ConfigForm): OwnedFieldDiff[] {
  const oldEntry = previous.entry.join(".");
  const newEntry = current.entry.join(".");
  const diff: OwnedFieldDiff[] = [];
  if (oldEntry !== newEntry) diff.push({ field: "entry", before: oldEntry, after: newEntry });
  for (const [key, before] of Object.entries(previous.fields)) {
    const after = current.fields[key];
    if (isDeepStrictEqual(before, after)) continue;
    if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
      for (const [index, value] of before.entries()) {
        const updated = after[index] as string;
        if (value !== updated) diff.push({ field: `${newEntry}.${key}[${index}]`, before: value, after: updated });
      }
      continue;
    }
    if (after === undefined) diff.push({ field: `${oldEntry}.${key}`, before });
    else diff.push({ field: `${newEntry}.${key}`, before, after });
  }
  for (const [key, after] of Object.entries(current.fields)) {
    if (!Object.hasOwn(previous.fields, key)) diff.push({ field: `${newEntry}.${key}`, after });
  }
  return diff;
}

function updateJsonArguments(source: string, entry: Node, previous: ConfigForm, current: ConfigForm): string {
  // Cursor changed one installer-written argument. Edit only that token, not the user's argument suffix.
  const oldArgs = previous.fields.args as readonly string[];
  const newArgs = current.fields.args as readonly string[];
  const args = uniqueProperty(entry, "args")?.children?.[1]?.children ?? [];
  return applyEdits(
    source,
    oldArgs.flatMap((oldArg, index) => {
      if (oldArg === newArgs[index]) return [];
      const arg = args[index]!;
      return [{ offset: arg.offset, length: arg.length, content: JSON.stringify(newArgs[index]) }];
    }),
  );
}

function migrateOpenCodeEntry(source: string, entry: Node): string {
  const enabled = uniqueProperty(entry, "enabled")!;
  const [key, value] = enabled.children!;
  const disabled = applyEdits(source, [
    { offset: key!.offset, length: key!.length, content: '"disabled"' },
    { offset: value!.offset, length: value!.length, content: "false" },
  ]);
  const formattingOptions = jsoncFormattingOptions(source);
  const withCodemode = applyEdits(
    disabled,
    modify(disabled, [...OPENCODE_LEGACY_ENTRY, "codemode"], false, { formattingOptions }),
  );
  const updated = configNode(parseRefreshJson(withCodemode, true), OPENCODE_LEGACY_ENTRY)!;
  // Move the original property text, including user-added settings, trailing commas and comments.
  const payload = withCodemode.slice(updated.parent!.offset, updated.offset + updated.length);
  const withoutOld = removeJsonProperty(withCodemode, updated.parent!);
  const withDestination = applyEdits(withoutOld, modify(withoutOld, [...OPENCODE_ENTRY], null, { formattingOptions }));
  const destination = configNode(parseRefreshJson(withDestination, true), OPENCODE_ENTRY)!.parent!;
  return applyEdits(withDestination, [{ offset: destination.offset, length: destination.length, content: payload }]);
}

function removeJsonProperty(source: string, property: Node): string {
  const siblings = property.parent!.children!;
  const index = siblings.indexOf(property);
  const previous = siblings[index - 1];
  const end = property.offset + property.length;
  const scanner = createScanner(source, true);
  // Prefer removing the following delimiter, including a trailing comma. Delete only the comma,
  // not the comments or whitespace between it and this property.
  scanner.setPosition(end);
  scanner.scan();
  if (source[scanner.getTokenOffset()] !== "," && previous) {
    scanner.setPosition(previous.offset + previous.length);
    scanner.scan();
  }
  const edits = [{ offset: property.offset, length: property.length, content: "" }];
  if (source[scanner.getTokenOffset()] === ",") {
    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: "" });
  }
  return applyEdits(source, edits);
}

function parseRefreshJson(source: string, allowComments: boolean): Node {
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, { allowTrailingComma: allowComments, disallowComments: !allowComments });
  if (errors.length || root?.type !== "object") throw new Error("Fix the invalid client configuration and retry.");
  return root;
}

function configNode(root: Node, entry: readonly string[]): Node | undefined {
  let node: Node | undefined = root;
  for (const key of entry) {
    if (!node) break;
    if (node.type !== "object") throw new Error(`Restore ${entry.join(".")} to a config object and retry.`);
    node = uniqueProperty(node, key)?.children?.[1];
  }
  return node;
}

function uniqueProperty(object: Node, key: string): Node | undefined {
  let result: Node | undefined;
  for (const node of object.children ?? []) {
    if (node.children?.[0]?.value !== key) continue;
    if (result) throw new Error(`Remove duplicate ${key} fields before retrying.`);
    result = node;
  }
  return result;
}

export function jsoncFormattingOptions(source: string): { insertSpaces: boolean; tabSize: number; eol: string } {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const indentation = source.match(/\r?\n([ \t]+)\S/u)?.[1];
  let insertSpaces = true;
  let tabSize = 2;
  if (indentation?.startsWith("\t")) {
    insertSpaces = false;
    tabSize = 1;
  } else if (indentation) {
    tabSize = indentation.length;
  }
  return { insertSpaces, tabSize, eol };
}
