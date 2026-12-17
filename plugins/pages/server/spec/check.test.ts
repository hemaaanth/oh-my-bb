import { describe, expect, it } from "vitest";
import { checkApp } from "./app-lint.js";
import { checkOpenUi } from "./check.js";

describe("bound-state author checks", () => {
  it("finds a scene failure that appears only at a slider endpoint", () => {
    const code = '$gain = 1\nroot = Stack([Slider("gain", 0, 3, 1, "Gain", $gain), Scene([{shape: "surface", x: [0, 1], z: [0, 1], detail: 2, f: "@Sqrt(" + $gain + " - 1)"}], 120)])';
    const checked = checkOpenUi(code);
    expect(checked.ok).toBe(false);
    expect(checked.issues.some((issue) => issue.kind === "scene" && issue.state?.includes("$gain=0"))).toBe(true);
    expect(checked.issues.filter((issue) => issue.state?.startsWith("default"))).toEqual([]);
  });

  it("checks option values, not their display labels, for conditional shader code", () => {
    const valid = "void mainImage(out vec4 c, in vec2 p) { c = vec4(1.0); }";
    const broken = "void mainImage(out vec4 c, in vec2 p) { c = vec4(typo); }";
    const code = `$mode = "good"\nroot = Stack([Choice("mode", [{label: "Good", value: "good"}, {label: "Broken", value: "bad"}], "Mode", false, $mode), Shader($mode == "good" ? ${JSON.stringify(valid)} : ${JSON.stringify(broken)})])`;
    const checked = checkOpenUi(code);
    expect(checked.ok).toBe(false);
    expect(checked.issues.some((issue) => issue.kind === "shader" && issue.state === '$mode="bad"' && issue.message.includes("typo"))).toBe(true);
    expect(checked.issues.some((issue) => issue.kind === "shader" && issue.state === undefined)).toBe(false);
  });

  it("reports cyclic Query statements and accepts @OpenFile actions", () => {
    const cyclic = checkOpenUi('a = Query("file", {path: b.data.p})\nb = Query("file", {path: a.data.p})\nroot = TextContent("x")');
    expect(cyclic.ok).toBe(false);
    expect(cyclic.issues.some((issue) => issue.kind === "parse" && issue.component === "Query")).toBe(true);

    const openFile = checkOpenUi('root = Button("Inspect", @OpenFile("src/app.ts", 42))');
    expect(openFile.ok).toBe(true);
  });
});

describe("shape hints, readability hints, and rendered outline", () => {
  it("warns when Table mimics Acceptance, Findings, Benchmark, Timeline, Roadmap, Swatches, or BeforeAfter without failing", () => {
    const cases = [
      {
        match: "Acceptance(",
        code: 'root = Table(["Check", "Result", "Evidence"], [["Tests", "pass", "714/714"], ["Lint", "fail", "2 errors"]])',
      },
      {
        match: "Findings(",
        code: 'root = Table(["Severity", "Issue", "File"], [["high", "Retry drops payload", "src/queue.ts"], ["low", "Unused import", "src/db.ts"]])',
      },
      {
        match: "Benchmark(",
        code: 'root = Table(["Metric", "Before", "After"], [["Cold build", "12s", "8s"], ["Bundle", "400KB", "350KB"]])',
      },
      {
        match: "BeforeAfter(",
        code: 'root = Table(["Screen", "Before", "After"], [["Home", "img/home-before.png", "img/home-after.png"], ["Settings", "img/set-before.png", "img/set-after.png"]])',
      },
      {
        match: "Roadmap(",
        code: 'root = Table(["Phase", "Start", "End"], [["API", "2026-01-01", "2026-02-01"], ["UI", "2026-02-01", "2026-03-01"]])',
      },
      {
        match: "Timeline(",
        code: 'root = Table(["Time", "Event", "Impact"], [["09:40", "Deploy", "Low"], ["09:50", "Alert", "High"], ["10:05", "Resolved", "None"]])',
      },
      {
        match: "Swatches(",
        code: 'root = Table(["Token", "Hex"], [["Primary", "#2563eb"], ["Success", "#16a34a"]])',
      },
    ];
    for (const testCase of cases) {
      const checked = checkOpenUi(testCase.code);
      expect(checked.ok, testCase.match).toBe(true);
      expect(checked.issues.some((i) => i.severity === "warning" && i.kind === "hint" && i.component === "Table" && i.message.includes(testCase.match)), testCase.match).toBe(true);
    }
  });

  it("warns on paragraph-length Table cells and before/after Gallery shots", () => {
    const paragraph = "This cell explains a long multi sentence operational rationale that wraps across multiple lines and stops reading cleanly as a compact tabular cell when rendered in chat without full prose layout because it keeps going past two hundred forty characters easily.";
    const longTable = checkOpenUi(`root = Table(["Item", "Notes"], [["A", ${JSON.stringify(paragraph)}]])`);
    expect(longTable.ok).toBe(true);
    expect(longTable.issues.some((i) => i.kind === "hint" && i.component === "Table" && i.message.includes("holds a paragraph"))).toBe(true);

    const gallery = checkOpenUi('root = Gallery([Photo("https://example.com/a.png", "Before layout"), Photo("https://example.com/b.png", "After layout")])');
    expect(gallery.ok).toBe(true);
    expect(gallery.issues.some((i) => i.kind === "hint" && i.component === "Gallery" && i.message.includes("BeforeAfter("))).toBe(true);
  });

  it("builds a concise rendered text outline across nested containers", () => {
    const code = [
      'kpis = Stats([Stat("Passed", 12), Stat("Failed", 1)])',
      'tbl = Table(["File", "Status"], [["a.ts", "ok"], ["b.ts", "fail"]])',
      'tabs = Tabs([Tab("Overview", [kpis]), Tab("Files", [tbl])])',
      'root = Stack([tabs])',
    ].join("\n");
    const checked = checkOpenUi(code);
    expect(checked.ok).toBe(true);
    expect(checked.outline).toContain("Stack");
    expect(checked.outline).toContain("Tabs (2)");
    expect(checked.outline).toContain("Stats: Passed=12, Failed=1");
    expect(checked.outline).toContain("Table (2 cols × 2 rows): File | Status");
  });

  it("relaxes document CSS style lint inside inline App widgets while keeping script/network checks", () => {
    const styledWidget = '<!doctype html><style>* { margin: 0; font-family: Inter; }</style><div>Hi</div>';
    expect(checkApp(styledWidget).ok).toBe(false);
    expect(checkOpenUi(`root = App("widget", ${JSON.stringify(styledWidget)})`).ok).toBe(true);

    const blockedScript = '<!doctype html><style>* { margin: 0; }</style><script>fetch("https://example.com")</script>';
    const unsafe = checkOpenUi(`root = App("widget", ${JSON.stringify(blockedScript)})`);
    expect(unsafe.ok).toBe(false);
    expect(unsafe.issues.some((i) => i.component === "App" && i.message.includes("fetch"))).toBe(true);
  });

  it("warns when Query refreshInterval is under 5 seconds", () => {
    const fast = checkOpenUi('data = Query("threads", {}, {threads: []}, 2)\nroot = Threads(data.threads)');
    expect(fast.ok).toBe(true);
    expect(fast.issues.some((i) => i.severity === "warning" && i.component === "Query" && i.message.includes("5s"))).toBe(true);

    const okPoll = checkOpenUi('data = Query("threads", {}, {threads: []}, 10)\nroot = Threads(data.threads)');
    expect(okPoll.ok).toBe(true);
    expect(okPoll.issues.some((i) => i.component === "Query" && i.message.includes("5s"))).toBe(false);
  });
});
