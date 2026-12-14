import { describe, expect, it, vi } from "vitest";
import { locate, runTool, type ReadRoot } from "./data.js";
import { parseFile } from "./data-parse.js";
import { SpecError } from "./errors.js";

describe("parseFile", () => {
  it("parses by extension", () => {
    expect(parseFile("a.json", '﻿[{"x":1}]')).toMatchObject({ kind: "json", rows: [{ x: 1 }], data: [{ x: 1 }] });
    expect(parseFile("a.json", '{"x":1}')).toMatchObject({ kind: "json", rows: [], data: { x: 1 } });
    expect(parseFile("a.jsonl", '{"x":1}\n\n{"x":2}\n').rows).toEqual([{ x: 1 }, { x: 2 }]);
    expect(parseFile("a.csv", 'name,n,ok,note\n"Smith, J",007,true,\r\nAna,1.5,FALSE,"say ""hi"""\n').rows).toEqual([
      { name: "Smith, J", n: "007", ok: true, note: null },
      { name: "Ana", n: 1.5, ok: false, note: 'say "hi"' },
    ]);
    expect(parseFile("a.tsv", "a\tb\n1\tx\n").rows).toEqual([{ a: 1, b: "x" }]);
    expect(parseFile("notes.log", "hello")).toMatchObject({ kind: "text", rows: [], text: "hello" });
  });

  it("refuses malformed files with a SpecError", () => {
    expect(() => parseFile("a.json", "{")).toThrow(SpecError);
    expect(() => parseFile("a.jsonl", "{}\nnope")).toThrow(/line 2/u);
    expect(() => parseFile("a.csv", 'a\n"open')).toThrow(/never closes/u);
    expect(() => parseFile("a.csv", "a,a\n1,2")).toThrow(/twice/u);
    expect(() => parseFile("a.csv", "a\n1,2")).toThrow(/2 cells/u);
  });
});

describe("locate", () => {
  const roots: ReadRoot[] = [{ name: "workspace", rootPath: "/w/repo", hostId: "h" }, { name: "thread storage", rootPath: "/w/repo/.bb/store", hostId: "h" }, { name: "/tmp", rootPath: "/tmp", hostId: "h" }];

  it("resolves relative paths in the first root and absolute ones in the deepest root", () => {
    expect(locate(roots, "out/r.json")).toMatchObject({ root: roots[0], file: "out/r.json" });
    expect(locate(roots, "/w/repo/.bb/store/x.csv")).toMatchObject({ root: roots[1], file: "x.csv" });
    expect(locate(roots, "/tmp/a/../b.txt")).toMatchObject({ root: roots[2], file: "b.txt" });
  });

  it("refuses escapes", () => {
    for (const bad of ["", "../x", "a/../../x", "/etc/passwd", "/w/repo2/x", "/tmp", "/w/repo/../etc"]) expect(() => locate(roots, bad), bad).toThrow();
  });
});

