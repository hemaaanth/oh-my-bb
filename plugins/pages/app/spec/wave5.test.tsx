// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Renderer, type ActionEvent } from "@openuidev/react-lang";
import { afterEach, describe, expect, it } from "vitest";
import { specLibrary } from "./catalog.js";
import { formatBytesValue, formatDurationValue, formatNumberValue, formatPercentValue, formatRelativeTimeValue, joinValues } from "./math.js";
import { specReference } from "./reference.js";
import { checkOpenUi } from "../../server/spec/check.js";
import { RECIPES } from "../../server/spec/recipes.js";

afterEach(cleanup);

describe("Wave 5 formatting functions and BB-native actions", () => {
  it("formats bytes, durations, percentages, grouped numbers, relative times, and arrays", () => {
    expect(formatBytesValue(0)).toBe("0 B");
    expect(formatBytesValue(1536)).toBe("1.5 KB");
    expect(formatBytesValue(-12_999_000)).toBe("-12.4 MB");
    expect(formatDurationValue(450)).toBe("450 ms");
    expect(formatDurationValue(1200)).toBe("1.2 s");
    expect(formatDurationValue(135_000)).toBe("2m 15s");
    expect(formatDurationValue(3_840_000)).toBe("1h 4m");
    expect(formatDurationValue(183_600_000)).toBe("2d 3h");
    expect(formatPercentValue(1, 4)).toBe("25%");
    expect(formatPercentValue(1, 8)).toBe("12.5%");
    expect(formatPercentValue(1, 3, 2)).toBe("33.33%");
    expect(formatPercentValue(5, 0)).toBe("0%");
    expect(formatNumberValue(1234567.8, 2)).toBe("1,234,567.80");
    expect(formatRelativeTimeValue(1_000_000 - 5 * 60_000, 1_000_000)).toBe("5m ago");
    expect(formatRelativeTimeValue(1_000_000 + 2 * 3_600_000, 1_000_000)).toBe("in 2h");
    expect(formatRelativeTimeValue(1_000_000 - 10_000, 1_000_000)).toBe("just now");
    expect(formatRelativeTimeValue("invalid")).toBe("");
    expect(joinValues(["alpha", null, undefined, "beta"], " / ")).toBe("alpha / beta");
  });

  it("evaluates all 6 formatting functions live in Renderer and passes checkOpenUi", async () => {
    const code = [
      'nowMs = 1700000000000',
      'a = Text(@FormatBytes(1536))',
      'b = Text(@FormatDuration(135000))',
      'c = Text(@Percent(1, 8))',
      'd = Text(@FormatNumber(1234567))',
      'e = Text(@RelativeTime(nowMs - 300000, nowMs))',
      'f = Text(@Join(["one", null, "two"], " | "))',
      'root = Stack([a, b, c, d, e, f])',
    ].join("\n");
    expect(checkOpenUi(code)).toMatchObject({ ok: true, issues: [] });
    render(<Renderer response={code} library={specLibrary} isStreaming={false} />);
    expect(await screen.findByText("1.5 KB")).toBeTruthy();
    expect(screen.getByText("2m 15s")).toBeTruthy();
    expect(screen.getByText("12.5%")).toBeTruthy();
    expect(screen.getByText("1,234,567")).toBeTruthy();
    expect(screen.getByText("5m ago")).toBeTruthy();
    expect(screen.getByText("one | two")).toBeTruthy();
  });

  it("dispatches CopyText, OpenPage, OpenThread, PinCard, and ToAssistant with context without being blocked inside Form", () => {
    const events: ActionEvent[] = [];
    const code = [
      'f = Form("f", [Input("requiredName", "Required name", null, null, {required: true})], [',
      '  Button("Copy", @CopyText("copied-value")),',
      '  Button("Page", @OpenPage("123e4567-e89b-42d3-a456-426614174000", "123e4567-e89b-42d3-a456-426614174001")),',
      '  Button("Thread", @OpenThread("thr_abc123", true)),',
      '  Button("Pin", @PinCard("Pinned dashboard")),',
      '  Button("Ask", @ToAssistant("Check item", {id: 42}))',
      '])',
      'root = Stack([f])',
    ].join("\n");
    expect(checkOpenUi(code)).toMatchObject({ ok: true, issues: [] });
    render(<Renderer response={code} library={specLibrary} isStreaming={false} onAction={(e) => events.push(e)} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Page" }));
    fireEvent.click(screen.getByRole("button", { name: "Thread" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    expect(events.map((e) => [e.type, e.params])).toEqual([
      ["CopyText", { text: "copied-value" }],
      ["OpenPage", { pageId: "123e4567-e89b-42d3-a456-426614174000", versionId: "123e4567-e89b-42d3-a456-426614174001" }],
      ["OpenThread", { threadId: "thr_abc123", split: true }],
      ["PinCard", { title: "Pinned dashboard" }],
    ]);

    // Built-in @ToAssistant inside Form still enforces validation while Input is empty; fill it first.
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(events).toHaveLength(4);
    expect(screen.getByRole("alert").textContent).toBe("This field is required");

    fireEvent.change(screen.getByLabelText("Required name"), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(events).toHaveLength(5);
    expect(events[4]).toMatchObject({
      type: "continue_conversation",
      humanFriendlyMessage: "Check item",
      params: { context: { id: 42 } },
    });
  });

  it("documents Wave 5 actions and formatting functions in openui.md reference and validates all recipes", () => {
    const md = specReference()["openui.md"]!;
    for (const token of ["@CopyText(", "@OpenPage(", "@OpenThread(", "@PinCard(", "@FormatBytes(", "@FormatDuration(", "@Percent(", "@FormatNumber(", "@RelativeTime(", "@Join("]) {
      expect(md).toContain(token);
    }
    expect(RECIPES.length).toBe(12);
    for (const recipe of RECIPES) {
      const checked = checkOpenUi(recipe.code);
      expect(checked, recipe.name).toMatchObject({ ok: true, issues: [] });
      if (recipe.name === "Searchable filtered table") {
        expect(checked.outline).toContain("Shown size=125 KB");
      }
    }
  });
});
