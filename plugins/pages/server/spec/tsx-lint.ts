// Static validation for sandboxed React TSX apps (`ReactApp` and ```pages-tsx``` fences).
import { compileTsx } from "../../app/apps/tsxTransform.js";
import { lintApp } from "./app-lint.js";
import { formatDiagnostics, type Diagnostic } from "./diagnostics.js";

export function checkTsxApp(code: string): { readonly ok: boolean; readonly report: string; readonly issues: Diagnostic[] } {
  const compiled = compileTsx(code);
  if (!compiled.ok) {
    const issue: Diagnostic = {
      severity: "error",
      line: compiled.line ?? 1,
      column: compiled.column ?? 1,
      message: compiled.error,
    };
    return {
      ok: false,
      issues: [issue],
      report: `Fix before replying (lines are the TSX component's):\n${formatDiagnostics([issue])}`,
    };
  }

  const findings = lintApp(`<script>${compiled.js}</script>`);
  if (findings.length === 0) {
    return {
      ok: true,
      issues: [],
      report: "No errors or warnings in the React TSX component. Checked syntax, allowed React imports, resource loads, dialogs, and gesture calls.",
    };
  }

  return {
    ok: !findings.some((finding) => finding.severity === "error"),
    issues: findings,
    report: `Fix before replying:\n${formatDiagnostics(findings)}`,
  };
}
