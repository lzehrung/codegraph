import fsp from "node:fs/promises";
import path from "node:path";
import { HTML_SUPPORT, supportForFileWithoutHeaderSample, type LanguageExtensionMap } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { fileIdentityKey, isFilePathWithinRoot, isPhysicalPathWithinRoot, normalizePath } from "./paths.js";
import {
  CSHARP_PACKAGE_MANIFEST_NAMES,
  findNearestManifest,
  type ManifestDirectoryListings,
} from "./resolution/files.js";
import { parseSyntaxTree } from "./syntax-tree.js";
import { mapLimit } from "./concurrency.js";
import { currentProbeCache, type FsProbeCache } from "./fs-probe-cache.js";

/** `isPerhaps` says that only some builds have the item. */
export type CsharpProjectUsing = {
  from: string;
  alias?: string;
  isStatic: boolean;
  remove?: boolean;
  isPerhaps?: boolean;
};
/** Stands for whatever nobody can tell. */
const UNKNOWN: CsharpProjectUsing = { from: "", isStatic: false, isPerhaps: true };
/** A file that a project file takes in, as it is written there. */
type CsharpProjectImport = { file: string; isPerhaps: boolean };
/** Own-file MSBuild facts. File paths are project-relative, including in persisted snapshots. */
export type CsharpProjectUsingFacts = { file: string; directives: CsharpProjectUsing[]; signature?: string };

const XML_ATTRIBUTE_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

const BUILD_PROPS = "Directory.Build.props";
const BUILD_TARGETS = "Directory.Build.targets";

const manifestDiscoveries = new WeakMap<FsProbeCache, { id: number; scopes: Map<string, Promise<string[]>> }>();

/** The nearest project and SDK-imported props and targets files for each indexed C# directory. */
export async function csharpProjectUsingFiles(
  projectRoot: string,
  files: readonly string[],
  languageExtensions?: LanguageExtensionMap,
  directoryListings?: ManifestDirectoryListings,
): Promise<string[]> {
  const directories = new Map<string, string>();
  for (const file of files) {
    if (supportForFileWithoutHeaderSample(file, languageExtensions)?.id !== "csharp") continue;
    const directory = path.dirname(file);
    directories.set(fileIdentityKey(directory), directory);
  }
  const probes = currentProbeCache();
  let cached = probes && manifestDiscoveries.get(probes);
  if (probes && cached?.id !== probes.id) {
    cached = { id: probes.id, scopes: new Map() };
    manifestDiscoveries.set(probes, cached);
  }
  const key = `${fileIdentityKey(projectRoot)}\0${[...directories.keys()].sort().join("\0")}`;
  const previous = cached?.scopes.get(key);
  if (previous) return await previous;
  const discovery = discoverCsharpProjectUsingFiles(projectRoot, directories.values(), directoryListings);
  cached?.scopes.set(key, discovery);
  return await discovery;
}

async function discoverCsharpProjectUsingFiles(
  projectRoot: string,
  directories: Iterable<string>,
  directoryListings?: ManifestDirectoryListings,
): Promise<string[]> {
  const manifests = new Set<string>();
  const nearest = new Map<string, string | null>();
  const confined = new Map<string, Promise<boolean>>();
  const isConfined = (file: string): Promise<boolean> => {
    let result = confined.get(file);
    if (!result) {
      result = isPhysicalPathWithinRoot(projectRoot, file);
      confined.set(file, result);
    }
    return result;
  };
  await mapLimit([...directories], 16, async (directory) => {
    const manifest = await findNearestManifest(
      directory,
      projectRoot,
      CSHARP_PACKAGE_MANIFEST_NAMES,
      nearest,
      directoryListings,
    );
    if (!manifest || !(await isConfined(manifest)) || manifests.has(manifest)) return;
    manifests.add(manifest);
    for (const name of [BUILD_PROPS, BUILD_TARGETS]) {
      const file = await findNearestManifest(path.dirname(manifest), projectRoot, [name], nearest);
      if (file && (await isConfined(file))) manifests.add(file);
    }
  });
  return [...manifests].sort();
}

/** Decode XML's five named entities and numeric character references inside an already parsed attribute value. */
function decodeXmlAttribute(value: string): string | undefined {
  if (!value.includes("&")) return value;
  let invalid = false;
  const decoded = value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/gu, (entity, name: string) => {
    if (!name.startsWith("#")) return XML_ATTRIBUTE_ENTITIES[name] ?? entity;
    const hexadecimal = name.startsWith("#x");
    const codePoint = Number.parseInt(name.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    const validScalar = codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff);
    if (validScalar) return String.fromCodePoint(codePoint);
    invalid = true;
    return entity;
  });
  // An invalid reference's semicolon must not become an MSBuild item separator.
  return invalid ? undefined : decoded;
}

