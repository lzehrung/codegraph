import type { PreparedQueryIndexFile, QueryTextChunk } from "./content.js";
import { SqliteDatabase, sqliteErrorCode, type SqliteStatement, type SqliteValue } from "../../sqlite-driver.js";
import { brotliDecompressSync } from "node:zlib";
import {
  ensureQueryIndexSchema,
  expectedQueryIndexVersionMetadata,
  readQueryIndexMetadata,
  type QueryIndexMetadata,
} from "./schema.js";
import { compareStrings } from "../../util/strings.js";

export const QUERY_INDEX_BUSY_TIMEOUT_MS = 250;

// FTS5 flushes pending terms at statement boundaries. Batch chunk writes without bypassing the triggers or approaching
// SQLite's legacy 999-variable limit (nine binds per row).
const QUERY_INDEX_CHUNK_INSERT_BATCH_SIZE = 32;

/** Final cap on hydrated query-index candidates passed into scoring. */
export const QUERY_INDEX_CANDIDATE_ROW_LIMIT = 2000;

/** Overfetch before applying the final cap so later, higher-quality matches can survive
 * path-ordered SQL reads and be kept once we do cheap in-memory ranking. */
const QUERY_INDEX_CANDIDATE_PREFETCH_LIMIT = QUERY_INDEX_CANDIDATE_ROW_LIMIT * 4;

/** With a batch's paths bound as one JSON value, 128 two-parameter predicates stay below even SQLite's
 * legacy 999-variable limit and its 1000-level expression-depth limit. */
const QUERY_INDEX_INLINE_TERM_LIMIT = 128;

/**
 * Eligible files are read in batches of this many, in the order given. The candidate cap and its lower-bound flag
 * depend on where a batch ends, so retrieval reads each batch with a statement of its own.
 */
export const QUERY_INDEX_PATH_BATCH_SIZE = 500;

/**
 * Reading a file's row through its key costs about three times a row of a scan of the whole table, so a read that wants
 * fewer than a third of the stored files goes through their keys, and a wider one scans the table once.
 */
const KEYED_FILE_READ_DIVISOR = 3;

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

function supportsFtsTrigramTerm(term: string): boolean {
  return codePointLength(term) >= 3 && isAscii(term);
}

export function escapeFtsTrigramTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function normalizedCandidateLimit(limit: number, fallback = QUERY_INDEX_CANDIDATE_PREFETCH_LIMIT): number {
  if (!Number.isFinite(limit)) return fallback;
  return Math.max(0, Math.min(Math.trunc(limit), QUERY_INDEX_CANDIDATE_PREFETCH_LIMIT));
}

/** A stored chunk without its text, which `chunkTexts` reads only for the chunks that need it. */
export type StoredQueryIndexChunk = Omit<QueryTextChunk, "text"> & {
  path: string;
};

export type QueryIndexCandidateRetrieval = {
  chunks: StoredQueryIndexChunk[];
  totalCandidatesLowerBound: boolean;
};

/** One pass of a candidate retrieval: what the chunks it keeps must meet. */
type CandidatePass = {
  /** A full-text lookup the chunks must be in: the FTS table to ask and its MATCH expression. */
  match?: { table: "chunk_search" | "chunk_compact_search"; expression: string };
  /** Other SQL conditions over `chunks`, and the values they bind in order. */
  conditions: string[];
  parameters: string[];
};

export class QueryIndexStaleError extends Error {
  constructor() {
    super("Query index identity does not match the loaded project snapshot.");
    this.name = "QueryIndexStaleError";
  }
}

export function isSqliteBusyError(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return error instanceof Error && /database is (?:busy|locked)/iu.test(error.message);
}

function numericId(value: number | bigint): number {
  const numeric = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(numeric) || numeric <= 0) throw new Error(`Invalid SQLite row id: ${String(value)}`);
  return numeric;
}

function storedChunkFromRow(row: Record<string, unknown>): StoredQueryIndexChunk | null {
  const { path, ordinal, kind, name, normalized_text: normalizedText, start_line: startLine, end_line: endLine } = row;
  if (
    typeof path !== "string" ||
    typeof ordinal !== "number" ||
    typeof kind !== "string" ||
    (name !== null && typeof name !== "string") ||
    typeof normalizedText !== "string" ||
    typeof startLine !== "number" ||
    typeof endLine !== "number"
  ) {
    return null;
  }
  return {
    ordinal,
    kind,
    ...(typeof name === "string" ? { name } : {}),
    normalizedText,
    startLine,
    endLine,
    path,
  };
}

