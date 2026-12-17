// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createParser, type LibraryJSONSchema } from "@openuidev/lang-core";
import { Renderer } from "@openuidev/react-lang";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import schema from "../../server/spec/library.schema.json";
import { renderMarkdown } from "../../render/markdown.js";
import { specBlocks } from "../../render/spec-baked.js";
import { checkTsxApp } from "../../server/spec/tsx-lint.js";
import { checkSource } from "../../server/spec/authoring.js";
import { specLibrary } from "../spec/catalog.js";
import { fallbackHost, HostContext, type Host } from "../spec/host.js";
import { REACT_SANDBOX_JS } from "./reactSandbox.generated.js";
import { buildTsxAppHtml } from "./tsxDocument.js";
import { compileTsx, scanTsxImports } from "./tsxTransform.js";
import { TsxApp } from "./TsxApp.js";

afterEach(cleanup);

const counterTsx = `import { useState } from "react";

interface Props {
  start?: number;
}

export default function Counter({ start = 0 }: Props) {
  const [n, setN] = useState<number>(start);
  return (
    <div>
      <span>{n}</span>
      <button type="button" onClick={() => genui.answer("Val: " + n)}>Send</button>
    </div>
  );
}`;

describe("tsxTransform", () => {
  it("allows react imports, compiles TypeScript generics + JSX, and ignores imports in comments or strings", () => {
    const src = `// import ignored from "lodash"
import { useState } from "react";
const note = 'import nope from "evil-pkg"';
export default function Demo() {
  const [x] = useState<number>(1);
  return <div>{note}: {x}</div>;
}`;
    expect(scanTsxImports(src).map((h) => h.specifier)).toEqual(["react"]);
    const out = compileTsx(src);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.title).toBe("Demo");
      expect(out.js).toMatch(/require\(['"]react['"]\)/);
      expect(out.js).toContain("React.createElement");
      expect(out.js).not.toContain("_jsxFileName");
    }
  });

  it("rejects external package, URL, and CommonJS imports with 1-based line numbers", () => {
    const lodash = compileTsx('import { useState } from "react";\nimport { sum } from "lodash";\nexport default function A() { return <div />; }');
    expect(lodash.ok).toBe(false);
    if (!lodash.ok) {
      expect(lodash.error).toContain('"lodash"');
      expect(lodash.line).toBe(2);
    }

    const cdn = compileTsx('import x from "https://esm.sh/preact";\nexport default function A() { return <div />; }');
    expect(cdn.ok).toBe(false);
    if (!cdn.ok) expect(cdn.error).toContain("https://esm.sh/preact");

    const cjs = compileTsx('const fs = require("fs");\nexport default function A() { return <div />; }');
    expect(cjs.ok).toBe(false);
    if (!cjs.ok) expect(cjs.error).toContain('"fs"');
  });

  it("reports syntax error positions cleanly", () => {
    const bad = compileTsx("export default function Broken() {\n  return <div>\n}");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.length).toBeGreaterThan(0);
  });
});

describe("buildTsxAppHtml", () => {
  it("embeds REACT_SANDBOX_JS, ErrorBoundary, App fallback, and escapes </script>", () => {
    const bareApp = `function App() { return <pre>{"</script><svg/>"}</pre>; }`;
    const built = buildTsxAppHtml(bareApp, "My Bare Widget");
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.title).toBe("My Bare Widget");
      expect(REACT_SANDBOX_JS.length).toBeGreaterThan(50_000);
      expect(built.html).toContain("<title>My Bare Widget</title>");
      expect(built.html).toContain('typeof App==="function"');
      expect(built.html).toContain("ErrorBoundary");
      // Escaped </script inside compiled code must not create extra closing tags
      const closingScripts = built.html.match(/<\/script>/gi) ?? [];
      expect(closingScripts).toHaveLength(2);
    }
  });
});