function attributes(tag: SyntaxNodeLike): Map<string, string> | undefined {
  const result = new Map<string, string>();
  for (const child of tag.namedChildren) {
    if (child.type !== "attribute") continue;
    const name = child.namedChildren.find((node) => node.type === "attribute_name")?.text;
    const quoted = child.namedChildren.find((node) => node.type === "quoted_attribute_value");
    const value = quoted?.namedChildren.find((node) => node.type === "attribute_value")?.text;
    if (!name || value === undefined) continue;
    const decoded = decodeXmlAttribute(value);
    if (decoded === undefined) return undefined;
    result.set(name, decoded);
  }
  return result;
}

/** The HTML grammar recovers an XML declaration as one leading document-level error node. */
function isXmlDeclaration(node: SyntaxNodeLike): boolean {
  if (node.parent?.type !== "document") return false;
  if (node.parent.namedChildren[0]?.id !== node.id) return false;
  return node.text.startsWith("<?xml ") && node.text.endsWith("?>");
}

/** Literal Alias/Static child metadata overrides attributes, as it does in SDK Using items. */
function usingMetadata(node: SyntaxNodeLike, values: Map<string, string>): boolean {
  for (const child of node.namedChildren) {
    if (child.type !== "element") continue;
    const tag = child.namedChildren.find((part) => part.type === "start_tag" || part.type === "self_closing_tag");
    const name = tag?.namedChildren.find((part) => part.type === "tag_name")?.text;
    if (!tag || (name !== "Alias" && name !== "Static")) return false;
    if (tag.namedChildren.some((part) => part.type === "attribute")) return false;
    let text = "";
    for (const part of child.namedChildren) {
      if (part.id === tag.id || part.type === "end_tag" || part.type === "comment") continue;
      if (part.type !== "text" && part.type !== "entity") return false;
      text += part.text;
    }
    const decoded = decodeXmlAttribute(text);
    if (decoded === undefined) return false;
    const value = decoded.trim();
    if (value.includes("$") || value.includes("@(")) return false;
    values.set(name, value);
  }
  return true;
}

/**
 * Read literal, unconditional Using items from the native HTML tree's XML-compatible element nodes. Whoever asks for the
 * `imports` as well also gets the items that only some builds have, and [`UNKNOWN`] for what nobody can tell.
 */
export function collectCsharpProjectUsings(
  source: string,
  imports?: CsharpProjectImport[],
  assembly = false,
): CsharpProjectUsing[] {
  const tree = parseSyntaxTree(source, HTML_SUPPORT).tree;
  const directives: CsharpProjectUsing[] = [];
  const skip = (): void => {
    if (imports) directives.push(UNKNOWN);
  };
  const visit = (node: SyntaxNodeLike, isAlways = true): void => {
    if (node.type === "ERROR") {
      if (!isXmlDeclaration(node)) skip();
      return;
    }
    let isSure = isAlways;
    if (node.type === "element") {
      const tag = node.namedChildren.find((child) => child.type === "start_tag" || child.type === "self_closing_tag");
      if (!tag) return;
      const name = tag.namedChildren.find((child) => child.type === "tag_name")?.text;
      const values = attributes(tag);
      if (!values) return;
      if (values.has("Condition")) isSure = false;
      if (!isSure && !imports) return;
      if (name === "Import") {
        const file = values.get("Project");
        if (file) imports?.push({ file, isPerhaps: !isSure });
        return;
      }
      if (assembly && (name === "AssemblyName" || name === "InternalsVisibleTo")) {
        const isGrant = name === "InternalsVisibleTo";
        const value = isGrant
          ? values.get("Include")
          : node.namedChildren.find((part) => part.type === "text")?.text.trim();
        const literal = value && !/[$@%&;,]/u.test(value) ? value : "";
        directives.push({ from: `!${isGrant ? "friend" : "assembly"} ${isSure ? literal : ""}`, isStatic: false });
        return;
      }
      if (name === "Using") {
        if (!usingMetadata(node, values)) {
          skip();
          return;
        }
        const includes = values.get("Include");
        const removes = values.get("Remove");
        const items = includes ?? removes;
        const alias = values.get("Alias")?.trim();
        if (!items) return;
        const needsBuildEvaluation = items.includes("$") || items.includes("@(");
        if (needsBuildEvaluation) {
          skip();
          return;
        }
        for (const item of items.split(";")) {
          const from = item.trim();
          if (!from) continue;
          directives.push({
            from,
            ...(alias ? { alias } : {}),
            isStatic: values.get("Static")?.toLowerCase() === "true",
            ...(removes !== undefined ? { remove: true } : {}),
            ...(isSure ? {} : { isPerhaps: true }),
          });
        }
        return;
      }
      if (name !== "Project" && name !== "ItemGroup" && !(assembly && name === "PropertyGroup")) {
        if (!imports) return;
        isSure = false;
      }
    }
    for (const child of node.namedChildren) visit(child, isSure);
  };
  if (tree) visit(tree.rootNode);
  else skip();
  return directives;
}