const MAX_NORMALIZED_FILES_CACHE_ENTRIES = 2_048;
const MAX_NORMALIZED_FILES_CACHE_BYTES = 16 * 1024 * 1024;

export class QueryIndexStore {
  private readonly db: SqliteDatabase;
  private closed = false;
  private normalizedFiles: Map<string, string> | undefined;
  private normalizedFilesMetadataKey: string | undefined;
  /** Whether opening dropped the rows of an earlier schema version, which the next update prepares again. */
  readonly rebuiltEarlierSchema: boolean;

  /** Whether `close()` has run. Lets callers check lifecycle without touching internals. */
  get isClosed(): boolean {
    return this.closed;
  }

  constructor(readonly filePath: string) {
    const db = new SqliteDatabase(filePath, { timeout: QUERY_INDEX_BUSY_TIMEOUT_MS });
    this.db = db;
    try {
      this.rebuiltEarlierSchema = ensureQueryIndexSchema(db);
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.pragma("foreign_keys = ON");
      // The chunk ids of the full-text lookup of a candidate pass wait here for the batch reads of that pass.
      db.exec("CREATE TEMP TABLE pass_hits (chunk_id INTEGER PRIMARY KEY)");
    } catch (error) {
      db.close();
      throw error;
    }
  }

  metadata(): Partial<QueryIndexMetadata> {
    return readQueryIndexMetadata(this.db);
  }