describe("checkTsxApp & authoring integration", () => {
  it("accepts valid React TSX with gesture-scoped genui.answer and blocks unsafe APIs", async () => {
    expect(checkTsxApp(counterTsx)).toMatchObject({ ok: true, issues: [] });

    const withFetch = checkTsxApp('export default function A() { fetch("https://evil.test"); return <div />; }');
    expect(withFetch.ok).toBe(false);
    expect(withFetch.report).toContain("fetch()");

    const topAnswer = checkTsxApp('genui.answer("auto");\nexport default function A() { return <div />; }');
    expect(topAnswer.ok).toBe(true);
    expect(topAnswer.issues.some((i) => i.severity === "warning" && i.message.includes("genui.answer"))).toBe(true);
    expect(topAnswer.report).toContain("genui.answer");

    const bb = createFakePluginHost({ pluginId: "pages" }).bb;
    expect(await checkSource(bb, undefined, counterTsx, "tsx")).toMatchObject({ ok: true, issues: [] });
    const specRes = await checkSource(bb, undefined, `root = ReactApp("demo", ${JSON.stringify(counterTsx)})`, "openui-lang");
    expect(specRes).toMatchObject({ ok: true, issues: [] });
    if (specRes.language === "openui-lang") {
      expect(specRes.outline).toContain('ReactApp "demo"');
    }

    const badSpec = await checkSource(bb, undefined, `root = ReactApp("bad", ${JSON.stringify('import _ from "lodash"; export default function B() { return <div/>; }')})`, "openui-lang");
    expect(badSpec.ok).toBe(false);
  });
});

describe("Markdown fences for React TSX", () => {
  const parser = createParser(schema as unknown as LibraryJSONSchema);

  it("compiles closed pages-tsx / tsx-app fences into ReactApp spec blocks and leaves unclosed fences as code", () => {
    const md = renderMarkdown(`\`\`\`pages-tsx\n${counterTsx}\n\`\`\``, { title: "TSX" });
    const blocks = specBlocks(md);
    expect(blocks).toHaveLength(1);
    const parsed = parser.parse(blocks[0]!.code);
    expect(parsed.root?.typeName).toBe("ReactApp");
    expect(parsed.root?.props.code).toContain("useState");

    const unclosed = renderMarkdown("```pages-tsx\nexport default function X() { return <div />; }", { title: "Open" });
    expect(specBlocks(unclosed)).toEqual([]);
  });
});

describe("TsxApp and ReactApp component", () => {
  it("shows streaming status until ready, then delegates compiled HTML with TSX source to host.App", async () => {
    const captured: Array<{ html: string; sourceCode?: string; sourcePath?: string; titleOverride?: string }> = [];
    const host: Host = {
      ...fallbackHost,
      kind: "chat",
      appsReady: true,
      App: (props) => {
        captured.push({
          html: props.html,
          sourceCode: props.sourceCode,
          sourcePath: props.sourcePath,
          titleOverride: props.titleOverride,
        });
        return <div data-testid="mounted-app">{props.titleOverride}</div>;
      },
    };

    const { rerender } = render(
      <HostContext.Provider value={{ ...host, appsReady: false }}>
        <TsxApp code={counterTsx} name="counter-widget" ready={false} stateKey="k1" />
      </HostContext.Provider>,
    );
    expect(screen.getByText("Building React app…")).toBeTruthy();

    rerender(
      <HostContext.Provider value={host}>
        <Renderer response={`root = ReactApp("counter-widget", ${JSON.stringify(counterTsx)})`} library={specLibrary} isStreaming={false} />
      </HostContext.Provider>,
    );

    await waitFor(() => expect(screen.getByTestId("mounted-app").textContent).toBe("counter-widget"));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.sourceCode).toBe(counterTsx);
    expect(captured[0]!.sourcePath).toBe("app.tsx");
    expect(captured[0]!.html).toContain("__bbReactRuntime");
  });

  it("shows accessible compile error alert without invoking host.App when TSX is invalid", async () => {
    const spyApp = vi.fn(() => <div />);
    const host: Host = { ...fallbackHost, kind: "chat", appsReady: true, App: spyApp };

    render(
      <HostContext.Provider value={host}>
        <TsxApp code={'import x from "evil"; export default function Bad() { return <div />; }'} ready={true} stateKey="k2" />
      </HostContext.Provider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("TSX compile error");
    expect(alert.textContent).toContain('"evil"');
    expect(spyApp).not.toHaveBeenCalled();
  });
});