/** Module-affecting project configuration, excluding query-time Using items and their empty containers. */
export function csharpProjectConfigurationWithoutUsings(source: string): string | undefined {
  const tree = parseSyntaxTree(source, HTML_SUPPORT).tree;
  if (!tree) return source;
  let malformed = false;
  const visit = (node: SyntaxNodeLike): unknown => {
    if (node.type === "ERROR") {
      if (isXmlDeclaration(node)) return null;
      malformed = true;
      return null;
    }
    if (node.type === "element") {
      const tag = node.namedChildren.find((child) => child.type === "start_tag" || child.type === "self_closing_tag");
      const name = tag?.namedChildren.find((child) => child.type === "tag_name")?.text;
      if (!tag || !name) {
        malformed = true;
        return null;
      }
      if (name === "Using") return null;
      const children: unknown[] = [];
      for (const child of node.namedChildren) {
        if (child.id === tag.id || child.type === "end_tag") continue;
        const value = visit(child);
        if (value !== null) children.push(value);
      }
      const attributeValues = attributes(tag);
      if (!attributeValues) {
        malformed = true;
        return null;
      }
      const values = [...attributeValues];
      if (!children.length && name === "ItemGroup") return null;
      if (!children.length && !values.length && name === "Project") return null;
      return [name, values, children];
    }
    if (!node.namedChildren.length) return node.text.trim() ? node.text : null;
    const children = node.namedChildren.map(visit).filter((value) => value !== null);
    return children.length ? [node.type, children] : null;
  };
  const configuration = visit(tree.rootNode);
  if (malformed) return source;
  return configuration === null ? undefined : JSON.stringify(configuration);
}

/** The items that are left when each `Remove` has taken away the earlier ones that it names. */
export function remainingProjectUsings(items: readonly CsharpProjectUsing[]): CsharpProjectUsing[] {
  let left: CsharpProjectUsing[] = [];
  for (const item of items) {
    const isOther = ({ from }: CsharpProjectUsing): boolean => from !== item.from;
    if (!item.remove) left.push(item);
    else if (!item.isPerhaps) left = left.filter(isOther);
    else left = left.map((each) => (isOther(each) ? each : { ...each, isPerhaps: true }));
  }
  return left;
}

/** The SDK names nothing that a project declares. */
const SDK_IMPORT = /^\$\((?:MSBuild(?:Bin|Extensions|Tools)Path\w*|VSToolsPath)\)/u;

/** Where an import leads, unless only a build can tell. `$(MSBuildThisFileDirectory)` is the directory of the file itself. */
function importedFile(from: string, written: string): string | undefined {
  const to = written.replace("$(MSBuildThisFileDirectory)", "./").replaceAll("\\", "/");
  return /[$*]/u.test(to) ? undefined : path.posix.join(path.posix.dirname(from), to);
}

type ReadTexts = (files: string[]) => Promise<{ path: string; text?: string }[]>;

/**
 * What each C# project has for all of its files as if a `using` stood there, for the Rust engine: one per line, with a `?`
 * in front of what only some builds have.
 */