  /** Connection-level pragmas applied when this store opens its handle. */
  runtimePragmas(): { journalMode: string; synchronous: number; foreignKeys: number } {
    const journalMode = (this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined)
      ?.journal_mode;
    const synchronous = (this.db.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)
      ?.synchronous;
    const foreignKeys = (this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: unknown } | undefined)
      ?.foreign_keys;
    if (typeof journalMode !== "string" || typeof synchronous !== "number" || typeof foreignKeys !== "number") {
      throw new Error("Query index connection pragmas are unavailable.");
    }
    return { journalMode, synchronous, foreignKeys };
  }

  assertReadable(): void {
    this.db.prepare("SELECT count(*) AS count FROM chunk_search").get();
  }

  sourceIdentities(): Map<string, string> {
    const rows = this.db.prepare("SELECT path, source_identity FROM files ORDER BY path").all() as Array<{
      path?: unknown;
      source_identity?: unknown;
    }>;
    const identities = new Map<string, string>();
    for (const row of rows) {
      if (typeof row.path === "string" && typeof row.source_identity === "string") {
        identities.set(row.path, row.source_identity);
      }
    }
    return identities;
  }

  /** Whether a read of `wanted` files is narrow enough to go through their keys; see `KEYED_FILE_READ_DIVISOR`. */
  private wantsFewFiles(wanted: number): boolean {
    const row = this.db.prepare("SELECT count(*) AS count FROM files").get() as { count?: unknown } | undefined;
    return typeof row?.count === "number" && wanted * KEYED_FILE_READ_DIVISOR < row.count;
  }

  /**
   * Files whose normalized text plausibly contains at least one of the given terms.
   * ASCII terms of 3+ codepoints use the trigram FTS index; short and non-ASCII
   * terms scan normalized text because SQLite's trigram tokenizer is ASCII-only.
   */
  eligibleFilePaths(normalizedTerms: readonly string[]): string[] {
    if (!normalizedTerms.length) return [];
    const paths = new Set<string>();
    const matchedFileIds = new Set<number>();
    const shortTerms: string[] = [];
    for (const term of normalizedTerms) {
      if (codePointLength(term) < 3 || !isAscii(term)) {
        shortTerms.push(term);
        continue;
      }
      const rows = this.db
        .prepare(
          `
          SELECT DISTINCT chunks.file_id AS file_id
          FROM chunk_search
          JOIN chunks ON chunks.chunk_id = chunk_search.rowid
          WHERE chunk_search MATCH ?
        `,
        )
        .all(escapeFtsTrigramTerm(term)) as Array<{ file_id?: unknown }>;
      for (const row of rows) {
        if (typeof row.file_id === "number") matchedFileIds.add(row.file_id);
      }
    }
    if (matchedFileIds.size) {
      // Paths are read once for the matching files rather than joined to each matching chunk.
      if (this.wantsFewFiles(matchedFileIds.size)) {
        // A selective query reads only the rows of the files it matches, through the primary key.
        const rows = this.db
          .prepare("SELECT path FROM files WHERE file_id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify([...matchedFileIds])) as Array<{ path?: unknown }>;
        for (const row of rows) {
          if (typeof row.path === "string") paths.add(row.path);
        }
      } else {
        for (const row of this.db.prepare("SELECT file_id, path FROM files").all() as Array<Record<string, unknown>>) {
          if (typeof row.file_id === "number" && typeof row.path === "string" && matchedFileIds.has(row.file_id)) {
            paths.add(row.path);
          }
        }
      }
    }
    if (shortTerms.length) {
      const metadata = readQueryIndexMetadata(this.db);
      const metadataKey = [
        metadata.projectSnapshotIdentity ?? "",
        metadata.projectRootIdentity ?? "",
        metadata.schemaVersion ?? "",
        metadata.normalizerVersion ?? "",
        metadata.chunkerVersion ?? "",
      ].join("\0");
      if (this.normalizedFilesMetadataKey !== metadataKey) {
        this.normalizedFiles = undefined;
        this.normalizedFilesMetadataKey = metadataKey;
      }
      let normalizedFiles = this.normalizedFiles;
      if (!normalizedFiles) {
        const rows = this.db.prepare("SELECT path, normalized_text FROM files ORDER BY path").all() as Array<{
          path?: unknown;
          normalized_text?: unknown;
        }>;
        normalizedFiles = new Map<string, string>();
        let cachedBytes = 0;
        for (const row of rows) {
          if (typeof row.path !== "string" || !(row.normalized_text instanceof Uint8Array)) {
            throw new Error("Invalid query index file normalization.");
          }
          const normalizedText = brotliDecompressSync(row.normalized_text).toString("utf8");
          normalizedFiles.set(row.path, normalizedText);
          cachedBytes += Buffer.byteLength(normalizedText, "utf8");
        }
        if (
          normalizedFiles.size <= MAX_NORMALIZED_FILES_CACHE_ENTRIES &&
          cachedBytes <= MAX_NORMALIZED_FILES_CACHE_BYTES
        ) {
          this.normalizedFiles = normalizedFiles;
        }
      }
      for (const [file, normalizedText] of normalizedFiles) {
        if (shortTerms.some((term) => normalizedText.includes(term))) paths.add(file);
      }
    }
    return [...paths].sort((left, right) => compareStrings(left, right));
  }

  replaceFiles(
    files: readonly PreparedQueryIndexFile[],
    deletedPaths: readonly string[],
    metadata: QueryIndexMetadata,
  ): "committed" | "already-current" {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const current = readQueryIndexMetadata(this.db);
      const expectedVersions = expectedQueryIndexVersionMetadata();
      if (
        current.projectSnapshotIdentity === metadata.projectSnapshotIdentity &&
        current.projectRootIdentity === metadata.projectRootIdentity &&
        current.schemaVersion === expectedVersions.schemaVersion &&
        current.normalizerVersion === expectedVersions.normalizerVersion &&
        current.chunkerVersion === expectedVersions.chunkerVersion
      ) {
        this.db.exec("ROLLBACK;");
        return "already-current";
      }

      const firstFill = !this.db.prepare("SELECT 1 FROM files LIMIT 1").get();
      const deleteFile = this.db.prepare("DELETE FROM files WHERE path = ?");
      for (const relativePath of deletedPaths) deleteFile.run(relativePath);
      for (const file of files) deleteFile.run(file.path);

      const insertFile = this.db.prepare(`
        INSERT INTO files(path, source_identity, surface, language, normalized_text, chunk_text, byte_length, line_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const tuple = "(?, ?, ?, ?, ?, ?, ?, ?, ?)";
      const prepareChunkInsert = (rows: number): SqliteStatement =>
        this.db.prepare(`
          INSERT INTO chunks(file_id, ordinal, kind, name, start_line, end_line, text_start, text_end, normalized_text)
          VALUES ${tuple}${`, ${tuple}`.repeat(rows - 1)}
        `);
      const chunkValues: SqliteValue[] = [];
      let chunkRows = 0;
      let fullChunkInsert: SqliteStatement | undefined;
      for (const file of files) {
        const inserted = insertFile.run(
          file.path,
          file.sourceIdentity,
          file.surface,
          file.language ?? null,
          file.normalizedText,
          file.chunkText,
          file.byteLength,
          file.lineCount,
        );
        const fileId = numericId(inserted.lastInsertRowid);
        for (const chunk of file.chunks) {
          chunkValues.push(
            fileId,
            chunk.ordinal,
            chunk.kind,
            chunk.name ?? null,
            chunk.startLine,
            chunk.endLine,
            chunk.textStart,
            chunk.textEnd,
            chunk.normalizedText,
          );
          chunkRows += 1;
          if (chunkRows === QUERY_INDEX_CHUNK_INSERT_BATCH_SIZE) {
            fullChunkInsert ??= prepareChunkInsert(chunkRows);
            fullChunkInsert.run(chunkValues);
            chunkValues.length = 0;
            chunkRows = 0;
          }
        }
      }
      if (chunkRows) prepareChunkInsert(chunkRows).run(chunkValues);
      // Merge the bulk-created segments now; otherwise an unrelated first edit can pay for this work.
      if (firstFill && fullChunkInsert) {
        this.db.exec(`
          INSERT INTO chunk_search(chunk_search) VALUES ('optimize');
          INSERT INTO chunk_compact_search(chunk_compact_search) VALUES ('optimize');
        `);
      }

      const upsertMetadata = this.db.prepare(`
        INSERT INTO metadata(key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
      for (const [key, value] of Object.entries(metadata)) upsertMetadata.run(key, value);
      this.db.exec("COMMIT;");
      this.normalizedFiles = undefined;
      this.normalizedFilesMetadataKey = undefined;
      this.reclaimFreeSpace();
      return "committed";
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Preserve the original write failure.
      }
      throw error;
    }
  }

  /**
   * Reclaims pages freed by deletes/rewrites so the sidecar does not grow unbounded.
   * Incremental auto-vacuum (set in the constructor) makes this a cheap per-write
   * PRAGMA once enabled; sidecars created before that switch to it here the first time
   * accumulated free space crosses a threshold worth a one-time full VACUUM.
   */
  private reclaimFreeSpace(): void {
    try {
      const mode = (this.db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | undefined)?.auto_vacuum;
      if (mode === 2) {
        this.db.exec("PRAGMA incremental_vacuum;");
        return;
      }
      const freelist =
        (this.db.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)?.freelist_count ??
        0;
      const pages =
        (this.db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0;
      if (pages > 0 && freelist / pages > 0.15) {
        this.db.pragma("auto_vacuum = INCREMENTAL");
        this.db.exec("VACUUM;");
      }
    } catch {
      // Best-effort maintenance; never block a write on it.
    }
  }

  withReadSnapshot<T>(projectSnapshotIdentity: string, read: () => T): T {
    this.db.exec("BEGIN;");
    try {
      if (this.metadata().projectSnapshotIdentity !== projectSnapshotIdentity) throw new QueryIndexStaleError();
      const result = read();
      if (this.metadata().projectSnapshotIdentity !== projectSnapshotIdentity) throw new QueryIndexStaleError();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Preserve the original read failure.
      }
      throw error;
    }
  }

  /** The stored rows of the given chunks without their text, by chunk id. */
  private chunkRowsById(chunkIds: readonly number[]): Map<number, Record<string, unknown>> {
    const rowsById = new Map<number, Record<string, unknown>>();
    if (!chunkIds.length) return rowsById;
    const rows = this.db
      .prepare(
        `
        SELECT chunks.chunk_id AS chunk_id, files.path AS path, chunks.ordinal, chunks.kind, chunks.name,
               chunks.start_line, chunks.end_line, chunks.normalized_text
        FROM chunks
        JOIN files ON files.file_id = chunks.file_id
        WHERE chunks.chunk_id IN (SELECT value FROM json_each(?))
      `,
      )
      .all(JSON.stringify(chunkIds)) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (typeof row.chunk_id === "number") rowsById.set(row.chunk_id, row);
    }
    return rowsById;
  }

  /**
   * The text of each given chunk, in the order given, decoded from its file's chunk text with one decompression per
   * file. Read it in the read snapshot its chunks came from. Throws when a chunk or its text is not stored, so no chunk
   * is ever paired with other text.
   */
  chunkTexts(chunks: readonly Pick<StoredQueryIndexChunk, "path" | "ordinal">[]): string[] {
    if (!chunks.length) return [];
    const ranges = this.db
      .prepare(
        `
        SELECT wanted.key AS position, chunks.file_id AS file_id, chunks.text_start AS text_start,
               chunks.text_end AS text_end
        FROM json_each(?) AS wanted
        JOIN files ON files.path = json_extract(wanted.value, '$[0]')
        JOIN chunks ON chunks.file_id = files.file_id AND chunks.ordinal = json_extract(wanted.value, '$[1]')
      `,
      )
      .all(JSON.stringify(chunks.map((chunk) => [chunk.path, chunk.ordinal]))) as Array<Record<string, unknown>>;
    const fileIds = new Set<number>();
    for (const row of ranges) {
      if (typeof row.file_id === "number") fileIds.add(row.file_id);
    }
    const blocks = new Map<number, Buffer>();
    const blockRows = this.db
      .prepare("SELECT file_id, chunk_text FROM files WHERE file_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...fileIds])) as Array<Record<string, unknown>>;
    for (const row of blockRows) {
      if (typeof row.file_id === "number" && row.chunk_text instanceof Uint8Array) {
        blocks.set(row.file_id, brotliDecompressSync(row.chunk_text));
      }
    }
    const texts = new Array<string | undefined>(chunks.length).fill(undefined);
    for (const row of ranges) {
      const { position, file_id: fileId, text_start: start, text_end: end } = row;
      const block = typeof fileId === "number" ? blocks.get(fileId) : undefined;
      if (typeof position !== "number" || !block || typeof start !== "number" || typeof end !== "number") {
        throw new Error("Query index chunk text is missing.");
      }
      const rangeInBlock =
        Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end <= block.length;
      if (!rangeInBlock) throw new Error("Query index chunk text range is outside its file's chunk text.");
      texts[position] = block.toString("utf8", start, end);
    }
    return texts.map((text) => {
      if (text === undefined) throw new Error("Query index chunk text is missing.");
      return text;
    });
  }

  /**
   * The chunks that match the terms in the eligible files, read pass by pass (the phrase, every term together, then
   * each term alone) in batches of 500 files, each pass kept up to its cap.
   */
  candidateChunkRetrievalForTerms(
    terms: readonly string[],
    paths: readonly string[],
    normalizedRankPhrase: string,
    limit = QUERY_INDEX_CANDIDATE_PREFETCH_LIMIT,
  ): QueryIndexCandidateRetrieval {
    if (!terms.length || !paths.length) {
      return { chunks: [], totalCandidatesLowerBound: false };
    }
    const normalizedLimit = normalizedCandidateLimit(limit);
    if (!normalizedLimit) {
      return { chunks: [], totalCandidatesLowerBound: false };
    }
    const candidates = new Set<number>();
    let totalCandidatesLowerBound = false;

    // The files of each batch as the JSON its reads take, made when a pass first reaches the batch.
    const batchCount = Math.ceil(paths.length / QUERY_INDEX_PATH_BATCH_SIZE);
    const batchPaths: string[] = [];
    const batchJson = (batch: number): string =>
      (batchPaths[batch] ??= JSON.stringify(
        paths.slice(batch * QUERY_INDEX_PATH_BATCH_SIZE, (batch + 1) * QUERY_INDEX_PATH_BATCH_SIZE),
      ));

    // A pass reads the batches of eligible files in order, each with one statement: the batch's files in path order,
    // their chunks in ordinal order, and the first `allowance + 1` that match, the allowance being what the cap still
    // leaves. The extra row only shows whether more matched, which makes the total a lower bound. The ORDER BY puts the
    // rows in that order, so the statement gives the same chunks whichever way SQLite scans, and the pass stops reading
    // once its cap is decided. The statement is prepared once for the pass. So is the full-text lookup: its chunk ids go
    // into a temporary table that every batch read tests against, where a lookup inside the statement would run again
    // for each batch.
    const collect = (pass: CandidatePass, maximum: number): void => {
      const conditions = [...pass.conditions];
      if (pass.match) {
        const { table, expression } = pass.match;
        this.db.prepare("DELETE FROM temp.pass_hits").run();
        this.db.prepare(`INSERT INTO temp.pass_hits SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).run(expression);
        // The `+` keeps SQLite looping over the batch's files, which is what gives the rows their order without a sort,
        // instead of over the lookup's chunks.
        conditions.unshift("+chunks.chunk_id IN (SELECT chunk_id FROM temp.pass_hits)");
      }
      const statement = this.db
        .prepare(
          `
          SELECT chunks.chunk_id
          FROM chunks
          JOIN files ON files.file_id = chunks.file_id
          WHERE files.path IN (SELECT value FROM json_each(?))
            AND (${conditions.join(" AND ")})
          ORDER BY files.path, chunks.ordinal
          LIMIT ?
        `,
        )
        .raw();
      for (let batch = 0; batch < batchCount && candidates.size < maximum; batch += 1) {
        const requested = maximum - candidates.size + 1;
        const rows = statement.all(batchJson(batch), ...pass.parameters, requested) as unknown[][];
        if (rows.length === requested) totalCandidatesLowerBound = true;
        for (const [chunkId] of rows) {
          if (typeof chunkId !== "number" || candidates.has(chunkId)) continue;
          candidates.add(chunkId);
          if (candidates.size >= maximum) break;
        }
        if (candidates.size >= maximum && batch + 1 < batchCount) totalCandidatesLowerBound = true;
      }
    };

    // A normalized term with no space that the normalized text holds is also in the text without spaces, which holds
    // the matches that span word boundaries too, so the index of that text answers both and no chunk text is scanned.
    // Every other term is tested on each chunk, by the trigram index of the normalized text when it can answer it and
    // by a scan of the chunk's text when it cannot.
    const lookupTerm = (term: string): boolean =>
      supportsFtsTrigramTerm(term) && !/\s/.test(term) && term === term.toLowerCase();
    const compactMatch = (lookups: readonly string[]): NonNullable<CandidatePass["match"]> => ({
      table: "chunk_compact_search",
      expression: lookups.map(escapeFtsTrigramTerm).join(" AND "),
    });
    const testOfTerm = (term: string): Pick<CandidatePass, "conditions" | "parameters"> =>
      supportsFtsTrigramTerm(term)
        ? {
            conditions: ["+chunks.chunk_id IN (SELECT rowid FROM chunk_search WHERE chunk_search MATCH ?)"],
            parameters: [escapeFtsTrigramTerm(term)],
          }
        : {
            conditions: [
              `(instr(chunks.normalized_text, ?) > 0 OR instr(replace(chunks.normalized_text, ' ', ''), ?) > 0)`,
            ],
            parameters: [term, term],
          };
    const termPass = (term: string): CandidatePass =>
      lookupTerm(term) ? { match: compactMatch([term]), conditions: [], parameters: [] } : testOfTerm(term);

    if (terms.length > 1) {
      const pass: CandidatePass = {
        conditions: ["instr(chunks.normalized_text, ?) > 0"],
        parameters: [normalizedRankPhrase],
      };
      if (terms.every(supportsFtsTrigramTerm)) {
        pass.match = { table: "chunk_search", expression: escapeFtsTrigramTerm(normalizedRankPhrase) };
      }
      collect(pass, normalizedLimit);
    }

    if (terms.length > 1) {
      if (candidates.size < normalizedLimit) {
        if (terms.length <= QUERY_INDEX_INLINE_TERM_LIMIT) {
          // Every term the index answers is one lookup, which holds the chunks that have all of them.
          const lookups = terms.filter(lookupTerm);
          const tests = terms.filter((term) => !lookupTerm(term)).map(testOfTerm);
          const pass: CandidatePass = {
            conditions: tests.flatMap((test) => test.conditions),
            parameters: tests.flatMap((test) => test.parameters),
          };
          if (lookups.length) pass.match = compactMatch(lookups);
          collect(pass, normalizedLimit);
        } else {
          // Keep every term without growing SQL depth or bind count. NOT EXISTS
          // applies the same FTS/substring/compact match before the candidate cap.
          const termValues = terms.map((term) => [
            term,
            supportsFtsTrigramTerm(term) ? escapeFtsTrigramTerm(term) : null,
          ]);
          collect(
            {
              conditions: [
                `NOT EXISTS (
                SELECT 1 FROM json_each(?) AS query_terms
                WHERE NOT (
                  CASE WHEN json_extract(query_terms.value, '$[1]') IS NULL
                    THEN instr(chunks.normalized_text, json_extract(query_terms.value, '$[0]')) > 0
                    ELSE chunks.chunk_id IN (
                      SELECT rowid FROM chunk_search
                      WHERE chunk_search MATCH json_extract(query_terms.value, '$[1]')
                    )
                  END
                  OR instr(replace(chunks.normalized_text, ' ', ''), json_extract(query_terms.value, '$[0]')) > 0
                )
              )`,
              ],
              parameters: [JSON.stringify(termValues)],
            },
            normalizedLimit,
          );
        }
      } else {
        totalCandidatesLowerBound = true;
      }
    }

    const perTermLimit = Math.max(1, Math.ceil(normalizedLimit / terms.length));
    for (let index = 0; index < terms.length; index += 1) {
      if (candidates.size >= normalizedLimit) {
        totalCandidatesLowerBound = true;
        break;
      }
      collect(termPass(terms[index]!), Math.min(normalizedLimit, candidates.size + perTermLimit));
    }

    const matches = [...candidates];
    const rowsByChunkId = this.chunkRowsById(matches);
    const chunks = matches.flatMap((chunkId) => {
      const row = rowsByChunkId.get(chunkId);
      const chunk = row ? storedChunkFromRow(row) : null;
      return chunk ? [chunk] : [];
    });
    return {
      chunks,
      totalCandidatesLowerBound,
    };
  }

  ftsChunkCandidates(query: string, limit = QUERY_INDEX_CANDIDATE_PREFETCH_LIMIT): StoredQueryIndexChunk[] {
    const normalizedLimit = normalizedCandidateLimit(limit);
    const rows = this.db
      .prepare(
        `
        SELECT files.path AS path, chunks.ordinal, chunks.kind, chunks.name,
               chunks.start_line, chunks.end_line, chunks.normalized_text
        FROM chunk_search
        JOIN chunks ON chunks.chunk_id = chunk_search.rowid
        JOIN files ON files.file_id = chunks.file_id
        WHERE chunk_search MATCH ?
        ORDER BY files.path, chunks.ordinal
        LIMIT ?
      `,
      )
      .all(query, normalizedLimit) as Array<Record<string, unknown>>;
    return rows.flatMap((row) => {
      const chunk = storedChunkFromRow(row);
      return chunk ? [chunk] : [];
    });
  }

  substringChunkCandidates(
    query: string,
    paths: readonly string[],
    limit = QUERY_INDEX_CANDIDATE_PREFETCH_LIMIT,
  ): StoredQueryIndexChunk[] {
    const normalizedLimit = normalizedCandidateLimit(limit);
    const candidates: StoredQueryIndexChunk[] = [];
    const batchSize = 500;
    for (let offset = 0; offset < paths.length; offset += batchSize) {
      const batch = paths.slice(offset, offset + batchSize);
      const placeholders = batch.map(() => "?").join(", ");
      const remaining = normalizedLimit - candidates.length;
      if (remaining <= 0) break;
      const rows = this.db
        .prepare(
          `
          SELECT files.path AS path, chunks.ordinal, chunks.kind, chunks.name,
                 chunks.start_line, chunks.end_line, chunks.normalized_text
          FROM chunks
          JOIN files ON files.file_id = chunks.file_id
          WHERE files.path IN (${placeholders})
            AND instr(chunks.normalized_text, ?) > 0
          ORDER BY files.path, chunks.ordinal
          LIMIT ?
        `,
        )
        .all(...batch, query, remaining) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const chunk = storedChunkFromRow(row);
        if (chunk) candidates.push(chunk);
        if (candidates.length >= normalizedLimit) break;
      }
      if (candidates.length >= normalizedLimit) break;
    }
    return candidates;
  }

  checkpoint(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
