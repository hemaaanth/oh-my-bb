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

/** A command-line flag that takes a secret: `--token`, `--password`, `--api-key`. Not `--max-tokens`. */
const SECRET_FLAG = String.raw`(?<![\w-])--?[A-Za-z0-9_-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credentials?|session[_-]?key|signing[_-]?key)[A-Za-z0-9_-]*(?<![Tt]okens)`;

/**
 * A quoted value after `prefix`, for each quote. A closed value is masked up
 * to its real closing quote, past escaped ones. A value with no closing quote
 * yet, as in a draft, is masked to the end of its line.
 */
function quoted(prefix: string): RegExp[] {
  return ['"', "'", "\x60"].flatMap((quote) => {
    const body = String.raw`(?:[^${quote}\\\n]|\\.)+`;
    return [
      new RegExp(String.raw`(${prefix}${quote})(${body})(?=${quote})`, "gi"),
      new RegExp(String.raw`(${prefix}${quote})(${body}\\?|\\)(?=\n|$)`, "gi"),
    ];
  });
}

/** Patterns that keep a name and replace only the secret part (group 2). */
const KEEP_NAME: readonly RegExp[] = [
  // Quoted values, whole, with spaces, punctuation and escaped quotes:
  // `KEY="a b,c!"`, `password: 'x \'y\''`, `--token "a b"`, `--api-key=X`.
  ...quoted(String.raw`\b${SECRET_NAME}["']?\s*[:=]\s*`),
  ...quoted(String.raw`${SECRET_FLAG}(?:\s+|=)`),
  new RegExp(String.raw`(${SECRET_FLAG}(?:\s+|=))([^\s"'\-][^\s"']*)`, "gi"),
  // Authorization headers: `Authorization: Bearer abc`, `-H "Authorization: token abc"`.
  /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|bot|digest)?\s*)([^\s"',;]{4,})/gi,
  // A bare bearer token anywhere.
  /\b(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
  // `.env` lines, config and code: `API_KEY=abc`, `password: "abc"`, `"token": "abc"`.
  new RegExp(String.raw`(\b${SECRET_NAME}["']?\s*[:=]\s*["'\x60]?)([A-Za-z0-9_\-+/=.~:@!#$%^&*?]{6,})(?![\w(])`, "gi"),
  // Passwords in URLs: `postgres://user:pass@host`.
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(?=@)/gi,
];

/** MySQL and MariaDB take a password as `-p X` or `-pX`. Other commands use `-p` for other things. */
const MYSQL_LINE = /\b(?:mysql\w*|mariadb\w*)\b[^\n]*/g;
const MYSQL_PASSWORD = /(\s-p\s*)([^\s\-][^\s]*)/g;

/**
 * One line of a key body: 40 or more base64 characters and nothing else.
 * A diff marker may come first. Hex-only lines, such as commit ids, are not one.
 */
const BASE64_LINE = /^([+\- ]?\s*)([A-Za-z0-9+/]{40,}={0,2})\s*$/;

function keyBodyLine(line: string): boolean {
  const match = BASE64_LINE.exec(line);
  return match !== null && !/^[0-9a-f]+$/i.test(match[2]!);
}

/**
 * One line alone that looks like key material: 60 or more base64 characters
 * with an upper case letter, a lower case letter and a digit. A key whose
 * lines arrive in separate rows has such lines. Hex commit ids have no upper case.
 */
function keyMaterialLine(line: string): boolean {
  const value = BASE64_LINE.exec(line)?.[2];
  return value !== undefined && value.length >= 60 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
}

/**
 * Two or more key body lines in a row are a key without its header, and one
 * key material line is part of a key. Each becomes REDACTED.
 */
function maskKeyBodies(text: string): string {
  const lines = text.split("\n");
  for (let start = 0; start < lines.length;) {
    let end = start;
    while (end < lines.length && keyBodyLine(lines[end]!)) end += 1;
    if (end - start >= 2 || (end - start === 1 && keyMaterialLine(lines[start]!))) {
      for (let index = start; index < end; index += 1) lines[index] = `${BASE64_LINE.exec(lines[index]!)![1]}${REDACTED}`;
    }
    start = Math.max(end, start + 1);
  }
  return lines.join("\n");
}

/** Remove known secret shapes from text. Safe to run twice. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = maskKeyBodies(text);
  for (const pattern of WHOLE_MATCH) result = result.replace(pattern, REDACTED);
  for (const pattern of KEEP_NAME) {
    result = result.replace(pattern, (match, name: string, secret: string) =>
      secret === REDACTED || secret.startsWith("[redacted") ? match : `${name}${REDACTED}`);
  }
  result = result.replace(MYSQL_LINE, (line) => line.replace(MYSQL_PASSWORD, (match, flag: string, secret: string) =>
    secret.startsWith("[redacted") ? match : `${flag}${REDACTED}`));
  return result;
}

/**
 * The part of a streaming draft that is safe to redact now: up to its last
 * whitespace. A secret arrives a few characters at a time, and a partial one
 * matches no pattern. So the last, unfinished word waits until it is complete.
 */
export function completeWords(text: string): string {
  const match = /\s(?=\S*$)/.exec(text);
  const done = match ? text.slice(0, match.index + 1) : "";
  // A key body arrives a line at a time, and one line alone is not masked.
  // So one key body line at the end waits for the next line.
  const lines = done.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last -= 1;
  if (last >= 0 && keyBodyLine(lines[last]!) && !(last > 0 && keyBodyLine(lines[last - 1]!))) {
    return lines.slice(0, last).join("\n") + (last > 0 ? "\n" : "");
  }
  return done;
}
