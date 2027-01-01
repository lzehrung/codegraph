/**
 * Simple bloom filter implementation for fast reference pre-filtering
 *
 * Used to quickly determine if a file MIGHT contain references to a symbol,
 * allowing us to skip files that definitely don't contain the symbol.
 */

import {
  BLOOM_FILTER_IDENTIFIER_SOURCE,
  BLOOM_FILTER_SEPARATOR_SOURCE,
  UNPROBEABLE_IDENTIFIER_BLOOM_TOKEN,
  hasUnprobeableIdentifierSpelling,
} from "./identifiers.js";
import type { LanguageDefinition } from "../languages/types.js";
import { fileIdentityKey } from "./paths.js";
import crypto from "node:crypto";

export const JAVA_UNICODE_ESCAPE_BLOOM_TOKEN = "__codegraph_java_unicode_escape__";

/**
 * Calculate optimal bloom filter parameters for a target false positive rate.
 * @param expectedItems - Expected number of items to be added
 * @param falsePositiveRate - Target false positive rate (default: 0.01 = 1%)
 * @returns Optimal size in bits and hash count
 */
export function calculateOptimalBloomParams(
  expectedItems: number,
  falsePositiveRate = 0.01,
): { size: number; hashCount: number } {
  // Ensure reasonable bounds
  const n = Math.max(1, expectedItems);
  const p = Math.max(0.0001, Math.min(0.5, falsePositiveRate));

  // Optimal size: m = -n * ln(p) / (ln(2)^2)
  const ln2 = Math.LN2;
  const ln2Squared = ln2 * ln2;
  const optimalSize = Math.ceil((-n * Math.log(p)) / ln2Squared);

  // Optimal hash count: k = (m/n) * ln(2)
  const optimalHashCount = Math.max(1, Math.round((optimalSize / n) * ln2));

  // Clamp to reasonable bounds
  const size = Math.max(1000, Math.min(1000000, optimalSize)); // 1KB to 125KB
  const hashCount = Math.max(1, Math.min(10, optimalHashCount));

  return { size, hashCount };
}

export class BloomFilter {
  private bits: Uint8Array;
  private size: number;
  private hashCount: number;
  private itemCount: number = 0;

  /**
   * Create a bloom filter
   * @param size - Number of bits in the filter (default: 10000)
   * @param hashCount - Number of hash functions to use (default: 3)
   */
  constructor(size = 10000, hashCount = 3) {
    this.size = size;
    this.hashCount = hashCount;
    this.bits = new Uint8Array(Math.ceil(size / 8));
  }

  /**
   * Create an optimally-sized bloom filter for the expected number of items.
   * @param expectedItems - Expected number of items to be added
   * @param falsePositiveRate - Target false positive rate (default: 0.01 = 1%)
   */
  static createOptimal(expectedItems: number, falsePositiveRate = 0.01): BloomFilter {
    const { size, hashCount } = calculateOptimalBloomParams(expectedItems, falsePositiveRate);
    return new BloomFilter(size, hashCount);
  }

  /**
   * Add an item to the bloom filter
   */
  add(item: string): void {
    const digest = BloomFilter.digestOf(item);
    // Set all bits first, only increment count if all operations succeed
    for (let round = 0; round < this.hashCount; round++) {
      const hash = this.bitPosition(digest, round);
      const byteIndex = Math.floor(hash / 8);
      const bitIndex = hash % 8;
      if (byteIndex < 0 || byteIndex >= this.bits.length) return;
      const currentByte = this.bits[byteIndex];
      if (currentByte !== undefined) {
        this.bits[byteIndex] = currentByte | (1 << bitIndex);
      }
    }
    // Only increment after successful addition
    this.itemCount++;
  }

  /**
   * Get the number of items added to the filter
   */
  getItemCount(): number {
    return this.itemCount;
  }

  /**
   * Get the current estimated false positive rate based on items added
   */
  getCurrentFalsePositiveRate(): number {
    return this.getFalsePositiveRate(this.itemCount);
  }

  /**
   * Check if an item might be in the set
   * Returns false if definitely not present, true if might be present
   */
  mightContain(item: string): boolean {
    return this.mightContainDigest(BloomFilter.digestOf(item));
  }

