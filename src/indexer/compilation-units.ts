import fs from "node:fs";
import path from "node:path";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import type { FileId } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import { maskTrivia } from "../util/trivia.js";
import { IMPORT_RESOLUTION_ROWS } from "./import-resolution-tables.js";
import type { ProjectIndex } from "./types.js";

/**
 * The files that see the names of a file without an import, itself among them. `complete` is false where a file outside
 * of them can belong to the unit as well, so that a list built on them stays partial.
 */
export type CompilationUnitPeers = {
  files: ReadonlySet<FileId>;
  complete: boolean;
};

/** Languages whose files can name each other's top-level declarations without an import. */
export const IMPLICIT_UNIT_LANGUAGES: Readonly<Record<string, true>> = Object.fromEntries(
  Object.entries(IMPORT_RESOLUTION_ROWS).flatMap(([languageId, row]) =>
    row.implicitCompilationUnit ? [[languageId, true] as const] : [],
  ),
);

/** Languages where every name of another file arrives through an import or an include that the index records. */
const SINGLE_FILE_UNIT_LANGUAGES: Readonly<Record<string, true>> = { c: true, cpp: true, ruby: true };

type PackageClause = { name: string | null; isRead: boolean };

/** What one index says about the units of its files. It is made again when the index gains, loses or remaps files. */
type ProjectUnits = {
  source: ProjectIndex["byFile"];
  size: number;
  languageExtensions: ProjectIndex["languageExtensions"];
  /** The files of each language with units, by directory. */
  directories: Map<string, Map<string, FileId[]>>;
  /** The package clauses that were asked for. Only the directory of a file is read for it. */
  clauses: Map<string, PackageClause>;
  peers: Map<string, CompilationUnitPeers>;
};

const projectUnits = new WeakMap<ProjectIndex, ProjectUnits>();

function unitsOf(index: ProjectIndex): ProjectUnits {
  const { byFile: source, languageExtensions } = index;
  const known = projectUnits.get(index);
  if (known?.source === source && known.size === source.size && known.languageExtensions === languageExtensions) {
    return known;
  }
  const directories: ProjectUnits["directories"] = new Map();
  for (const { file } of source.values()) {
    const languageId = supportForFileWithoutHeaderSample(file, languageExtensions)?.id;
    if (!languageId || !IMPLICIT_UNIT_LANGUAGES[languageId]) continue;
    let ofLanguage = directories.get(languageId);
    if (!ofLanguage) directories.set(languageId, (ofLanguage = new Map()));
    const directory = fileIdentityKey(path.dirname(file));
    const files = ofLanguage.get(directory);
    if (files) files.push(file);
    else ofLanguage.set(directory, [file]);
  }
  const units = {
    source,
    size: source.size,
    languageExtensions,
    directories,
    clauses: new Map<string, PackageClause>(),
    peers: new Map<string, CompilationUnitPeers>(),
  };
  projectUnits.set(index, units);
  return units;
}

/** The text that the index parsed, if it kept it, so that the package fits the symbols of the same state. */
function sourceOf(index: ProjectIndex, file: FileId): string | null {
  const retained = index.parsed?.get(fileIdentityKey(file))?.source;
  if (retained !== undefined) return retained;
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function peersIn(index: ProjectIndex, units: ProjectUnits, file: FileId): CompilationUnitPeers {
  // path-identity: spelling -- Peers keep the spelling under which the index lists them.
  const files = new Set<FileId>([file]);
  const languageId = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
  if (!languageId) return { files, complete: false };
  const { implicitCompilationUnit, packageSyntax } = IMPORT_RESOLUTION_ROWS[languageId] ?? {};
  const directories = units.directories.get(languageId);
  const directory = fileIdentityKey(path.dirname(file));
  const neighbours = directories?.get(directory) ?? [];

  if (implicitCompilationUnit === "module") {
    for (const neighbour of neighbours) files.add(neighbour);
    // A Swift source does not say its module, so a file in another directory could belong to it.
    const hasOtherDirectory = !!directories && directories.size > Number(directories.has(directory));
    return { files, complete: !hasOtherDirectory };
  }

  const clause = implicitCompilationUnit === "package" ? packageSyntax?.sourcePattern : undefined;
  // The Rust engine knows the units of the other languages. Here only the file itself is certain.
  if (!clause) return { files, complete: !!SINGLE_FILE_UNIT_LANGUAGES[languageId] };

  const clauseOf = (member: FileId): PackageClause => {
    const key = fileIdentityKey(member);
    const known = units.clauses.get(key);
    if (known) return known;
    const source = sourceOf(index, member);
    const name = source === null ? null : (clause.exec(maskTrivia(source, languageId))?.[1] ?? null);
    const read = { name, isRead: source !== null };
    units.clauses.set(key, read);
    return read;
  };
  // A Go package is one directory. A file without a clause can belong to any package there.
  const { name } = clauseOf(file);
  let complete = name !== null;
  for (const neighbour of neighbours) {
    const other = clauseOf(neighbour);
    if (!other.isRead) complete = false;
    if (name === null || other.name === name) files.add(neighbour);
  }
  return { files, complete };
}

/** See {@link CompilationUnitPeers}. No lookup ever falls back to files of the same name elsewhere in the project. */
export function getCompilationUnitPeers(index: ProjectIndex, file: FileId): CompilationUnitPeers {
  const units = unitsOf(index);
  const key = fileIdentityKey(file);
  const known = units.peers.get(key);
  if (known) return known;
  const peers = peersIn(index, units, file);
  units.peers.set(key, peers);
  return peers;
}
