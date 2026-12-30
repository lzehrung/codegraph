import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { previewRename } from "../src/agent/rename-preview.js";
import {
  findReferences,
  goToDefinition,
  symbolId,
  type FindReferencesResult,
  type ProjectIndex,
} from "../src/index.js";
import { buildProjectIndex, parseFile } from "../src/indexer.js";
import type { SyntaxNodeLike } from "../src/languages/types.js";
import { getLanguageById } from "../src/languages/registry.js";
import { supportForFile } from "../src/languages.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { RUST_ENGINE_MARKERS } from "./helpers/edge-corpus-rust-engine.js";
import { RUST_ENGINE } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

type MarkerKind = "def" | "ref" | "not-ref" | "not-ref-block" | "goto" | "coverage" | "rename" | "known-gap";
type CoverageState = "complete" | "partial";
type RenameSafety = "safe" | "unsafe";
type Marker = {
  kind: MarkerKind;
  id: string;
  file: string;
  line: number;
  markerSourceOffset: number;
  commentStart: number;
  commentEnd: number;
  state?: CoverageState;
  safety?: RenameSafety;
  doubt?: string;
  observed?: string;
};
type ParsedSource = Awaited<ReturnType<typeof parseFile>>;
type DefinitionSite = { file: string; line: number; column: number; name: string };
type Scenario = { language: string; root: string };

/** Comment prefixes per corpus directory; the directory name is the language. */
const commentPrefixes: Record<string, readonly string[]> = {
  typescript: ["//"],
  python: ["#"],
  csharp: ["//"],
  java: ["//"],
  kotlin: ["//"],
  go: ["//"],
  rust: ["//"],
  php: ["//"],
  ruby: ["#"],
  cpp: ["//"],
  c: ["//", "/*"],
  swift: ["//", "/*"],
  zig: ["//"],
  vue: ["//", "/*"],
  svelte: ["//", "/*"],
  scss: ["//", "/*"],
  terraform: ["#", "//", "/*"],
};
/** A language with fewer assertions is not covered. */
const MIN_ASSERTIONS_PER_LANGUAGE = 25;
const assertionKinds: Partial<Record<MarkerKind, true>> = {
  ref: true,
  "not-ref": true,
  "not-ref-block": true,
  goto: true,
  coverage: true,
  rename: true,
};
const markerPattern = /@(def|ref|not-ref-block|not-ref|goto|coverage|rename|known-gap)\s+([\w.-]+(?:=[\w$@?!=:#-]+)?)/g;
const markerTagPattern = /@(def|ref|not-ref-block|not-ref|goto|coverage|rename|known-gap)\b/g;

const sourceRuntime = { buildProjectIndex, findReferences, goToDefinition, previewRename, symbolId };
const buildOptions = { cache: "off" } as const;

async function navigationRuntime(): Promise<typeof sourceRuntime> {
  const dist = process.env.EDGE_CORPUS_DIST;
  if (!dist) return sourceRuntime;
  const indexEntry = pathToFileURL(path.resolve(dist, "index.js")).href;
  const agentEntry = pathToFileURL(path.resolve(dist, "agent.js")).href;
  // The caller selects a read-only build to replay; the default uses the test checkout's source.
  const { buildProjectIndex, findReferences, goToDefinition, symbolId }: Omit<typeof sourceRuntime, "previewRename"> =
    await import(/* @vite-ignore */ indexEntry);
  const { previewRename }: Pick<typeof sourceRuntime, "previewRename"> = await import(/* @vite-ignore */ agentEntry);
  return { buildProjectIndex, findReferences, goToDefinition, previewRename, symbolId };
}

function walkNodes(root: SyntaxNodeLike, visit: (node: SyntaxNodeLike) => void): void {
  visit(root);
  for (const child of root.namedChildren) walkNodes(child, visit);
}

function walkAllNodes(root: SyntaxNodeLike, visit: (node: SyntaxNodeLike) => void): void {
  visit(root);
  for (let index = 0; ; index++) {
    const child = root.child(index);
    if (!child) break;
    walkAllNodes(child, visit);
  }
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function discoverScenarios(samplesRoot: string): Promise<Scenario[]> {
  const languages = await fs.readdir(samplesRoot, { withFileTypes: true });
  const scenarios: Scenario[] = [];
  // EDGE_CORPUS_LANGS=csharp,go limits the run to those language directories while authoring scenarios.
  const only = process.env.EDGE_CORPUS_LANGS?.split(",").filter(Boolean);
  const languageDirectories = languages.filter((entry) => entry.isDirectory());
  const validNames = languageDirectories.map((entry) => entry.name).sort();
  const invalidNames = only?.filter((name) => !validNames.includes(name)) ?? [];
  if (invalidNames.length) {
    throw new Error(
      `Unknown EDGE_CORPUS_LANGS name(s): ${invalidNames.join(", ")}. Valid names: ${validNames.join(", ")}`,
    );
  }
  for (const language of languageDirectories.filter((entry) => !only?.length || only.includes(entry.name))) {
    const edgeRoot = path.join(samplesRoot, language.name);
    let entries;
    try {
      entries = await fs.readdir(edgeRoot, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) continue;
      throw error;
    }
    const childScenarios = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(edgeRoot, entry.name));
    scenarios.push(...childScenarios.map((root) => ({ language: language.name, root })));
    if (entries.some((entry) => entry.isFile())) scenarios.push({ language: language.name, root: edgeRoot });
  }
  return scenarios.sort((left, right) => left.root.localeCompare(right.root));
}

async function sourceFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(entryPath);
      // Manifests such as go.mod or Cargo.toml help resolution but carry no markers.
      else if (entry.isFile() && supportForFile(entryPath)) files.push(entryPath);
    }
  }
  await visit(root);
  return files.sort((left, right) => left.localeCompare(right));
}