  /**
   * The digest every bit position of an item derives from. Hash an item once with this, then probe
   * any number of filters of any size with `mightContainDigest`.
   */
  static digestOf(item: string): Buffer {
    return crypto.createHash("sha256").update(item).digest();
  }

  /** The answer of `mightContain` for an item given by its `digestOf` digest. */
  mightContainDigest(digest: Buffer): boolean {
    for (let round = 0; round < this.hashCount; round++) {
      const hash = this.bitPosition(digest, round);
      const byteIndex = Math.floor(hash / 8);
      const bitIndex = hash % 8;
      if (byteIndex < 0 || byteIndex >= this.bits.length) return false;
      const currentByte = this.bits[byteIndex];
      if (currentByte === undefined || (currentByte & (1 << bitIndex)) === 0) {
        return false;
      }
    }
    return true;
  }

  /**
   * Bit position of one hash round: a single digest supplies every round with a different 4-byte segment.
   */
  private bitPosition(digest: Buffer, round: number): number {
    const offset = (round * 4) % (digest.length - 4);
    return digest.readUInt32LE(offset) % this.size;
  }

  /**
   * Get the approximate false positive rate
   */
  getFalsePositiveRate(itemCount: number): number {
    // Formula: (1 - e^(-k*n/m))^k
    // where k = hashCount, n = itemCount, m = size
    const exp = Math.exp((-this.hashCount * itemCount) / this.size);
    return Math.pow(1 - exp, this.hashCount);
  }

  /**
   * Serialize to buffer for caching
   */
  toBuffer(): Buffer {
    return Buffer.from(this.bits);
  }

  /**
   * Deserialize from buffer
   */
  static fromBuffer(buffer: Buffer, size: number, hashCount: number, itemCount = 0): BloomFilter {
    const filter = new BloomFilter(size, hashCount);
    filter.bits = new Uint8Array(buffer);
    filter.itemCount = itemCount;
    return filter;
  }

  /**
   * Get metadata for serialization
   */
  getMetadata(): { size: number; hashCount: number } {
    return { size: this.size, hashCount: this.hashCount };
  }
}

const WHOLE_IDENTIFIER_TOKEN_PATTERN = new RegExp(`^${BLOOM_FILTER_IDENTIFIER_SOURCE}$`, "u");
const SEPARATOR_PATTERN = new RegExp(BLOOM_FILTER_SEPARATOR_SOURCE, "u");

/**
 * Whether `text` is one whole token of the alphabet `buildBloomFilterFromSource` splits source into.
 * Only such text is stored as written: a filter holds a Ruby `empty?`, a C++ `operator()`, or a Rust
 * `r#type` as its separate tokens, so a probe for the whole text can miss a file that spells it.
 */
export function isBloomIdentifierToken(text: string): boolean {
  return WHOLE_IDENTIFIER_TOKEN_PATTERN.test(text);
}

/**
 * What a language contributes to probing a filter for a name: how it spells identifiers in its files' filters, and which
 * markers its files' filters can hold. A language that does not populate a marker never sets it, so probing it could only
 * hit by chance.
 */
export type BloomProbeSupport = {
  normalizeIdentifier(name: string): string;
  bloomProbeName?(name: string): string;
  /** Present for a language whose filter marks a source with a Unicode escape (Java). */
  bloomSourceTokens?: unknown;
  /** Whether the language's filter marks a source with an unprobeable identifier spelling (C#). */
  bloomUnprobeableIdentifiers?: boolean;
};

/**
 * Whether a file's filter admits that the file spells any of `names`. A missing filter and a name that is not a Bloom
 * token cannot rule the file out, and neither can an escaped or otherwise unprobeable identifier spelling in the file
 * (the indexer marks those in the filter of a language that records them); only a definite miss does. A file whose
 * language is unknown may hold either marker.
 */
export function bloomFilterMayContainName(
  filter: BloomFilter | undefined,
  support: BloomProbeSupport | undefined,
  names: Iterable<string>,
): boolean {
  if (!filter) return true;
  if ((!support || support.bloomSourceTokens) && filter.mightContain(JAVA_UNICODE_ESCAPE_BLOOM_TOKEN)) return true;
  if ((!support || support.bloomUnprobeableIdentifiers) && filter.mightContain(UNPROBEABLE_IDENTIFIER_BLOOM_TOKEN)) {
    return true;
  }
  for (const name of names) {
    const normalized = support?.normalizeIdentifier(name) ?? name;
    const probe = support?.bloomProbeName?.(normalized) ?? normalized;
    if (!isBloomIdentifierToken(probe) || filter.mightContain(probe)) return true;
  }
  return false;
}

