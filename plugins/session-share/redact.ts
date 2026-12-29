/**
 * Server-side secret removal for everything a guest receives: messages,
 * drafts, tool summaries and diffs. It is a safety net, not a guarantee.
 * A secret in a form these patterns do not know still goes through.
 */

export const REDACTED = "[redacted]";

/** Names that mark a value as secret in `.env` text, config and code. */
const SECRET_NAME =
  String.raw`[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|session[_-]?key|signing[_-]?key|webhook[_-]?secret)[A-Za-z0-9_.-]*`;

/** Each pattern replaces the whole match with REDACTED. */
const WHOLE_MATCH: readonly RegExp[] = [
  // PEM private key blocks. A draft may hold the start of a block without its end.
  /-----BEGIN[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // GitHub tokens.
  /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g,
  // Anthropic and OpenAI keys, and other `sk-` keys.
  /\bsk-(?:ant-[a-z0-9]*-?|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{12,}/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{12,}\b/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
  // Slack, Stripe, Google and npm tokens.
  /\bxox[abposre]-[A-Za-z0-9-]{10,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
];

/** Patterns that keep a name and replace only the secret part (group 2). */
const KEEP_NAME: readonly RegExp[] = [
  // Authorization headers: `Authorization: Bearer abc`, `-H "Authorization: token abc"`.
  /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|bot|digest)?\s*)([^\s"',;]{4,})/gi,
  // A bare bearer token anywhere.
  /\b(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
  // `.env` lines, config and code: `API_KEY=abc`, `password: "abc"`, `"token": "abc"`.
  new RegExp(String.raw`(\b${SECRET_NAME}["']?\s*[:=]\s*["'\x60]?)([A-Za-z0-9_\-+/=.~:@!#$%^&*?]{6,})(?![\w(])`, "gi"),
  // Passwords in URLs: `postgres://user:pass@host`.
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(?=@)/gi,
];

/** Remove known secret shapes from text. Safe to run twice. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text;
  for (const pattern of WHOLE_MATCH) result = result.replace(pattern, REDACTED);
  for (const pattern of KEEP_NAME) {
    result = result.replace(pattern, (match, name: string, secret: string) =>
      secret === REDACTED || secret.startsWith("[redacted") ? match : `${name}${REDACTED}`);
  }
  return result;
}

/**
 * The part of a streaming draft that is safe to redact now: up to its last
 * whitespace. A secret arrives a few characters at a time, and a partial one
 * matches no pattern. So the last, unfinished word waits until it is complete.
 */
export function completeWords(text: string): string {
  const match = /\s(?=\S*$)/.exec(text);
  return match ? text.slice(0, match.index + 1) : "";
}
