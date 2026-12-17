import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { checkSource, formatExamplesText } from "./authoring.js";
import * as data from "./data.js";
import { pagesHost } from "../test-fakes.js";

const host = () => createFakePluginHost({ pluginId: "pages" }).bb;
const block = (code: string) => `<script type="text/openui-lang">${code}</script>`;
afterEach(() => vi.restoreAllMocks());

describe("HTML with embedded OpenUI", () => {
  it("rejects an unknown component even when the surrounding HTML passes", async () => {
    const result = await checkSource(host(), "thr_fixture", block('root = Missing("broken")'), "app");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ report: expect.stringContaining('Unknown component "Missing"') });
  });

  it("checks every block and identifies the failing block", async () => {
    const result = await checkSource(host(), "thr_fixture", block('root = Stat("Count", 2)') + block('root = Missing("broken")'), "app");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ report: expect.stringContaining("OpenUI block 2") });
  });

  it("accepts valid components without executing surrounding JavaScript", async () => {
    const result = await checkSource(host(), "thr_fixture", '<script>throw new Error("must not execute")</script>' + block('root = Stat("Count", 2)'), "app");
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ report: expect.stringContaining("OpenUI block 1") });
  });

  it("preserves JavaScript failures and ignores commented-out blocks", async () => {
    const result = await checkSource(host(), "thr_fixture", '<script>const broken = ;</script><!--' + block('root = Missing("ignored")') + '-->', "app");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ report: expect.not.stringContaining("Unknown component") });
  });

  it("shares the 16-read budget across embedded blocks in the caller's scope", async () => {
    const read = vi.spyOn(data, "runTool").mockResolvedValue({ text: "Loaded" });
    const bb = host();
    const html = Array.from({ length: 17 }, () => block('data = Query("file", {path: "/tmp/example.txt"}, {text: "Default"})\nroot = Text(data.text)')).join("\n");
    const result = await checkSource(bb, "thr_fixture", html, "app");
    expect(result.ok).toBe(true);
    expect(read).toHaveBeenCalledTimes(16);
    expect(read).toHaveBeenCalledWith(bb, { threadId: "thr_fixture", tool: "file", args: { path: "/tmp/example.txt" } });
    expect(result).toMatchObject({ report: expect.stringContaining("Remaining queries use their defaults") });
  });

  it("reports failed embedded data reads instead of accepting the default as proof", async () => {
    vi.spyOn(data, "runTool").mockRejectedValue(new Error("File not found"));
    const result = await checkSource(host(), "thr_fixture", block('data = Query("file", {path: "/tmp/missing"}, {text: "Default"})\nroot = Text(data.text)'), "app");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ report: expect.stringContaining("File not found") });
  });
});

describe("page_examples compact text and page_check hints", () => {
  it("returns a compact full index under 6 KB when names is empty", async () => {
    const { harness } = pagesHost();
    try {
      const text = String(await harness.behavior.callAgentTool("page_examples", { names: [] }, { threadId: "thr_a", projectId: "proj_test" }));
      expect(text.length).toBeLessThan(6000);
      expect(text).toContain("Timeline(items)");
      expect(text).toContain("Recipes");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("returns Recipes, component/group docs, and did-you-mean suggestions", async () => {
    const { harness } = pagesHost();
    try {
      const recipes = String(await harness.behavior.callAgentTool("page_examples", { names: ["Recipes"] }, { threadId: "thr_a", projectId: "proj_test" }));
      expect(recipes).toContain("Multi-component Recipes");
      expect(recipes).toContain("Acceptance(");

      const mixed = String(await harness.behavior.callAgentTool("page_examples", { names: ["Timeline", "dev", "Link", "Audio"] }, { threadId: "thr_a", projectId: "proj_test" }));
      expect(mixed).toContain("## Timeline (data)");
      expect(mixed).toContain("## Benchmark (dev)");
      expect(mixed).toContain("Link (did you mean: File, Sources?)");
      expect(mixed).toContain("Audio (did you mean: Video, Transcript?)");
      expect(formatExamplesText(["Timeline"])).toContain("Timeline(");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("returns outline and shape warnings from page_check while staying ok", async () => {
    const { harness } = pagesHost();
    try {
      const raw = String(await harness.behavior.callAgentTool("page_check", {
        code: 'root = Table(["Check", "Result"], [["Lint", "pass"], ["Tests", "fail"]])',
        language: "openui-lang",
      }, { threadId: "thr_a", projectId: "proj_test" }));
      const parsed = JSON.parse(raw);
      expect(parsed.ok).toBe(true);
      expect(parsed.outline).toContain("Table (2 cols × 2 rows)");
      expect(parsed.issues.some((i: { kind?: string }) => i.kind === "hint")).toBe(true);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("validates Query vs Mutation tools in page_check without running mutations", async () => {
    const kvTool = await checkSource(host(), "thr_fixture", 'q = Query("kv_set", {key: "k", value: "v"}, {ok: false})\nroot = Text(q.ok ? "y" : "n")', "openui-lang");
    expect(kvTool.ok).toBe(false);
    expect(kvTool.language === "openui-lang" && kvTool.issues.some((i) => i.component === "Query" && i.message.includes("Mutation"))).toBe(true);

    const readMut = await checkSource(host(), "thr_fixture", 'm = Mutation("changes", {})\nroot = Button("Go", @Run(m))', "openui-lang");
    expect(readMut.ok).toBe(false);
    expect(readMut.language === "openui-lang" && readMut.issues.some((i) => i.component === "Mutation" && i.message.includes("read-only"))).toBe(true);

    const badMut = await checkSource(host(), "thr_fixture", 'm = Mutation("unknown_mut", {})\nroot = Button("Go", @Run(m))', "openui-lang");
    expect(badMut.ok).toBe(false);
    expect(badMut.language === "openui-lang" && badMut.issues.some((i) => i.component === "Mutation" && i.message.includes("Unknown Mutation tool"))).toBe(true);

    const validMut = await checkSource(host(), undefined, '$v = "hello"\nm = Mutation("kv_set", {key: "k", value: $v})\nroot = Button("Save", @Run(m))', "openui-lang");
    expect(validMut).toMatchObject({ ok: true, issues: [] });

    const dryKv = await checkSource(host(), undefined, 'q = Query("kv_get", {key: "k"}, {found: false, value: null})\nroot = Text(q.found ? q.value : "empty")', "openui-lang");
    expect(dryKv).toMatchObject({ ok: true, issues: [] });
  });
});