/**
 * Build a bloom filter from source code with auto-sizing.
 * Extracts all identifiers and adds them to an optimally-sized filter.
 *
 * Tokens are the runs of code points that some supported language allows in an identifier. The runs
 * include Unicode spaces and line separators, because a PHP or Ruby identifier may hold any non-ASCII
 * code point, so the TypeScript call `helper\u00A0("x")` gives the token `helper\u00A0`. The filter
 * stores such a token whole and also the pieces of it split at those separators, so a probe for
 * `helper` finds the file whichever language the file is in.
 *
 * PHP resolves class, interface, trait, enum, and function names case-insensitively, but a
 * probe can only test one spelling per lookup. For a PHP file, every identifier token is
 * stored both in its own spelling and ASCII-case-folded, so a folded probe (built the same
 * way `comparePhpReferenceNames` compares names) can still get a sound "might contain"
 * answer instead of a guaranteed miss on a case-variant reference.
 * @param source - The source code to analyze
 * @param support - The language support for the source file
 * @param falsePositiveRate - Target false positive rate (default: 0.01 = 1%)
 */
export function buildBloomFilterFromSource(
  source: string,
  support: {
    normalizeIdentifier: NonNullable<LanguageDefinition["normalizeIdentifier"]>;
    bloomAlternateKey?: LanguageDefinition["bloomAlternateKey"];
    bloomSourceTokens?: LanguageDefinition["bloomSourceTokens"];
    bloomUnprobeableIdentifiers?: boolean;
  },
  falsePositiveRate = 0.01,
): BloomFilter {
  const identifierPattern = new RegExp(BLOOM_FILTER_IDENTIFIER_SOURCE, "gu");
  const matches = source.match(identifierPattern);
  const alternateKey = support.bloomAlternateKey;
  // Few sources hold a separator, so one scan of the source tells whether any token needs splitting.
  const hasSeparator = SEPARATOR_PATTERN.test(source);

  const unique = new Set<string>();
  const add = (identifier: string): void => {
    const normalized = support.normalizeIdentifier(identifier);
    unique.add(normalized);
    if (alternateKey) unique.add(alternateKey(normalized));
  };
  for (const identifier of matches ?? []) {
    add(identifier);
    if (!hasSeparator || !SEPARATOR_PATTERN.test(identifier)) continue;
    for (const piece of identifier.split(SEPARATOR_PATTERN)) {
      if (piece) add(piece);
    }
  }
  if (support.bloomSourceTokens) {
    support.bloomSourceTokens(source, (token) => {
      unique.add(token);
    });
  }
  if (support.bloomUnprobeableIdentifiers && hasUnprobeableIdentifierSpelling(source)) {
    unique.add(UNPROBEABLE_IDENTIFIER_BLOOM_TOKEN);
  }

  const filter = BloomFilter.createOptimal(unique.size || 100, falsePositiveRate);
  for (const identifier of unique) {
    filter.add(identifier);
  }

  return filter;
}

/**
 * Cache of bloom filters per file
 */
export class BloomFilterCache {
  private filters = new Map<string, BloomFilter>();

  set(file: string, filter: BloomFilter): void {
    this.filters.set(fileIdentityKey(file), filter);
  }

  get(file: string): BloomFilter | undefined {
    return this.filters.get(fileIdentityKey(file));
  }

  has(file: string): boolean {
    return this.filters.has(fileIdentityKey(file));
  }

  /**
   * Check if a symbol might be in any of the provided files
   * Returns only files that might contain the symbol
   */
  filterFiles(symbol: string, files: string[]): string[] {
    const candidates: string[] = [];

    for (const file of files) {
      const filter = this.filters.get(fileIdentityKey(file));
      if (!filter) {
        // If no filter exists, assume it might contain the symbol
        candidates.push(file);
      } else if (filter.mightContain(symbol)) {
        candidates.push(file);
      }
      // If filter exists and definitely doesn't contain symbol, skip
    }

    return candidates;
  }

  clear(): void {
    this.filters.clear();
  }

  size(): number {
    return this.filters.size;
  }
}
