import type { ReplySampleRecord } from "./schemas.js";

export const DEFAULT_AI_GENERATED_TAG = "[AI 生成]";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function resolveAiGeneratedTagText(tagText?: string): string {
  const clean = (tagText ?? "").trim();
  return clean || DEFAULT_AI_GENERATED_TAG;
}

/**
 * Append the configured AI-generated marker to an outgoing reply when enabled.
 * Idempotent: if the reply already ends with the marker, it will not be duplicated.
 */
export function applyAiGeneratedTag(
  text: string,
  opts: { enabled: boolean; tagText?: string },
): string {
  const clean = text.trim();
  if (!clean || !opts.enabled) return clean;
  const tag = resolveAiGeneratedTagText(opts.tagText);
  if (clean === tag || clean.endsWith(tag)) {
    return clean;
  }
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 0 && lines[lines.length - 1] === tag) {
    return clean;
  }
  return `${clean}\n${tag}`;
}

/**
 * Strip a trailing AI-generated marker from a sent reply so style learning
 * and `wasEdited` checks operate on the user's actual message text.
 */
export function stripAiGeneratedTag(text: string, tagText?: string): string {
  let out = text.trim();
  if (!out) return "";
  const candidates = Array.from(
    new Set([resolveAiGeneratedTagText(tagText), DEFAULT_AI_GENERATED_TAG].filter(Boolean)),
  );
  for (const tag of candidates) {
    const re = new RegExp(`(?:\\r?\\n|\\s)*${escapeRegExp(tag)}\\s*$`);
    if (re.test(out)) {
      out = out.replace(re, "").trim();
    }
  }
  return out;
}

/** A marker, spacing or punctuation change alone does not establish authorship. */
export function normalizeReplyText(text: string, aiTagText?: string): string {
  return stripAiGeneratedTag(text, aiTagText).normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{Cf}]/gu, "");
}

export function isEditedReplySample(
  sample: Pick<ReplySampleRecord, "aiDraft" | "finalReply" | "wasEdited">,
  aiTagText?: string,
): boolean {
  if (!sample.wasEdited) return false;
  const reply = normalizeReplyText(sample.finalReply, aiTagText);
  return reply.length > 0 && reply !== normalizeReplyText(sample.aiDraft, aiTagText);
}
