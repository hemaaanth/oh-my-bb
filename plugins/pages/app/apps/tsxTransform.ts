// Compiles TypeScript + JSX ("tsx") for zero-network sandboxed React apps using Sucrase (MIT).
// Keeps this module free of the heavyweight React sandbox bundle so server lint/check can import it cleanly.
import { transform } from "sucrase";

export const MAX_TSX_CHARS = 100_000;

export const ALLOWED_TSX_IMPORTS = new Set([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/client",
]);

export interface TsxImportHit {
  readonly specifier: string;
  readonly line: number;
  readonly column: number;
}

export type TsxCompileResult =
  | { readonly ok: true; readonly js: string; readonly title: string }
  | { readonly ok: false; readonly error: string; readonly line?: number; readonly column?: number };

interface StringInfo {
  readonly value: string;
  readonly line: number;
  readonly column: number;
}

/**
 * Replaces comments and string/template bodies with spaces (preserving newlines)
 * so import/require matching sees exact code offsets without false positives inside
 * comments or string literals.
 */
function maskCommentsAndStrings(source: string): { code: string; strings: Map<number, StringInfo> } {
  const out: string[] = [];
  const strings = new Map<number, StringInfo>();
  let line = 1;
  let col = 1;
  let i = 0;

  const pushSpace = (ch: string) => {
    if (ch === "\n") {
      out.push("\n");
      line += 1;
      col = 1;
    } else {
      out.push(" ");
      col += 1;
    }
  };

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      pushSpace(ch);
      pushSpace(next);
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        pushSpace(source[i]!);
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      pushSpace(ch);
      pushSpace(next);
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        pushSpace(source[i]!);
        i += 1;
      }
      if (i < source.length) {
        pushSpace(source[i]!);
        pushSpace(source[i + 1] ?? "");
        i += 2;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      out.push(quote);
      col += 1;
      i += 1;
      let raw = "";
      while (i < source.length) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < source.length) {
          raw += source[i + 1]!;
          pushSpace(c);
          pushSpace(source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(quote);
          col += 1;
          i += 1;
          break;
        }
        raw += c;
        pushSpace(c);
        i += 1;
      }
      strings.set(startOffset, { value: raw, line: startLine, column: startCol });
      continue;
    }

    if (ch === "`") {
      out.push("`");
      col += 1;
      i += 1;
      while (i < source.length) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < source.length) {
          pushSpace(c);
          pushSpace(source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === "`") {
          out.push("`");
          col += 1;
          i += 1;
          break;
        }
        pushSpace(c);
        i += 1;
      }
      continue;
    }

    out.push(ch);
    if (ch === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    i += 1;
  }

  return { code: out.join(""), strings };
}

/** Finds static imports, re-exports, dynamic `import("...")`, and `require("...")` specifiers with 1-based locations. */
export function scanTsxImports(source: string): TsxImportHit[] {
  const { code, strings } = maskCommentsAndStrings(source);
  const hits: TsxImportHit[] = [];
  const seen = new Set<number>();

  const patterns = [
    /\b(?:import|export)\s+(?:[^;{}]*|\{[^}]*\})\s*from\s*(["'])[^"']*\1/g,
    /(?:^|[;\n{])\s*import\s+(["'])[^"']*\1/g,
    /\bimport\s*\(\s*(["'])[^"']*\1/g,
    /\brequire\s*\(\s*(["'])[^"']*\1/g,
  ];

  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const full = match[0]!;
      const quoteChar = match[1]!;
      const relQuote = full.indexOf(quoteChar);
      if (relQuote < 0) continue;
      const quoteOffset = (match.index ?? 0) + relQuote;
      if (seen.has(quoteOffset)) continue;
      const info = strings.get(quoteOffset);
      if (!info) continue;
      seen.add(quoteOffset);
      hits.push({ specifier: info.value, line: info.line, column: info.column });
    }
  }

  hits.sort((a, b) => a.line - b.line || a.column - b.column);
  return hits;
}

/** Infers a concise human title from `// title: ...`, `export const title = "..."`, or the main component function name. */
export function inferTsxTitle(source: string): string {
  const commentMatch = /^\s*\/\/\s*title\s*:\s*(.+)$/im.exec(source);
  if (commentMatch?.[1]?.trim()) return commentMatch[1].trim().slice(0, 80);

  const exportTitleMatch = /\bexport\s+const\s+title\s*=\s*(["'])([^"'\n]+)\1/.exec(source);
  if (exportTitleMatch?.[2]?.trim()) return exportTitleMatch[2].trim().slice(0, 80);

  const defaultFn = /\bexport\s+default\s+function\s+([A-Z][A-Za-z0-9_]*)\b/.exec(source);
  if (defaultFn?.[1] && defaultFn[1] !== "App") return defaultFn[1].slice(0, 80);

  const namedFn = /\bfunction\s+([A-Z][A-Za-z0-9_]*)\s*\(/.exec(source);
  if (namedFn?.[1] && namedFn[1] !== "App") return namedFn[1].slice(0, 80);

  return "React App";
}

function extractSyntaxPosition(error: unknown): { line?: number; column?: number } {
  const withLoc = error as { loc?: { line?: number; column?: number }; message?: string } | null;
  if (withLoc?.loc && typeof withLoc.loc.line === "number") {
    return {
      line: withLoc.loc.line,
      column: typeof withLoc.loc.column === "number" ? withLoc.loc.column + 1 : undefined,
    };
  }
  const msg = error instanceof Error ? error.message : "";
  const match = /\((\d+):(\d+)\)/.exec(msg);
  if (match) return { line: Number(match[1]), column: Number(match[2]) };
  return {};
}

/** Validates allowed React imports and compiles TypeScript + JSX into CommonJS JavaScript using classic JSX calls. */
export function compileTsx(source: string): TsxCompileResult {
  if (!source || !source.trim()) {
    return { ok: false, error: "TSX app source is empty." };
  }
  if (source.length > MAX_TSX_CHARS) {
    return { ok: false, error: `TSX source is ${source.length} characters; max is ${MAX_TSX_CHARS}.` };
  }

  for (const hit of scanTsxImports(source)) {
    if (!ALLOWED_TSX_IMPORTS.has(hit.specifier)) {
      return {
        ok: false,
        error: `Import "${hit.specifier}" is not available in the zero-network sandbox. Only "react" imports are supported; inline helpers or SVG instead.`,
        line: hit.line,
        column: hit.column,
      };
    }
  }

  try {
    const out = transform(source, {
      transforms: ["typescript", "jsx", "imports"],
      jsxRuntime: "classic",
      jsxPragma: "React.createElement",
      jsxFragmentPragma: "React.Fragment",
      production: true,
    });
    return {
      ok: true,
      js: out.code,
      title: inferTsxTitle(source),
    };
  } catch (error) {
    const pos = extractSyntaxPosition(error);
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...pos,
    };
  }
}
