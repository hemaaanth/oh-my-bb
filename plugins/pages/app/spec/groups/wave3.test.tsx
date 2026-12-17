// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Renderer } from "@openuidev/react-lang";
import { createParser, type LibraryJSONSchema } from "@openuidev/lang-core";
import schema from "../../../server/spec/library.schema.json";
import { specLibrary } from "../catalog.js";
import { fallbackHost, HostContext } from "../host.js";
import { snapshotMarkdown } from "../markdown.js";
import { checkOpenUi } from "../../../server/spec/check.js";
import { describeCron, nextCronRuns, parseCron } from "./cron-logic.js";
import { diffWords } from "./evidence-logic.js";
import { evaluateRegexSync, formatCurl, hasNestedQuantifier } from "./dev-extra.js";

const parser = createParser(schema as unknown as LibraryJSONSchema);
const chat = { ...fallbackHost, kind: "chat" as const, replies: true };

afterEach(cleanup);

function renderSpec(code: string, hostOverrides: Partial<typeof chat> = {}) {
  return render(
    <HostContext.Provider value={{ ...chat, ...hostOverrides }}>
      <Renderer response={code} library={specLibrary} isStreaming={false} />
    </HostContext.Provider>,
  );
}

describe("Wave 3 components", () => {
  it("renders Delta with polarity colors and currency/unit formatting", async () => {
    renderSpec('root = Stack([Delta("p95 Latency", 400, 300, "ms", "lower"), Delta("ARR", 10000, 12500, "$", "higher")])');
    expect(await screen.findByText("p95 Latency")).toBeTruthy();
    expect(screen.getByText(/▼ -100 ms \(-25\.0%\)/)).toBeTruthy();
    expect(screen.getByText(/▲ \+\$2,500 \(\+25\.0%\)/)).toBeTruthy();
  });

  it("parses, describes, and renders Cron schedules with next runs", async () => {
    const weekday = parseCron("30 9 * * 1-5");
    expect(weekday.ok).toBe(true);
    if (weekday.ok) {
      expect(describeCron(weekday.value)).toBe("At 09:30, on weekdays (Mon–Fri)");
      const runs = nextCronRuns(weekday.value, 3, new Date("2026-06-15T00:00:00Z"), "America/New_York");
      expect(runs).toHaveLength(3);
      expect(runs[0]).toContain("America/New_York");
    }

    const impossible = parseCron("0 0 30 2 *");
    expect(impossible.ok).toBe(true);
    if (impossible.ok) expect(nextCronRuns(impossible.value, 5, new Date("2026-06-15T00:00:00Z"))).toEqual([]);

    expect(parseCron("bad cron")).toMatchObject({ ok: false });

    renderSpec('root = Cron("*/15 * * * *", "Poller", "Invalid/Zone")');
    expect(await screen.findByText("Every 15 minutes")).toBeTruthy();
    expect(screen.getByText("Invalid/Zone → UTC")).toBeTruthy();
  });

  it("renders ContextMeter warning levels and segments", async () => {
    const { container } = renderSpec('root = ContextMeter(185000, 200000, [{label: "History", value: 140000, tone: "info"}, {label: "Files", value: 45000, tone: "warning"}], "Claude context")');
    const meter = await screen.findByRole("meter", { name: "Claude context" });
    expect(meter.getAttribute("aria-valuenow")).toBe("185000");
    expect(screen.getByText("Near limit")).toBeTruthy();
    expect(screen.getByText("185k / 200k")).toBeTruthy();
    const historySeg = container.querySelector('[data-context-segment="History"]');
    const filesSeg = container.querySelector('[data-context-segment="Files"]');
    const historyDot = container.querySelector('[data-context-dot="History"]');
    expect(historySeg?.className).toContain("bg-primary");
    expect(filesSeg?.className).toContain("bg-warning");
    expect(historyDot?.className).toContain("bg-primary");
    expect(historySeg?.getAttribute("style") ?? "").not.toContain("--bb-");
    expect(historyDot?.getAttribute("style") ?? "").not.toContain("--bb-");
    expect(screen.getByText("140k · 70%")).toBeTruthy();
  });

  it("masks secrets by default in HttpExchange and Copy as curl", async () => {
    expect(formatCurl("POST", "https://api.test/v1", { Authorization: "Bearer supersecret123", Accept: "application/json" }, { a: 1 })).not.toContain("supersecret123");
    expect(formatCurl("POST", "https://api.test/v1", { Authorization: "Bearer supersecret123" }, undefined, true)).toContain("supersecret123");

    renderSpec('root = HttpExchange("POST", "https://api.test/v1/login", 200, {headers: {"Authorization": "Bearer supersecret123"}, body: {user: "ada"}}, {headers: {"Set-Cookie": "sid=xyz"}, body: {ok: true}}, 42)');
    expect(await screen.findByText("POST")).toBeTruthy();
    expect(screen.getByText("42 ms")).toBeTruthy();
    expect(screen.queryByText(/sid=xyz/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show secrets" }));
    expect(screen.getByText("sid=xyz")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Request" }));
    expect(screen.getByText("Bearer supersecret123")).toBeTruthy();
  });

  it("steps through AnnotatedCode notes and opens linked file", async () => {
    const openFile = vi.fn().mockResolvedValue(true);
    renderSpec(
      'root = AnnotatedCode("const a = 1;\\nconst b = 2;\\nreturn a + b;", [{line: 1, title: "Init", text: "First binding"}, {line: 3, title: "Sum", text: "Returns total"}], "ts", "src/math.ts")',
      { openFile },
    );
    expect(await screen.findByText("First binding")).toBeTruthy();
    expect(screen.queryByText("Returns total")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next note" }));
    expect(screen.getByText("Returns total")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openFile).toHaveBeenCalledWith("src/math.ts", 3);

    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByText("First binding")).toBeTruthy();
    expect(screen.getByText("Returns total")).toBeTruthy();
  });

  it("renders SchemaDiff with breaking change badges", async () => {
    renderSpec('root = SchemaDiff([{table: "users", op: "alter", columns: [{op: "add", name: "role", type: "text", nullable: false}, {op: "drop", name: "old_col", type: "int"}]}], "0042.sql")');
    expect(await screen.findByText("0042.sql")).toBeTruthy();
    expect(screen.getByText("1 breaking change")).toBeTruthy();
    expect(screen.getByText("old_col")).toBeTruthy();
  });

  it("evaluates Regex matches safely and blocks catastrophic nested quantifiers", async () => {
    expect(hasNestedQuantifier("(a+)+")).toBe(true);
    expect(hasNestedQuantifier("([a-z]+)")).toBe(false);
    expect(evaluateRegexSync("(a+)+", "g", ["aaaaaaaaaaaaaaaaX"])).toMatchObject({ ok: false });

    renderSpec('root = Regex("([a-z]+)/(\\\\d+)", "g", ["pages/42", "none"], "Parser")');
    expect(await screen.findByText("1 match")).toBeTruthy();
    const input = screen.getByLabelText("Regex pattern");
    fireEvent.change(input, { target: { value: "none" } });
    expect(screen.getByText("1 match")).toBeTruthy();
  });

  it("computes word diff and switches views in Redline", async () => {
    const spans = diffWords("Ship on Friday morning", "Ship on Thursday afternoon");
    expect(spans).toEqual([
      { type: "equal", text: "Ship on " },
      { type: "delete", text: "Friday" },
      { type: "insert", text: "Thursday" },
      { type: "equal", text: " " },
      { type: "delete", text: "morning" },
      { type: "insert", text: "afternoon" },
    ]);

    renderSpec('root = Redline({before: "Ship on Friday", after: "Ship on Thursday"}, "Headline")');
    expect(await screen.findByText("Friday")).toBeTruthy();
    expect(screen.getByText("Thursday")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /^clean$/i }));
    expect(screen.getByText("Ship on Thursday")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /^original$/i }));
    expect(screen.getByText("Ship on Friday")).toBeTruthy();
  });

  it("renders FeatureMatrix grouped capabilities and flags matrix-like Tables in page_check", async () => {
    renderSpec('root = FeatureMatrix(["Free", {label: "Pro", highlight: true}], [{feature: "Live cards", group: "Core", values: [true, true]}, {feature: "SSO", group: "Security", values: [false, "partial"]}], "Plans")');
    expect(await screen.findByText("Core")).toBeTruthy();
    expect(screen.getByText("partial")).toBeTruthy();
    expect(screen.getAllByLabelText("Yes")).toHaveLength(2);
    expect(screen.getAllByLabelText("No")).toHaveLength(1);

    const hintCheck = checkOpenUi('root = Table(["Feature", "Free", "Pro"], [["SSO", "no", "yes"], ["API", "yes", "yes"], ["Audit", "no", "partial"]])');
    expect(hintCheck.ok).toBe(true);
    expect(hintCheck.issues.some((i) => i.message.includes("FeatureMatrix"))).toBe(true);
  });

  it("scrubs TimeZones and finds best working-hours overlap", async () => {
    renderSpec('root = TimeZones([{label: "London", tz: "Europe/London"}, {label: "NYC", tz: "America/New_York"}], 2, "Sync")');
    expect(await screen.findByText("02:00 UTC")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Best overlap" }));
    expect(screen.queryByText("02:00 UTC")).toBeNull();
    expect(screen.getAllByText("Work")).toHaveLength(2);
  });
});