function extractMarkers(parsed: ParsedSource, file: string, prefixes: readonly string[]): Marker[] {
  const language = getLanguageById(parsed.sup.id);
  if (!language) throw new Error(`Missing language definition for ${parsed.sup.id}`);
  const commentTypes = new Set(language.structure.comments);
  const markers: Marker[] = [];
  walkAllNodes(parsed.tree.rootNode, (node) => {
    if (!commentTypes.has(node.type)) return;
    const comment = node.text.trimStart();
    const commentPrefix = prefixes.find((prefix) => comment.startsWith(prefix));
    if (!commentPrefix) return;
    const line = parsed.source.split(/\r?\n/)[node.startPosition.row] ?? "";
    const beforeComment = line.slice(0, node.startPosition.column);
    const siteRow = beforeComment.trim() ? node.startPosition.row : node.endPosition.row + 1;
    const body = comment.slice(commentPrefix.length);
    for (const match of body.matchAll(markerPattern)) {
      const kind = match[1] as MarkerKind;
      const id = match[2] ?? "";
      const followingText = body.slice((match.index ?? 0) + match[0].length).trimStart();
      const stateMatch = kind === "coverage" ? /^(complete|partial)\b/.exec(followingText) : null;
      const safetyMatch = kind === "rename" ? /^(safe|unsafe)\b/.exec(followingText) : null;
      const observedMatch = kind === "known-gap" ? /(?:^|\s)observed=([\w./:-]+)/.exec(followingText) : null;
      const doubt = /^(?:partial|unsafe)\s+doubt=([\w./-]+:\d+:\d+)\b/.exec(followingText)?.[1];
      const markerPrefixLength = node.text.length - comment.length + commentPrefix.length + (match.index ?? 0);
      markers.push({
        kind,
        id,
        file,
        line: siteRow + 1,
        markerSourceOffset: node.startIndex + markerPrefixLength,
        commentStart: node.startIndex,
        commentEnd: node.endIndex,
        ...(stateMatch ? { state: stateMatch[1] as CoverageState } : {}),
        ...(safetyMatch ? { safety: safetyMatch[1] as RenameSafety } : {}),
        ...(doubt ? { doubt } : {}),
        ...(observedMatch ? { observed: observedMatch[1] } : {}),
      });
    }
  });
  return markers;
}
/**
 * Fails marker-like text that sits inside a comment node or an ERROR region but was not
 * extracted. Membership comes from parser node ranges only: comments are the language's
 * comment node types, and an ERROR region can hide a comment the grammar did not recover.
 */