describe("runTool", () => {
  const bb = { sdk: {} } as never;
  it("names unknown tools and needs a thread", async () => {
    await expect(runTool(bb, { tool: "nope", args: {} })).rejects.toThrow(/Unknown tool "nope"/u);
    await expect(runTool(bb, { tool: "commits", args: {} })).rejects.toThrow(/needs a thread/u);
  });

  it("resolves relative assets against the page directory first and falls back to the source root", async () => {
    const files = new Map<string, { content: string; contentEncoding: "base64" | "utf8"; sizeBytes: number }>([
      ["/store/proof/before.png", { content: "AAAA", contentEncoding: "base64", sizeBytes: 3 }],
      ["/store/shared/logo.png", { content: "BBBB", contentEncoding: "base64", sizeBytes: 3 }],
    ]);
    const fakeBb = {
      sdk: {
        files: {
          read: async ({ path: filePath }: { path: string }) => {
            const hit = files.get(filePath);
            if (!hit) throw Object.assign(new Error("not found"), { status: 404 });
            return hit;
          },
        },
      },
    } as never;
    const roots: ReadRoot[] = [
      { name: "thread storage (proof)", rootPath: "/store/proof", hostId: "h" },
      { name: "thread storage", rootPath: "/store", hostId: "h" },
    ];
    expect(await runTool(fakeBb, { threadId: "t1", tool: "asset", args: { path: "./before.png" }, roots })).toEqual({ dataUrl: "data:image/png;base64,AAAA" });
    expect(await runTool(fakeBb, { threadId: "t1", tool: "asset", args: { path: "proof/before.png" }, roots })).toEqual({ dataUrl: "data:image/png;base64,AAAA" });
    expect(await runTool(fakeBb, { threadId: "t1", tool: "asset", args: { path: "shared/logo.png" }, roots })).toEqual({ dataUrl: "data:image/png;base64,BBBB" });
  });

  it("reads commits through bb--git workspaceStatus RPC", async () => {
    const callRpc = vi.fn(async ({ outputSchema }: { pluginId: string; method: string; input: unknown; outputSchema: { parse: (v: unknown) => unknown } }) =>
      outputSchema.parse({
        outcome: "available",
        workspace: {
          branch: { currentBranch: "feat/pages", defaultBranch: "main" },
          mergeBase: {
            mergeBaseBranch: "main",
            aheadCount: 2,
            behindCount: 1,
            commits: [
              { sha: "1111111", shortSha: "1111111", subject: "First", authorName: "Ada", authoredAt: 1_700_000_000_000 },
              { sha: "2222222", shortSha: "2222222", subject: "Second", authorName: "Lin", authoredAt: 1_700_000_001_000 },
            ],
          },
        },
      }),
    );
    const fakeBb = {
      sdk: {
        threads: { get: async () => ({ environment: { id: "env-1", branchName: "feat/pages" } }) },
        plugins: { callRpc },
      },
    } as never;
    const out = await runTool(fakeBb, { threadId: "t1", tool: "commits", args: { limit: 1 } });
    expect(callRpc).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "bb--git",
      method: "workspaceStatus",
      input: { environmentId: "env-1" },
    }));
    expect(out).toEqual({
      branch: "feat/pages",
      base: "main",
      ahead: 2,
      behind: 1,
      commits: [{ sha: "1111111", shortSha: "1111111", subject: "First", author: "Ada", date: new Date(1_700_000_000_000).toISOString() }],
    });

    callRpc.mockResolvedValueOnce({ outcome: "not_applicable", message: "Not a git repo." });
    await expect(runTool(fakeBb, { threadId: "t1", tool: "commits", args: {} })).rejects.toThrow("Not a git repo.");
  });

  it("reads uncommitted changes through bb--git files RPC", async () => {
    const callRpc = vi.fn(async ({ outputSchema }: { pluginId: string; method: string; input: unknown; outputSchema: { parse: (v: unknown) => unknown } }) =>
      outputSchema.parse({
        outcome: "available",
        files: [
          { path: "a.ts", previousPath: null, changeKind: "modified", additions: 3, deletions: 1, binary: false, origin: "tracked", loadMode: "auto", revision: "r1" },
        ],
        initialPatches: [{ path: "a.ts", patch: "@@ -1 +1 @@\n-old\n+new", truncated: false }],
        truncated: false,
      }),
    );
    const fakeBb = {
      sdk: {
        threads: { get: async () => ({ environment: { id: "env-1" } }) },
        plugins: { callRpc },
      },
    } as never;
    const out = await runTool(fakeBb, { threadId: "t1", tool: "changes", args: {} });
    expect(callRpc).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "bb--git",
      method: "files",
      input: { environmentId: "env-1", target: { type: "uncommitted" }, ignoreWhitespace: false },
    }));
    expect(out).toEqual({
      files: [{ path: "a.ts", previousPath: null, status: "modified", additions: 3, deletions: 1, binary: false, patch: "@@ -1 +1 @@\n-old\n+new" }],
      additions: 3,
      deletions: 1,
      truncated: false,
    });

    callRpc.mockResolvedValueOnce({ outcome: "unavailable", failure: { message: "Host offline" } });
    await expect(runTool(fakeBb, { threadId: "t1", tool: "changes", args: {} })).rejects.toThrow("Host offline");
  });

  it("reads pull request status through bb--github-pr-status pullRequests RPC", async () => {
    const callRpc = vi.fn(async ({ outputSchema }: { pluginId: string; method: string; input: unknown; outputSchema: { parse: (v: unknown) => unknown } }) =>
      outputSchema.parse({
        "env-1": {
          outcome: "available",
          pullRequest: {
            number: 42,
            title: "Migrate pages",
            url: "https://github.com/org/repo/pull/42",
            state: "open",
            baseRefName: "main",
            headRefName: "feat/pages",
            updatedAt: "2026-12-14T00:00:00Z",
            checks: { state: "passing", passedCount: 2, failedCount: 0, pendingCount: 0, totalCount: 2 },
            review: { state: "approved" },
            mergeability: { state: "mergeable" },
            attention: "ready_to_merge",
          },
        },
      }),
    );
    const fakeBb = {
      sdk: {
        threads: { get: async () => ({ environment: { id: "env-1" } }) },
        plugins: { callRpc },
      },
    } as never;
    const out = await runTool(fakeBb, { threadId: "t1", tool: "pull_request", args: {} });
    expect(callRpc).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "bb--github-pr-status",
      method: "pullRequests",
      input: { keys: ["env-1"] },
    }));
    expect(out).toEqual({
      pullRequest: {
        number: 42,
        title: "Migrate pages",
        url: "https://github.com/org/repo/pull/42",
        state: "open",
        base: "main",
        head: "feat/pages",
        updatedAt: "2026-12-14T00:00:00Z",
        checks: { state: "passing", passed: 2, failed: 0, pending: 0, total: 2 },
        review: "approved",
        mergeable: "mergeable",
        attention: "ready_to_merge",
      },
      message: "",
    });

    callRpc.mockResolvedValueOnce({ "env-1": { outcome: "absent" } });
    expect(await runTool(fakeBb, { threadId: "t1", tool: "pull_request", args: {} })).toEqual({
      pullRequest: null,
      message: "This branch has no pull request.",
    });

    callRpc.mockResolvedValueOnce({ "env-1": { outcome: "unavailable", message: "gh not authenticated" } });
    await expect(runTool(fakeBb, { threadId: "t1", tool: "pull_request", args: {} })).rejects.toThrow("gh not authenticated");
  });
});
