/**
 * Lightweight, zero-dependency bilingual (CJK + ASCII) search tokenizer &
 * prefix-range helper for SQLite B-tree inverted index tables.
 *
 * Works identically on every Node 22+ `node:sqlite` build (including builds
 * compiled without FTS5) while supporting 2-character Chinese terms, camelCase
 * identifiers, and O(log N) prefix range scans on `PRIMARY KEY (token, id)`.
 */

export interface WeightedField {
  text: string;
  weight: number;
}

export interface ParsedSearchQuery {
  /** Normalized raw whitespace-separated terms (up to 6). */
  rawTerms: string[];
  /** Exact CJK 2/3-gram tokens to match via `token IN (...)`. */
  exactTokens: string[];
  /** ASCII/alphanumeric terms (len >= 2) to match via B-tree range `token >= t AND token < nextLexPrefix(t)`. */
  prefixTerms: string[];
  /** True when every term has at least one indexed token (no 1-char wildcard fallback needed). */
  canUseIndex: boolean;
}

const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_.-]{1,31}/g;

function splitIdentifierParts(raw: string): string[] {
  const parts = new Set<string>();
  const lower = raw.toLowerCase();
  if (lower.length >= 2) parts.add(lower);

  // Split camelCase boundaries (e.g. feishuCopilot -> feishu, Copilot; HTTPServer -> HTTP, Server)
  const camelSplit = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

  for (const seg of camelSplit.split(/[._\-\s/]+/)) {
    const clean = seg.trim().toLowerCase();
    if (clean.length >= 2) parts.add(clean);
  }
  return Array.from(parts);
}

/**
 * Extract weighted inverted-index tokens from one or more text fields.
 * For CJK text, emits 2-grams and 3-grams so 2-char Chinese words ("评审", "发布")
 * and longer phrases hit the B-tree index directly.
 */
export function extractIndexTokens(
  fields: WeightedField[],
  maxTokens = 280,
): Map<string, number> {
  const weights = new Map<string, number>();

  const add = (token: string, weight: number) => {
    if (!token || token.length < 2 || token.length > 32) return;
    const prev = weights.get(token);
    if (prev !== undefined) {
      if (weight > prev) weights.set(token, weight);
      return;
    }
    if (weights.size >= maxTokens) return;
    weights.set(token, weight);
  };

  for (const field of fields) {
    const text = (field.text ?? "").trim();
    if (!text || field.weight <= 0) continue;

    // 1) ASCII / identifier tokens (preserve case first for camelCase splitting)
    for (const m of text.match(ASCII_TOKEN_RE) ?? []) {
      for (const part of splitIdentifierParts(m)) {
        add(part, field.weight);
      }
    }

    // 2) CJK runs -> 2-grams & 3-grams
    for (const run of text.match(CJK_RUN_RE) ?? []) {
      if (run.length < 2) continue;
      for (let i = 0; i <= run.length - 2; i += 1) {
        add(run.slice(i, i + 2), field.weight);
      }
      if (run.length >= 3) {
        for (let i = 0; i <= run.length - 3; i += 1) {
          add(run.slice(i, i + 3), field.weight);
        }
      }
    }
  }

  return weights;
}

/**
 * Compute the exclusive upper bound for a lexicographical UTF-16 prefix scan:
 * `WHERE token >= prefix AND token < nextLexPrefix(prefix)`.
 */
export function nextLexPrefix(prefix: string): string {
  if (!prefix) return "\uffff";
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
}

/**
 * Parse a user search string into indexed lookup primitives + exact raw terms.
 */
export function parseSearchQuery(rawQuery: string, maxTerms = 6): ParsedSearchQuery {
  const rawTerms = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, maxTerms);

  const exactSet = new Set<string>();
  const prefixSet = new Set<string>();
  let canUseIndex = rawTerms.length > 0;

  for (const term of rawTerms) {
    let termIndexed = false;

    const cjkRuns = term.match(CJK_RUN_RE) ?? [];
    for (const run of cjkRuns) {
      if (run.length >= 3) {
        for (let i = 0; i <= run.length - 3 && exactSet.size < 24; i += 1) {
          exactSet.add(run.slice(i, i + 3));
        }
        termIndexed = true;
      } else if (run.length === 2) {
        exactSet.add(run);
        termIndexed = true;
      }
    }

    const asciiMatches = term.match(ASCII_TOKEN_RE) ?? [];
    for (const m of asciiMatches) {
      const lower = m.toLowerCase();
      if (lower.length >= 2 && prefixSet.size < 12) {
        prefixSet.add(lower);
        termIndexed = true;
      }
    }

    if (!termIndexed) {
      canUseIndex = false;
    }
  }

  return {
    rawTerms,
    exactTokens: Array.from(exactSet),
    prefixTerms: Array.from(prefixSet),
    canUseIndex: canUseIndex && (exactSet.size > 0 || prefixSet.size > 0),
  };
}