function findUnextractedMarkerTags(parsed: ParsedSource, file: string, extracted: Marker[]): string[] {
  const language = getLanguageById(parsed.sup.id);
  if (!language) throw new Error(`Missing language definition for ${parsed.sup.id}`);
  const commentTypes = new Set(language.structure.comments);
  const ranges: Array<{ start: number; end: number }> = [];
  walkAllNodes(parsed.tree.rootNode, (node) => {
    if (commentTypes.has(node.type) || node.type === "ERROR")
      ranges.push({ start: node.startIndex, end: node.endIndex });
  });
  const extractedOffsets = new Set(extracted.map((marker) => marker.markerSourceOffset));
  const parsedMarkersByOffset = new Map<number, { kind: MarkerKind; id: string }>();
  for (const match of parsed.source.matchAll(markerPattern)) {
    parsedMarkersByOffset.set(match.index ?? -1, { kind: match[1] as MarkerKind, id: match[2] ?? "" });
  }

  const failures: string[] = [];
  for (const match of parsed.source.matchAll(markerTagPattern)) {
    const markerOffset = match.index ?? -1;
    if (extractedOffsets.has(markerOffset)) continue;
    const covered = ranges.some((range) => range.start <= markerOffset && markerOffset < range.end);
    if (!covered) continue;
    const kind = match[1] as MarkerKind;
    const sourceLine = parsed.source.slice(0, markerOffset).split(/\r?\n/).length;
    const parsedMarker = parsedMarkersByOffset.get(markerOffset);
    const id = parsedMarker?.kind === kind ? parsedMarker.id : "";
    failures.push(
      `${relativeFile(file)}:${sourceLine} @${kind}${id ? ` ${id}` : ""}: marker-like text was not extracted from a comment`,
    );
  }
  return failures;
}
function identifierNodesOnLine(parsed: ParsedSource, line: number): SyntaxNodeLike[] {
  const nodeTypes = new Set([
    ...parsed.sup.nodeTypes.identifier,
    ...(parsed.sup.nodeTypes.propertyIdentifier ?? []),
    ...(parsed.sup.nodeTypes.shorthandPropertyIdentifier ?? []),
    "field_identifier",
  ]);
  const nodes: SyntaxNodeLike[] = [];
  walkNodes(parsed.tree.rootNode, (node) => {
    if (nodeTypes.has(node.type) && node.startPosition.row + 1 === line) nodes.push(node);
  });
  return nodes;
}

function namedLeavesOnLine(parsed: ParsedSource, line: number): SyntaxNodeLike[] {
  const nodes: SyntaxNodeLike[] = [];
  walkNodes(parsed.tree.rootNode, (node) => {
    if (!node.namedChildren.length && node.startPosition.row + 1 === line) nodes.push(node);
  });
  return nodes;
}

function outermostNodeStartingOnLine(parsed: ParsedSource, line: number): SyntaxNodeLike | undefined {
  let selected: SyntaxNodeLike | undefined;
  walkNodes(parsed.tree.rootNode, (node) => {
    if (!selected && node !== parsed.tree.rootNode && node.startPosition.row + 1 === line) selected = node;
  });
  return selected;
}

function sourceLineRange(source: string, line: number): { start: number; end: number } | undefined {
  let start = 0;
  for (let currentLine = 1; currentLine < line; currentLine++) {
    const newline = source.indexOf("\n", start);
    if (newline < 0) return undefined;
    start = newline + 1;
  }
  let end = source.indexOf("\n", start);
  if (end < 0) end = source.length;
  if (end > start && source[end - 1] === "\r") end--;
  return { start, end };
}

