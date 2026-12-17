// Check values rather than integration names. Never echo a match into the build log.
export const realIdShape = /\bIT\d{6,}\b|\buserKey["']?\s*:\s*["']\d{16,}|\btbl[a-z0-9]{13,}\b|(?:\bbase=|\/(?:base|docx|wiki|sheets)\/)[a-z0-9]{20,}|\/detail\/\d{9,}/i;
const secretShape = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|npm_)[a-zA-Z0-9_-]{24,}|\/open-apis\/bot\/v2\/hook\/[a-f0-9-]{32,}/;

export function checkPublicText(file, text) {
  if (realIdShape.test(text) || secretShape.test(text)) {
    throw new Error(file + ": possible real resource ID or credential in public content");
  }
}
