export const RECIPES_NAME = "Recipes";

export interface SpecRecipe {
  readonly name: string;
  readonly when: string;
  readonly code: string;
}

export const RECIPES: readonly SpecRecipe[] = [
  {
    name: "Release readiness",
    when: "Combine Status, Acceptance criteria, and Provenance receipt in one card.",
    code: [
      'status = Status("at-risk", "Rollback rehearsal still missing.", ["Typecheck passed", "714/714 tests passed"], ["Rollback untested"], ["Run rollback rehearsal"])',
      'checks = Acceptance([{criterion: "Typecheck", status: "pass", evidence: "tsc --noEmit"}, {criterion: "Tests", status: "pass", evidence: "714/714"}, {criterion: "Rollback", status: "unknown", note: "Pending rehearsal"}], "Verification")',
      'trail = Provenance("Release v0.8.4", [{step: "Checkout", value: "abc1234", source: "git HEAD"}, {step: "Build", value: "abc1234", source: "npm run build"}], "Match")',
      'root = Stack([status, checks, trail])',
    ].join("\n"),
  },
  {
    name: "Code review & CI triage",
    when: "Show CI jobs above observed Findings and the relevant Diff.",
    code: [
      'ci = Pipeline([{name: "lint", stage: "check", status: "success", ms: 12000}, {name: "unit", stage: "test", status: "failure", ms: 48000, steps: [{name: "vitest", status: "failure", ms: 45000}]}], "CI #412")',
      'issues = Findings([{severity: "high", title: "Retry drops payload", file: "src/queue.ts", line: 88, detail: "Requeue passes id only."}], "Review findings")',
      'patch = Diff("@@ -86,2 +86,2 @@\\n-  requeue(job.id);\\n+  requeue(job);", "src/queue.ts")',
      'root = Stack([ci, issues, patch])',
    ].join("\n"),
  },
  {
    name: "Metrics, targets & trend",
    when: "Pair headline Stats with Progress, Gauge, and a trend Chart.",
    code: [
      'kpis = Stats([Stat("Signups", 1240, "+12%", "up", "success"), Stat("Latency p95", "180 ms", "-15%", "up", "success")])',
      'bars = Row([Progress("Onboarding goal", 1240, 1500), Gauge("Budget used", 64, 100, "info")])',
      'trend = Chart("line", ["Mon", "Tue", "Wed", "Thu"], [Series("Signups", [240, 310, 330, 360], "info")], "Daily signups")',
      'root = Stack([kpis, bars, trend])',
    ].join("\n"),
  },
  {
    name: "Timeline, roadmap & effort",
    when: "Show event history (Timeline), multi-lane phases (Roadmap), and PERT estimates (Estimate).",
    code: [
      'history = Timeline([{time: "09:40", title: "Deploy v2.4", tone: "info"}, {time: "09:52", title: "Spike detected", tone: "warning"}, {time: "10:04", title: "Mitigated", tone: "success"}])',
      'plan = Roadmap([{title: "API", lane: "Platform", start: "2026-11-01", end: "2026-11-15", status: "active"}, {title: "Rollout", lane: "Product", start: "2026-11-16", end: "2026-11-30", status: "planned"}], "2026-11-05")',
      'effort = Estimate([{task: "API", low: 2, likely: 3, high: 5}, {task: "Rollout", low: 1, likely: 2, high: 4}], "days")',
      'root = Stack([history, plan, effort])',
    ].join("\n"),
  },
  {
    name: "Before/after proof",
    when: "Combine measured Benchmark timings with BeforeAfter visual comparison.",
    code: [
      'perf = Benchmark([{name: "Cold render", before: 420, after: 190, unit: "ms"}, {name: "Bundle", before: 980, after: 610, unit: "KB"}], "Optimization results")',
      'shots = BeforeAfter([{label: "Before", src: "https://example.com/before.png", alt: "Before layout", tone: "negative"}, {label: "After", src: "https://example.com/after.png", alt: "After layout", tone: "positive"}])',
      'root = Stack([perf, shots])',
    ].join("\n"),
  },
  {
    name: "Architecture & project tree",
    when: "Explain system flow (Diagram) alongside folder layout (Tree).",
    code: [
      'flow = Diagram([{id: "ui", label: "App"}, {id: "api", label: "Server"}, {id: "db", label: "SQLite", tone: "success"}], [{from: "ui", to: "api"}, {from: "api", to: "db", label: "queries"}], "right")',
      'files = Tree([{label: "server", children: ["tools.ts", "guidance.ts"]}, {label: "app", children: ["SpecFence.tsx"]}])',
      'root = Stack([flow, files])',
    ].join("\n"),
  },
  {
    name: "Live workspace queries",
    when: "Load uncommitted changes, branch commits, and PR status directly from BB.",
    code: [
      'chg = Query("changes", {}, {files: []})',
      'com = Query("commits", {limit: 5}, {branch: "", commits: []})',
      'pr = Query("pull_request", {}, {pullRequest: null, message: "No PR"})',
      'root = Stack([PullRequest(pr.pullRequest, pr.message), Changes(chg.files, "Working tree"), Commits(com.commits, "Branch commits")])',
    ].join("\n"),
  },
  {
    name: "API & schema migration review",
    when: "Inspect HTTP calls alongside DB migration changes and annotated code lines.",
    code: [
      'req = HttpExchange("POST", "https://api.example.com/v1/roles", 200, {headers: {"Authorization": "Bearer secret"}, body: {role: "admin"}}, {body: {ok: true}}, 84)',
      'mig = SchemaDiff([{table: "users", op: "alter", columns: [{op: "add", name: "role", type: "text"}]}], "0042_roles.sql")',
      'tour = AnnotatedCode("if (!user.role) return 403;", [{line: 1, title: "Role guard", text: "Blocks legacy accounts until backfilled."}], "ts", "src/auth.ts")',
      'root = Stack([req, mig, tour])',
    ].join("\n"),
  },
  {
    name: "Copy edit & schedule check",
    when: "Show before/after numeric delta, tracked copy edits, and a cron schedule.",
    code: [
      'metric = Delta("Checkout conversion", 2.4, 3.1, "%", "higher")',
      'copy = Redline({before: "Start your free trial today.", after: "Start free in 30 seconds."}, "Hero CTA")',
      'sched = Cron("0 14 * * 1-5", "Weekday deploy", "UTC")',
      'root = Stack([metric, copy, sched])',
    ].join("\n"),
  },
  {
    name: "Searchable filtered table",
    when: "Filter rows live with a bound Input, @Filter, @Each, and formatting helpers.",
    code: [
      '$q = ""',
      'items = [{name: "app.js", bytes: 42180, total: 128000}, {name: "vendor.js", bytes: 68400, total: 128000}, {name: "styles.css", bytes: 17420, total: 128000}]',
      'filtered = @Filter(items, "name", "contains", $q)',
      'rows = @Each(filtered, "r", [r.name, @FormatBytes(r.bytes), @Percent(r.bytes, r.total)])',
      'summary = Stats([Stat("Matches", @Count(filtered)), Stat("Shown size", @FormatBytes(@Sum(@Each(filtered, "r", r.bytes))))])',
      'root = Stack([Input("q", "Filter files", "Type e.g. .js", $q), summary, Table(["File", "Size", "Share"], rows)])',
    ].join("\n"),
  },
  {
    name: "Validated intake form",
    when: "Validate fields on Form submit with built-in rules objects and string rule lists.",
    code: [
      '$name = ""',
      '$owner = ""',
      '$target = ""',
      '$replicas = 2',
      'root = Form("release", [Input("name", "Release name", "v1.0.0", $name, {required: true, minLength: 3}), Input("owner", "Owner email", "team@example.com", $owner, ["required", "email"]), Select("target", ["Staging", "Production"], "Environment", "Pick target", $target, {required: true}), Stepper("replicas", "Replicas", 1, 10, 1, $replicas, {min: 2})], [Button("Submit"), Button("Reset", @Reset([$name, $owner, $target, $replicas]), "secondary")])',
    ].join("\n"),
  },
  {
    name: "Live KV board with BB actions",
    when: "Read shared KV state dynamically with polling, save via Mutation, and trigger BB actions.",
    code: [
      '$note = ""',
      'board = Query("kv_list", {prefix: "board:"}, {items: []}, 15)',
      'save = Mutation("kv_set", {key: "board:latest", value: {note: $note}})',
      'rows = @Each(board.items, "entry", [entry.key, entry.value.note, @RelativeTime(entry.updatedAt)])',
      'actions = Row([Button("Save note", Action([@Run(save), @Run(board), @Reset([$note])])), Button("Copy summary", @CopyText(@Join(["Items:", @Count(board.items)], " ")), "secondary"), Button("Pin board", @PinCard("Live KV board"), "secondary")])',
      'root = Stack([Input("note", "New board note", "Add a note", $note), actions, Table(["Key", "Note", "Updated"], rows)])',
    ].join("\n"),
  },
];

export function formatRecipes(): string {
  return [
    "# Multi-component Recipes",
    ...RECIPES.map(recipe => `## ${recipe.name}\n${recipe.when}\n\`\`\`openui-lang\n${recipe.code}\n\`\`\``),
  ].join("\n\n");
}