function sourceWithoutMarkerComment(source: string, start: number, end: number, marker: Marker): string {
  const commentStart = Math.max(start, marker.commentStart);
  const commentEnd = Math.min(end, marker.commentEnd);
  if (commentStart >= commentEnd) return source.slice(start, end);
  return source.slice(start, commentStart) + source.slice(commentEnd, end);
}

function positionIsWithinNode(node: SyntaxNodeLike, line: number, column: number): boolean {
  const row = line - 1;
  const zeroBasedColumn = column - 1; // Reference ranges are 1-based; syntax positions are 0-based.
  if (row < node.startPosition.row || row > node.endPosition.row) return false;
  if (row === node.startPosition.row && zeroBasedColumn < node.startPosition.column) return false;
  return row !== node.endPosition.row || zeroBasedColumn < node.endPosition.column;
}
function relativeFile(file: string): string {
  return path.relative(process.cwd(), file).replaceAll("\\", "/");
}

function sameFile(left: string, right: string): boolean {
  return fileIdentityKey(left) === fileIdentityKey(right);
}

function matchesDefinition(
  result: { file: string; range: { start: { line: number } } },
  expected: DefinitionSite,
): boolean {
  return sameFile(result.file, expected.file) && result.range.start.line === expected.line;
}

async function observeRename(
  api: typeof sourceRuntime,
  index: ProjectIndex,
  root: string,
  target: DefinitionSite,
  requiredEdit: Marker,
): Promise<string> {
  const result = await api.goToDefinition(index, target);
  if (result.status !== "ok") return result.status;
  if (!matchesDefinition(result.definition, target)) return "wrong_target";
  const preview = await api.previewRename({
    root,
    handle: api.symbolId(result.definition),
    // The new name keeps the case, which makes a Go name exported.
    newName: /^\p{Lu}/u.test(result.definition.localName) ? "EdgeRenamed" : "edgeRenamed",
    buildOptions,
  });
  const file = path.relative(root, requiredEdit.file).replaceAll("\\", "/");
  const hasEdit = preview.edits.some((edit) => edit.file === file && edit.range.start.line === requiredEdit.line);
  if (requiredEdit.doubt) {
    if (preview.safe) return "safe";
    if (!hasEdit) return "missing_edit";
    const site = preview.unsafeSites.find(({ reason }) => reason === "unaccounted_occurrence")?.location;
    const actual = site && `${site.file}:${site.range.start.line}:${site.range.start.column}`;
    return actual === requiredEdit.doubt ? "unsafe" : `doubt=${actual}`;
  }
  if (!preview.safe) return "unsafe";
  return requiredEdit.safety !== "safe" || hasEdit ? "safe" : "missing_edit";
}

function renameFailure(marker: Marker, observed: string, knownGap?: Marker): string | undefined {
  if (!marker.safety) return "expected safe or unsafe";
  if (knownGap) {
    if (observed === marker.safety) return "gap disappeared";
    if (observed !== knownGap.observed) return `expected observed=${knownGap.observed}, got ${observed}`;
  } else if (observed !== marker.safety) {
    return `expected ${marker.safety}, observed ${observed}`;
  }
  return undefined;
}

