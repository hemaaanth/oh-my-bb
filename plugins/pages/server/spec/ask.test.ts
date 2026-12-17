import { describe, expect, it } from "vitest";
import { pagesHost } from "../test-fakes.js";
import { ASK_RENDERER_ID, askLabels } from "./ask.js";

describe("page_ask", () => {
  it("formats compact timeline labels for pending and submitted states", () => {
    expect(askLabels("  Pick   environment  ")).toEqual({
      pending: "Waiting for Pick environment",
      completed: "Answered Pick environment",
    });
  });

  it("rejects invalid openui-lang or blocked app HTML before opening an interaction", async () => {
    const { harness } = pagesHost();
    try {
      const badSpec = await harness.behavior.callAgentTool("page_ask", {
        title: "Choose option",
        code: 'root = UnknownThing("x")',
      });
      expect(JSON.parse(String(badSpec))).toMatchObject({ outcome: "invalid" });
      expect(harness.inspection.pendingInteractions).toHaveLength(0);

      const badApp = await harness.behavior.callAgentTool("page_ask", {
        title: "Widget",
        language: "app",
        code: '<script>fetch("https://example.com")</script>',
      });
      expect(JSON.parse(String(badApp))).toMatchObject({ outcome: "invalid" });
      expect(harness.inspection.pendingInteractions).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("opens the page-ask interaction and returns submitted answers or cancellations", async () => {
    const { harness } = pagesHost();
    try {
      const validSpec = 'root = Form("pick", [Choice("env", ["Staging", "Prod"], "Environment")], [Button("Continue")])';
      const pending = harness.behavior.callAgentTool("page_ask", {
        title: "Pick environment",
        code: validSpec,
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
      const [first] = harness.inspection.pendingInteractions;
      expect(first).toMatchObject({
        rendererId: ASK_RENDERER_ID,
        title: "Pick environment",
        payload: { language: "openui-lang", code: validSpec },
      });

      harness.behavior.submitInteraction(first!.id, {
        summary: "Environment: Prod",
        values: { env: "Prod" },
        button: "Continue",
      });
      expect(JSON.parse(String(await pending))).toEqual({
        outcome: "submitted",
        value: { summary: "Environment: Prod", values: { env: "Prod" }, button: "Continue" },
      });

      const styledHtml = '<style>* { margin: 0; }</style><button onclick="bbPages.answer(\'ok\')">OK</button>';
      const secondCall = harness.behavior.callAgentTool("page_ask", {
        title: "Confirm widget",
        language: "app",
        code: styledHtml,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const second = harness.inspection.pendingInteractions.at(-1)!;
      expect(second.payload).toEqual({ language: "app", code: styledHtml });
      harness.behavior.cancelInteraction(second.id);
      expect(JSON.parse(String(await secondCall))).toMatchObject({ outcome: "cancelled" });
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
