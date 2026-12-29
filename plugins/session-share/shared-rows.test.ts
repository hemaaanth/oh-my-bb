import { describe, expect, it } from "vitest";
import { compactDiff, MAX_DIFF_LINES, MAX_TARGET_CHARS, sensitivePath, sharedWorkRow, type WorkRow } from "./shared-rows.js";

const row = (fields: Partial<WorkRow>): WorkRow => ({ id: "w1", kind: "work", workKind: "command", createdAt: 1, ...fields });
const edit = row({
  workKind: "file-change",
  status: "completed",
  change: {
    path: "/root/.bb-machines/host/checkouts/project-1/src/auth/login.ts",
    diff: "diff --git a/src/auth/login.ts b/src/auth/login.ts\nindex 1..2 100644\n--- a/src/auth/login.ts\n+++ b/src/auth/login.ts\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n",
    diffStats: { added: 1, removed: 1 },
  },
});

describe("sharedWorkRow", () => {
  it("sends nothing on a messages share", () => {
    expect(sharedWorkRow(row({ command: "npm test" }), "messages")).toBeNull();
    expect(sharedWorkRow(edit, "messages")).toBeNull();
  });

  it("shows the tool and a one-line target on a tools share, and no output or diff", () => {
    const shared = sharedWorkRow(row({ command: "npm test\nsecond line", status: "completed", presentation: { label: { completed: "Ran" } } }), "tools")!;
    expect(shared.text).toBe("Ran npm test");
    expect(shared.html).toContain('<span class="tool-label">Ran</span>');
    expect(shared.html).not.toContain("second line");
    const change = sharedWorkRow(edit, "tools")!;
    expect(change.html).toContain("auth/login.ts");
    expect(change.html).toContain('<span class="add">+1</span>');
    expect(change.html).not.toContain('class="diff"');
    expect(change.html).not.toContain("const b");
  });

  it("never sends tool output, even when the row has it", () => {
    const shared = sharedWorkRow({ ...row({ command: "cat notes" }), output: "TOP SECRET OUTPUT", aggregatedOutput: "TOP SECRET OUTPUT" } as WorkRow, "changes")!;
    expect(JSON.stringify(shared)).not.toContain("TOP SECRET");
  });

  it("keeps host paths home: only the file and its folder", () => {
    const shared = sharedWorkRow(edit, "tools")!;
    expect(shared.html).not.toContain(".bb-machines");
    expect(shared.html).not.toContain("/root");
    const read = sharedWorkRow(row({ workKind: "tool", toolName: "Read", toolArgs: { file_path: "/home/pat/secret-project/README.md" } }), "tools")!;
    expect(read.text).toBe("Read secret-project/README.md");
  });

  it("adds a compact diff on a changes share, without file headers", () => {
    const shared = sharedWorkRow(edit, "changes")!;
    expect(shared.html).toContain('<pre class="diff">');
    expect(shared.html).toContain('<span class="diff-line del">-const b = 2;</span>');
    expect(shared.html).toContain('<span class="diff-line add">+const b = 3;</span>');
    expect(shared.html).toContain('<span class="diff-line hunk">');
    expect(shared.html).not.toContain("diff --git");
    expect(shared.html).not.toContain("index 1..2");
  });

  it("caps long targets and long diffs", () => {
    const long = sharedWorkRow(row({ command: "x".repeat(500) }), "tools")!;
    expect(long.text).toBe(`Ran command ${"x".repeat(MAX_TARGET_CHARS - 1)}…`);
    const big = "@@ -1,200 +1,200 @@\n" + Array.from({ length: 200 }, (_, index) => `+line ${index}`).join("\n");
    const { lines, hidden } = compactDiff(big);
    expect(lines).toHaveLength(MAX_DIFF_LINES);
    expect(hidden).toBe(201 - MAX_DIFF_LINES);
    const shared = sharedWorkRow(row({ ...edit, change: { path: "a.ts", diff: big } }), "changes")!;
    expect(shared.html).toContain(`${201 - MAX_DIFF_LINES} more lines not shown`);
  });

  it("removes secrets from targets and diffs", () => {
    const token = "ghp_" + "d".repeat(36);
    const command = sharedWorkRow(row({ command: `curl -H "Authorization: Bearer ${token}" https://api.example.test` }), "tools")!;
    expect(command.html).not.toContain(token);
    const env = sharedWorkRow(row({ ...edit, change: { path: "src/config.ts", diff: "@@ -0,0 +1 @@\n+OPENAI_API_KEY=" + "sk-proj-" + "e".repeat(40) } }), "changes")!;
    expect(env.html).not.toContain("e".repeat(40));
    expect(env.html).toContain("[redacted]");
  });

  it("withholds the whole diff of a secret file and keeps its row", () => {
    for (const path of ["/p/.env", "/p/.env.local", "/p/certs/server.pem", "/p/tls.key", "/p/a.p12", "/p/b.pfx", "/p/app.keystore",
      "/home/u/.ssh/config", "/p/id_rsa", "/p/id_ed25519.pub", "/p/id_ecdsa"]) {
      expect(sensitivePath(path), path).toBe(true);
      const shared = sharedWorkRow(row({ workKind: "file-change", change: { path, diff: "@@ -0,0 +1 @@\n+VALUE=plain-text-here\n", diffStats: { added: 1, removed: 0 } } }), "changes")!;
      expect(shared.html, path).toContain("Diff not shared");
      expect(shared.html, path).toContain("tool-row");
      expect(shared.html, path).not.toContain("plain-text-here");
    }
    // A rename into a secret path is withheld too.
    const moved = sharedWorkRow(row({ workKind: "file-change", change: { path: "/p/notes.txt", movePath: "/p/.env", diff: "+X=plain-text-here" } }), "changes")!;
    expect(moved.html).not.toContain("plain-text-here");
    for (const path of ["/p/src/env.ts", "/p/keys.ts", "/p/docs/ssh.md", "/p/environment.md"]) expect(sensitivePath(path), path).toBe(false);
  });

  it("masks a key body in a diff hunk that has no key header", () => {
    const body = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB"];
    const shared = sharedWorkRow(row({ workKind: "file-change", change: { path: "/p/src/fixture.ts", diff: `@@ -1,0 +1,4 @@\n+const key = \x60\n+${body[0]}\n+${body[1]}\n+\x60;\n` } }), "changes")!;
    expect(shared.html).toContain("[redacted]");
    for (const line of body) expect(shared.html).not.toContain(line.slice(0, 20));
  });

  it("escapes HTML in names and targets", () => {
    const shared = sharedWorkRow(row({ command: '<img src=x onerror="alert(1)">' }), "tools")!;
    expect(shared.html).not.toContain("<img");
    expect(shared.html).toContain("&lt;img");
  });

  it("shows an extension card as Not shared, and skips suppressed rows", () => {
    const card = sharedWorkRow(row({ workKind: "extension", presentation: { title: "Private page" } }), "changes")!;
    expect(card.html).toContain("Not shared");
    expect(card.html).not.toContain("Private page");
    expect(sharedWorkRow(row({ presentation: { suppress: true } }), "changes")).toBeNull();
  });
});
