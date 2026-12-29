import { describe, expect, it } from "vitest";
import { removeCards, renderSharedMarkdown, shareText } from "./markdown.js";

describe("renderSharedMarkdown", () => {
  it("renders chat formatting while removing executable HTML", () => {
    const rendered = renderSharedMarkdown(
      "## Result\n\n**Safe** [bad](javascript:alert(1))<script>alert(2)</script>",
    );

    expect(rendered).toContain("<h2>Result</h2>");
    expect(rendered).toContain("<strong>Safe</strong>");
    expect(rendered).not.toContain("javascript:");
    expect(rendered).not.toContain("<script");
  });

  it("wraps tables in a keyboard-scrollable region", () => {
    const rendered = renderSharedMarkdown(
      "| Provider | Approximate economics |\n| --- | --- |\n| Alchemy | $10.50/M |",
    );

    expect(rendered).toContain(
      '<bb-table-scroll role="region" aria-label="Scrollable table" tabindex="0"><table>',
    );
    expect(rendered).toContain("<th>Provider</th>");
    expect(rendered).toContain("<td>Alchemy</td>");
  });
});

describe("cards and secrets in shared messages", () => {
  const card = 'Here is the plan.\n\n```openui-lang\nroot = Card([Text("private numbers 42")], "Budget")\n```\n\n::page{id="pg_secret" title="Roadmap"}\n\nDone.';

  it("shows BB Pages and OpenUI cards as Not shared and never sends their content", () => {
    const rendered = renderSharedMarkdown(card);
    expect(rendered.match(/<div class="not-shared">Not shared<\/div>/g)).toHaveLength(2);
    expect(rendered).not.toContain("private numbers");
    expect(rendered).not.toContain("pg_secret");
    expect(rendered).toContain("Here is the plan.");
    expect(rendered).toContain("Done.");
    expect(shareText(card)).not.toContain("private numbers");
  });

  it("keeps ordinary code fences and inline :: text", () => {
    const text = "```ts\nconst a = 1;\n```\n\nUse a::b in Rust.";
    expect(removeCards(text)).toBe(text);
  });

  it("removes a card fence that a draft has not closed yet", () => {
    expect(renderSharedMarkdown("Start\n\n```openui-lang\nroot = Card([Text(\"half")).not.toContain("half");
  });

  it("removes secrets before rendering", () => {
    const token = "ghp_" + "c".repeat(36);
    const rendered = renderSharedMarkdown(`Set \`GITHUB_TOKEN=${token}\` then run it.`);
    expect(rendered).not.toContain(token);
    expect(rendered).toContain("[redacted]");
  });

  it("shows Pages app and TSX fences as Not shared, in the text and the HTML", () => {
    for (const lang of ["app", "pages-app", "pages-tsx", "tsx-app", "react-app", "openui", "openui-lang", "ui"]) {
      const message = `Look:\n\n\x60\x60\x60${lang}\n<h1>private app ${lang}</h1>\n\x60\x60\x60\n\nEnd.`;
      const text = shareText(message);
      expect(text, lang).not.toContain("private app");
      expect(text, lang).toContain("Not shared");
      expect(text, lang).not.toContain("bb-not-shared");
      const html = renderSharedMarkdown(message);
      expect(html, lang).not.toContain("private app");
      expect(html, lang).toContain('<div class="not-shared">Not shared</div>');
    }
  });

  it("removes image markup, its URL, data URI and alt text, from the text and the HTML", () => {
    const message = "See ![private alt](https://intranet.example.test/a.png) and ![data alt](data:image/png;base64,iVBORw0KGgo=) " +
      "and ![ref alt][logo] and <img src=\"https://intranet.example.test/b.png\" alt=\"html alt\"> done.\n\nStreaming ![half](https://intranet.example.test/c";
    for (const out of [shareText(message), renderSharedMarkdown(message)]) {
      for (const leak of ["intranet", "private alt", "data alt", "ref alt", "html alt", "iVBOR", "half", "<img"]) expect(out).not.toContain(leak);
      expect(out).toContain("See");
      expect(out).toContain("done.");
    }
  });

  it("removes the reference definitions that removed images used, and keeps other ones", () => {
    const message = "See ![chart][Secret Ref] and ![Shortcut] and ![empty][] and a [docs link][docs].\n\n" +
      "[secret ref]: https://intranet.example.test/chart.png?sig=abc \"title\"\n" +
      "  [shortcut]: data:image/png;base64,iVBORw0KGgo=\n" +
      "[empty]: https://intranet.example.test/empty.png\n" +
      "[docs]: https://docs.example.test/guide\n";
    for (const out of [shareText(message), renderSharedMarkdown(message)]) {
      for (const leak of ["intranet", "iVBOR", "sig=abc", "chart", "Shortcut", "empty"]) expect(out).not.toContain(leak);
      expect(out).toContain("docs.example.test/guide");
    }
  });

  it("sends no images, even from markdown", () => {
    expect(renderSharedMarkdown("![x](https://example.test/a.png) <img src=x onerror=alert(1)>")).not.toContain("<img");
  });
});