export async function readCsharpManifests(
  projectRoot: string,
  files: readonly string[],
  languageExtensions: LanguageExtensionMap | undefined,
  read: ReadTexts,
): Promise<{ path: string; text: string }[]> {
  const found = await csharpProjectUsingFiles(projectRoot, files, languageExtensions);
  const root = fileIdentityKey(path.resolve(projectRoot));
  const projects: string[] = [];
  const buildFiles = new Map<string, { props?: string; targets?: string }>();
  for (const listed of found) {
    const file = normalizePath(listed);
    const name = path.posix.basename(file);
    if (/\.csproj$/iu.test(name)) projects.push(file);
    else if (name === BUILD_PROPS || name === BUILD_TARGETS) {
      const key = fileIdentityKey(path.dirname(file));
      let group = buildFiles.get(key);
      if (!group) buildFiles.set(key, (group = {}));
      if (name === BUILD_PROPS) group.props = file;
      else group.targets = file;
    }
  }
  type ProjectFile = { imports: CsharpProjectImport[]; items: CsharpProjectUsing[] };
  const known = new Map<string, Promise<ProjectFile>>();
  const readOne = async (file: string): Promise<ProjectFile> => {
    if (!isFilePathWithinRoot(projectRoot, file)) return { imports: [], items: [UNKNOWN] };
    const [entry] = await read([file]);
    // A missing file says nothing.
    if (!entry) return { imports: [], items: [] };
    if (entry.text === undefined) return { imports: [], items: [UNKNOWN] };
    const imports: CsharpProjectImport[] = [];
    return { imports, items: collectCsharpProjectUsings(entry.text, imports, true) };
  };
  const itemsOf = async (file: string, seen: Set<string>): Promise<CsharpProjectUsing[]> => {
    const key = fileIdentityKey(file);
    if (seen.has(key)) return [];
    seen.add(key);
    let own = known.get(key);
    if (!own) known.set(key, (own = readOne(file)));
    const { imports, items } = await own;
    const all: CsharpProjectUsing[] = [];
    for (const { file: written, isPerhaps } of imports) {
      if (SDK_IMPORT.test(written)) continue;
      const to = importedFile(file, written);
      const found = to ? await itemsOf(to, seen) : [UNKNOWN];
      all.push(...found.map((item) => (isPerhaps ? { ...item, isPerhaps } : item)));
    }
    return [...all, ...items];
  };
  // Discovery already confined these files. Pair them by spelling, not by probing unrelated directories.
  return await mapLimit(projects, 16, async (project) => {
    const directory = path.dirname(project);
    let props: string | undefined;
    let targets: string | undefined;
    for (let folder = directory; buildFiles.size; ) {
      const key = fileIdentityKey(folder);
      const build = buildFiles.get(key);
      props ??= build?.props;
      targets ??= build?.targets;
      if ((props && targets) || key === root) break;
      const parent = path.dirname(folder);
      if (parent === folder) break;
      folder = parent;
    }
    const seen = new Set<string>();
    const all = [
      ...(props ? await itemsOf(props, seen) : []),
      ...(await itemsOf(project, seen)),
      ...(targets ? await itemsOf(targets, seen) : []),
    ];
    const lines = remainingProjectUsings(all).map(({ from, alias, isStatic, isPerhaps }) => {
      const kind = isStatic ? "static " : "";
      return `${isPerhaps ? "?" : ""}${alias ? `${alias}=` : kind}${from}`;
    });
    lines.unshift(`!assembly ${path.posix.basename(project).slice(0, -7)}`);
    return { path: normalizePath(path.join(directory, ".csproj")), text: lines.join("\n") };
  });
}

export async function readCsharpProjectUsingFacts(
  projectRoot: string,
  files: readonly string[],
  languageExtensions?: LanguageExtensionMap,
  previousFacts: readonly CsharpProjectUsingFacts[] = [],
): Promise<CsharpProjectUsingFacts[]> {
  const previousByFile = new Map<string, CsharpProjectUsingFacts>();
  for (const fact of previousFacts) previousByFile.set(fact.file, fact);
  // The TypeScript engine retains its project-and-props lookup.
  const manifests = (await csharpProjectUsingFiles(projectRoot, files, languageExtensions)).filter(
    (file) => path.basename(file) !== BUILD_TARGETS,
  );
  return await mapLimit(manifests, 16, async (file) => {
    const relative = normalizePath(path.relative(projectRoot, file));
    const stat = await fsp.stat(file);
    const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.dev}:${stat.ino}`;
    const previous = previousByFile.get(relative);
    if (previous?.signature === signature) return previous;
    const source = await fsp.readFile(file, "utf8");
    return { file: relative, directives: collectCsharpProjectUsings(source), signature };
  });
}

/** Stat signatures validate own-file freshness, but do not change semantic snapshot identity. */
export function csharpProjectUsingFactsIdentity(facts: readonly CsharpProjectUsingFacts[] = []): string {
  return JSON.stringify(facts.map((fact) => ({ file: fact.file, directives: fact.directives })));
}

export function sameCsharpProjectUsingFacts(
  current: readonly CsharpProjectUsingFacts[],
  previous: readonly CsharpProjectUsingFacts[],
): boolean {
  if (current.length !== previous.length) return false;
  for (let at = 0; at < current.length; at += 1) {
    const fact = current[at]!;
    const before = previous[at]!;
    if (fact === before) continue;
    if (fact.file !== before.file) return false;
    if (JSON.stringify(fact.directives) !== JSON.stringify(before.directives)) return false;
  }
  return true;
}

export function isCsharpProjectUsing(value: unknown): value is CsharpProjectUsing {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<CsharpProjectUsing>;
  return (
    typeof item.from === "string" &&
    typeof item.isStatic === "boolean" &&
    (item.remove === undefined || typeof item.remove === "boolean") &&
    (item.alias === undefined || typeof item.alias === "string")
  );
}

export function isCsharpProjectUsingFacts(value: unknown): value is CsharpProjectUsingFacts {
  if (!value || typeof value !== "object") return false;
  const facts = value as Partial<CsharpProjectUsingFacts>;
  return (
    typeof facts.file === "string" &&
    Array.isArray(facts.directives) &&
    facts.directives.every(isCsharpProjectUsing) &&
    (facts.signature === undefined || typeof facts.signature === "string")
  );
}