describe("Wave 3 Markdown export and outlines", () => {
  it("exports all 10 Wave 3 components to Markdown without leaking HttpExchange secrets and outlines cleanly", () => {
    const code = [
      'a = Delta("Latency", 200, 120, "ms", "lower")',
      'b = Cron("0 9 * * 1-5", "Triage", "UTC")',
      'c = ContextMeter(50000, 200000, [{label: "System", value: 50000}], "Tokens")',
      'd = HttpExchange("GET", "https://api.example.com/me", 200, {headers: {"Authorization": "Bearer supersecret"}}, {body: {ok: true}}, 15)',
      'e = AnnotatedCode("const x = 1;", [{line: 1, title: "Var", text: "Declares x"}], "ts", "a.ts")',
      'f = SchemaDiff([{table: "users", op: "alter", columns: [{op: "drop", name: "legacy"}]}], "Migration")',
      'g = Regex("a+", "g", ["aa", "b"], "Digits")',
      'h = Redline({before: "old text", after: "new text"}, "Edit")',
      'i = FeatureMatrix(["Free", "Pro"], [{feature: "SSO", values: [false, true]}], "Plans")',
      'j = TimeZones([{label: "UTC", tz: "UTC"}], 15, "Team")',
      'root = Stack([a, b, c, d, e, f, g, h, i, j])',
    ].join("\n");

    const checked = checkOpenUi(code);
    expect(checked.ok).toBe(true);
    expect(checked.outline).toContain("Delta: Latency");
    expect(checked.outline).toContain("HttpExchange: GET https://api.example.com/me (200)");
    expect(checked.outline).toContain("FeatureMatrix \"Plans\": 1 features × 2 cols");

    const md = snapshotMarkdown(parser.parse(code));
    expect(md).toContain("**Latency**");
    expect(md).toContain("weekdays (Mon–Fri)");
    expect(md).toContain("**Tokens**: 50000 / 200000 (25%)");
    expect(md).not.toContain("supersecret");
    expect(md).toContain("Bearer ••••••");
    expect(md).toContain("ALTER users");
    expect(md).toContain("new text");
    expect(md).toContain("| SSO | – | ✓ |");
    expect(md).toContain("**Team** (15:00 UTC)");
  });
});