describe("Tree-sitter edge corpus", () => {
  it("recognizes a safe preview with its edit and rejects an unsafe expectation for that preview", async () => {
    const root = await createTempProjectRoot("cg-edge-rename-marker-", [
      { path: "api.ts", contents: "export function ping() {} // @rename ping safe\nping(); // @rename ping unsafe\n" },
    ]);
    const file = path.join(root, "api.ts");
    const parsed = await parseFile(file);
    const [safe, unsafe] = extractMarkers(parsed, file, ["//"]);
    if (!safe || !unsafe) throw new Error("Expected both rename markers to be extracted");
    const index = await buildProjectIndex(root, buildOptions);
    const target = { file, line: 1, column: 17, name: "ping" };
    expect(renameFailure(safe, await observeRename(sourceRuntime, index, root, target, safe))).toBeUndefined();
    expect(renameFailure(unsafe, await observeRename(sourceRuntime, index, root, target, unsafe))).toBe(
      "expected unsafe, observed safe",
    );
  });

  it("checks marker expectations across each per-language scenario", async () => {
    const api = await navigationRuntime();
    const samplesRoot = path.resolve(process.cwd(), "tests", "edge-corpus");
    const scenarios = await discoverScenarios(samplesRoot);
    const failures: string[] = [];
    const assertionCounts = new Map<string, number>();
    const knownGaps: string[] = [];

    for (const scenario of scenarios) {
      const commentPrefix = commentPrefixes[scenario.language];
      if (!commentPrefix) {
        failures.push(`${relativeFile(scenario.root)}: unsupported edge-corpus comment prefix`);
        continue;
      }
      const files = await sourceFiles(scenario.root);
      const index = await api.buildProjectIndex(scenario.root, buildOptions);
      const parsedByFile = new Map<string, ParsedSource>();
      const sourceByFile = new Map<string, string>();
      const markers: Marker[] = [];

      for (const file of files) {
        const parsed = await parseFile(file);
        parsedByFile.set(file, parsed);
        sourceByFile.set(file, parsed.source);
        const extracted = extractMarkers(parsed, file, commentPrefix);
        markers.push(...extracted);
        failures.push(...findUnextractedMarkerTags(parsed, file, extracted));
      }

      const definitions = new Map<string, DefinitionSite>();
      for (const marker of markers.filter((entry) => entry.kind === "def")) {
        const parsed = parsedByFile.get(marker.file);
        if (!parsed) {
          failures.push(`${relativeFile(marker.file)}:${marker.line} @def ${marker.id}: file was not parsed`);
          continue;
        }
        // `@def id` names the identifier spelled `id`; `@def id=name` gives a different id to identifier `name`.
        const [defId, identifierName = defId] = marker.id.split("=", 2) as [string, string?];
        marker.id = defId;
        const nodes = identifierNodesOnLine(parsed, marker.line);
        let matching = nodes.filter((node) => node.text === identifierName);
        // A declaring token that is not an identifier, such as Ruby `:name` in `attr_accessor :name`,
        // binds to the one named leaf spelled that way.
        if (!matching.length) {
          matching = namedLeavesOnLine(parsed, marker.line).filter((node) => node.text === identifierName);
        }
        const selected = matching.length === 1 ? matching[0] : undefined;
        if (!selected) {
          failures.push(
            `${relativeFile(marker.file)}:${marker.line} @def ${marker.id}: expected exactly one identifier spelled ${JSON.stringify(identifierName)}, found ${nodes.map((node) => node.text).join(", ") || "none"}`,
          );
          continue;
        }
        if (definitions.has(marker.id)) {
          failures.push(
            `${relativeFile(marker.file)}:${marker.line} @def ${marker.id}: duplicate definition id in scenario`,
          );
          continue;
        }
        definitions.set(marker.id, {
          file: marker.file,
          line: marker.line,
          column: selected.startPosition.column + 1,
          name: selected.text,
        });
      }

      const referencesById = new Map<string, FindReferencesResult>();
      for (const [id, definition] of definitions) {
        referencesById.set(id, await api.findReferences(index, definition));
      }
      const knownGapsBySite = new Map<string, Marker>();
      for (const marker of markers.filter((entry) => entry.kind === "known-gap")) {
        knownGapsBySite.set(`${marker.file}:${marker.line}`, marker);
        if (!marker.observed) {
          failures.push(
            `${relativeFile(marker.file)}:${marker.line} @known-gap ${marker.id}: expected observed=<value>`,
          );
        }
      }

      for (const marker of markers) {
        if (!assertionKinds[marker.kind]) continue;
        assertionCounts.set(scenario.language, (assertionCounts.get(scenario.language) ?? 0) + 1);
        const location = `${relativeFile(marker.file)}:${marker.line}`;
        const sourceLine = (sourceByFile.get(marker.file)?.split(/\r?\n/)[marker.line - 1] ?? "").trim();
        const knownGap = knownGapsBySite.get(`${marker.file}:${marker.line}`);
        const gapReason = knownGap?.id;

        if (marker.kind === "goto") {
          const [definitionId, requestedIdentifier] = marker.id.split("=", 2);
          const target = definitions.get(definitionId ?? "");
          const wantsMissing = definitionId === "not_found";
          if (!target && !wantsMissing) {
            failures.push(`${location} @goto ${marker.id}: definition marker was not found`);
            continue;
          }
          const parsed = parsedByFile.get(marker.file);
          const identifierName = requestedIdentifier ?? target?.name;
          const identifiers = parsed ? identifierNodesOnLine(parsed, marker.line) : [];
          let candidates = identifiers.filter((node) => node.text === identifierName);
          // A used name the grammar left in an ERROR node, such as the member of an SCSS `@include ns.member;`,
          // binds to the one named leaf spelled that way, as a declaring token does for @def.
          if (!candidates.length && parsed) {
            candidates = namedLeavesOnLine(parsed, marker.line).filter((node) => node.text === identifierName);
          }
          const selected = candidates.length === 1 ? candidates[0] : undefined;
          if (!selected) {
            failures.push(
              `${location} @goto ${marker.id}: expected exactly one identifier spelled ${JSON.stringify(identifierName)} on this line, found ${candidates.map((node) => node.text).join(", ") || "none"}; input=${JSON.stringify(sourceLine)}`,
            );
            continue;
          }
          const result = await api.goToDefinition(index, {
            file: marker.file,
            line: marker.line,
            column: selected.startPosition.column + 1,
          });
          const succeeded =
            (target && result.status === "ok" && matchesDefinition(result.definition, target)) ||
            (wantsMissing && result.status === "not_found");
          if (succeeded && !knownGap) continue;

          let observed: string = result.status;
          if (result.status === "ok") {
            const actual = result.definition;
            const tagged = [...definitions].find(([, definition]) => matchesDefinition(actual, definition));
            const isUse =
              sameFile(actual.file, marker.file) &&
              actual.range.start.line === marker.line &&
              actual.range.start.column === selected.startPosition.column + 1;
            if (tagged) observed = tagged[0];
            else if (isUse) observed = "site";
            else {
              const file = path.relative(scenario.root, actual.file).replaceAll("\\", "/");
              observed = `${file}:${actual.range.start.line}:${actual.range.start.column}`;
            }
          }
          const expected = target ? `${relativeFile(target.file)}:${target.line}` : "not_found";
          if (!knownGap) {
            failures.push(
              `${location} @goto ${marker.id}: expected ${expected}, observed ${observed}; input=${JSON.stringify(sourceLine)}`,
            );
            continue;
          }
          if (succeeded) failures.push(`${location} @goto ${marker.id} @known-gap ${knownGap.id}: gap disappeared`);
          else if (observed !== knownGap.observed)
            failures.push(
              `${location} @goto ${marker.id} @known-gap ${knownGap.id}: expected observed=${knownGap.observed}, got ${observed}`,
            );
          knownGaps.push(
            `${scenario.language}: ${location} input=${JSON.stringify(sourceLine)}; expected goto ${expected}; observed ${observed}; reason=${knownGap.id}`,
          );
          continue;
        }

        const definition = definitions.get(marker.id);
        if (!definition) {
          failures.push(`${location} @${marker.kind} ${marker.id}: missing @def marker`);
          continue;
        }
        if (marker.kind === "rename") {
          const observed = await observeRename(api, index, scenario.root, definition, marker);
          const failure = renameFailure(marker, observed, knownGap);
          if (failure) {
            const tag = knownGap ? ` @known-gap ${knownGap.id}` : "";
            failures.push(`${location} @rename ${marker.id}${tag}: ${failure}`);
          }
          if (knownGap) {
            knownGaps.push(
              `${scenario.language}: ${location} expected rename ${marker.safety}; observed ${observed}; reason=${knownGap.id}`,
            );
          }
          continue;
        }
        const references = referencesById.get(marker.id);
        if (!references) {
          failures.push(`${location} @${marker.kind} ${marker.id}: missing @def marker`);
          continue;
        }
        const parsed = parsedByFile.get(marker.file);
        let exclusionBlock: SyntaxNodeLike | undefined;
        if (marker.kind === "not-ref-block" && parsed) {
          exclusionBlock = outermostNodeStartingOnLine(parsed, marker.line);
        }
        if (marker.kind === "not-ref-block" && !exclusionBlock) {
          failures.push(`${location} @not-ref-block ${marker.id}: no named syntax node starts on this line`);
          continue;
        }
        if (marker.kind === "not-ref" || marker.kind === "not-ref-block") {
          let start = exclusionBlock?.startIndex;
          let end = exclusionBlock?.endIndex;
          if (marker.kind === "not-ref" && parsed) {
            const lineRange = sourceLineRange(parsed.source, marker.line);
            start = lineRange?.start;
            end = lineRange?.end;
          }
          if (!parsed || start === undefined || end === undefined) {
            failures.push(`${location} @${marker.kind} ${marker.id}: could not determine checked source text`);
            continue;
          }
          const checkedSource = sourceWithoutMarkerComment(parsed.source, start, end, marker);
          if (!checkedSource.includes(definition.name)) {
            failures.push(
              `${location} @${marker.kind} ${marker.id}: checked source text must contain decoy spelling ${JSON.stringify(definition.name)} outside the marker comment`,
            );
          }
        }
        if (references.status !== "ok") {
          if (gapReason && marker.kind === "coverage" && knownGap?.observed !== references.status) {
            failures.push(
              `${location} @coverage ${marker.id} @known-gap ${gapReason}: expected observed=${knownGap?.observed}, got ${references.status}`,
            );
          }
          if (gapReason && marker.kind === "ref" && knownGap?.observed !== "none") {
            failures.push(
              `${location} @ref ${marker.id} @known-gap ${gapReason}: expected observed=${knownGap?.observed}, got none`,
            );
          }
          if (gapReason && references.status === "not_found" && marker.kind === "coverage") {
            knownGaps.push(
              `${scenario.language}: ${location} input=${JSON.stringify(sourceLine)}; expected ${marker.state ?? "coverage"}; observed not_found; reason=${gapReason}`,
            );
          } else if (gapReason && references.status === "not_found" && marker.kind === "ref") {
            knownGaps.push(
              `${scenario.language}: ${location} input=${JSON.stringify(sourceLine)}; expected reference to ${marker.id}; observed not_found; reason=${gapReason}`,
            );
          } else if (
            gapReason &&
            references.status === "not_found" &&
            (marker.kind === "not-ref" || marker.kind === "not-ref-block")
          ) {
            knownGaps.push(
              `${scenario.language}: ${location} input=${JSON.stringify(sourceLine)}; expected no reference to ${marker.id}; observed not_found; reason=${gapReason}`,
            );
          } else {
            failures.push(
              `${location} @${marker.kind} ${marker.id}: definition has no usable findReferences result (${references.status})`,
            );
          }
          continue;
        }
        const matchingReferences = references.references.filter((reference) => {
          if (!sameFile(reference.file, marker.file)) return false;
          if (exclusionBlock)
            return positionIsWithinNode(exclusionBlock, reference.range.start.line, reference.range.start.column);
          return reference.range.start.line === marker.line;
        });

        if (marker.kind === "coverage") {
          if (!marker.state) {
            failures.push(`${location} @coverage ${marker.id}: expected complete or partial`);
          } else if (gapReason) {
            const observed = references.referenceCoverage?.state ?? "unknown";
            if (observed === marker.state)
              failures.push(`${location} @coverage ${marker.id} @known-gap ${gapReason}: gap disappeared`);
            if (observed !== knownGap?.observed)
              failures.push(
                `${location} @coverage ${marker.id} @known-gap ${gapReason}: expected observed=${knownGap?.observed}, got ${observed}`,
              );
          } else if (references.referenceCoverage?.state !== marker.state) {
            failures.push(
              `${location} @coverage ${marker.id}: expected ${marker.state}, observed ${references.referenceCoverage?.state ?? "unknown"}`,
            );
          } else if (marker.doubt) {
            const site = references.referenceCoverage.unaccountedOccurrence;
            const file = site && path.relative(scenario.root, site.file).replaceAll("\\", "/");
            const actual = site && `${file}:${site.range.start.line}:${site.range.start.column}`;
            const reason = references.referenceCoverage.reasons?.join(",");
            if (actual !== marker.doubt || reason !== "unaccounted_occurrence") {
              failures.push(
                `${location} @coverage ${marker.id}: expected unaccounted occurrence at ${marker.doubt}, observed ${reason} at ${actual}`,
              );
            }
          }
        } else if (marker.kind === "ref") {
          if (gapReason) {
            // A missing goto and a missing reference at the same call share one gap marker.
            const expected = knownGap?.observed === "not_found" ? "none" : knownGap?.observed;
            const observed = matchingReferences.length ? marker.id : "none";
            if (observed !== expected)
              failures.push(
                `${location} @ref ${marker.id} @known-gap ${gapReason}: expected observed=${knownGap?.observed}, got ${observed}`,
              );
            if (matchingReferences.length)
              failures.push(`${location} @ref ${marker.id} @known-gap ${gapReason}: gap disappeared`);
            knownGaps.push(
              `${scenario.language}: ${location} input=${JSON.stringify(sourceLine)}; expected reference to ${marker.id}; observed ${observed}; reason=${gapReason}`,
            );
          } else if (!matchingReferences.length) {
            failures.push(
              `${location} @ref ${marker.id}: expected a reference, observed none; input=${JSON.stringify(sourceLine)}`,
            );
          }
        } else if (marker.kind === "not-ref" || marker.kind === "not-ref-block") {
          if (knownGap?.observed === "present") {
            if (!matchingReferences.length)
              failures.push(`${location} @${marker.kind} ${marker.id} @known-gap ${knownGap.id}: gap disappeared`);
          } else if (matchingReferences.length) {
            failures.push(
              `${location} @${marker.kind} ${marker.id}: expected no reference, observed ${matchingReferences.length}; input=${JSON.stringify(sourceLine)}`,
            );
          }
        }
      }

      for (const marker of markers.filter((entry) => entry.kind === "known-gap")) {
        const hasAssertion = markers.some(
          (entry) => assertionKinds[entry.kind] && entry.file === marker.file && entry.line === marker.line,
        );
        if (!hasAssertion)
          failures.push(
            `${relativeFile(marker.file)}:${marker.line} @known-gap ${marker.id}: missing paired assertion marker`,
          );
      }
    }

    for (const language of new Set(scenarios.map((scenario) => scenario.language))) {
      const count = assertionCounts.get(language) ?? 0;
      if (count < MIN_ASSERTIONS_PER_LANGUAGE) {
        failures.push(
          `${language}: expected at least ${MIN_ASSERTIONS_PER_LANGUAGE} edge assertions, observed ${count}`,
        );
      }
    }
    if (knownGaps.length) {
      process.stdout.write(`Known edge-corpus gaps:\n${knownGaps.join("\n")}\n`);
    }
    if (RUST_ENGINE) {
      const languages = new Set(scenarios.map((scenario) => scenario.language));
      const expected = Object.values(RUST_ENGINE_MARKERS).flat();
      const observed = failures.map((failure) =>
        failure.replace(/; input=.*$/s, "").replace(/^tests\/edge-corpus\//, ""),
      );
      const ofRun = expected.filter((marker) => languages.has(marker.split("/")[0]!));
      expect(observed.sort(), failures.join("\n")).toEqual(ofRun.sort());
      return;
    }
    expect(failures, [...failures, ...knownGaps].join("\n")).toEqual([]);
  }, 120_000);
});
