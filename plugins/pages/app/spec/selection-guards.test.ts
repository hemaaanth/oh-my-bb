import { describe, expect, it } from "vitest";
import { findSyntheticComboOptions, guardSingleSelectOptions, isNextStepsSelection, isPureComboLabel } from "./selection-guards.js";
import { checkOpenUi } from "../../server/spec/check.js";

const opts = (labels: string[]) => labels.map((label) => ({ value: label, label }));

describe("selection-guards: synthetic combo cards", () => {
  it("detects synthetic combo options seen in live conversations", () => {
    expect(findSyntheticComboOptions(opts(["A", "B", "Both"]))).toEqual(["Both"]);
    expect(findSyntheticComboOptions(opts(["A", "B", "C", "Mix"]))).toEqual(["Mix"]);
    expect(findSyntheticComboOptions(opts(["Both together (exec deck + modular library)", "Internal executive deck first", "Modular customer slide library first"])))
      .toEqual(["Both together (exec deck + modular library)"]);
    expect(findSyntheticComboOptions(opts(["Approve Unit 3 only", "Approve both Unit 2 & Unit 3 PRs only", "Request changes on Unit 3"])))
      .toEqual(["Approve both Unit 2 & Unit 3 PRs only"]);
    expect(findSyntheticComboOptions(opts(["Paper approvals", "Print tool only", "Live tape", "A, then C's ending"])))
      .toEqual(["A, then C's ending"]);
    expect(findSyntheticComboOptions(opts(["Bind Alt+Shift+V now", "Bind a different shortcut", "Bind shortcut + fix Setup/Doctor bug"])))
      .toEqual(["Bind shortcut + fix Setup/Doctor bug"]);
    expect(findSyntheticComboOptions(opts(["Renderer", "Wildcard + Monid", "Two-build portfolio (Hardware + Monid)"])))
      .toEqual(["Two-build portfolio (Hardware + Monid)"]);
    expect(findSyntheticComboOptions(opts(["Looks right — start with UI/UX PRs", "Build all 5 tracks (A, B, C1, C2, D)"]))).toEqual([
      "Build all 5 tracks (A, B, C1, C2, D)",
    ]);
  });

  it("does not false-positive on genuinely mutually exclusive options", () => {
    expect(findSyntheticComboOptions(opts(["Staged", "All at once"]))).toEqual([]);
    expect(findSyntheticComboOptions(opts(["Only me + keep full access", "Only me + add permissionMode setting", "Allow teammates in a Sandbox only"]))).toEqual([]);
    expect(findSyntheticComboOptions(opts(["1. Row + Modal", "2. SettingsTray + Switch", "3. Preset-First Picker"]))).toEqual([]);
    expect(findSyntheticComboOptions(opts(["Inside the credit pool", "On top of the pool"]))).toEqual([]);
    expect(findSyntheticComboOptions(opts(["Yes, remove all times", "No, keep them"]))).toEqual([]);
    expect(findSyntheticComboOptions(opts(["Under 6", "6 to 12", "12 to 20", "More than 20"]))).toEqual([]);
  });

  it("upgrades single-select combo lists to multi-select and strips pure catch-alls without detail", () => {
    expect(isPureComboLabel("Both")).toBe(true);
    expect(isPureComboLabel("All of the above")).toBe(true);
    expect(isPureComboLabel("All at once")).toBe(false);

    const stripped = guardSingleSelectOptions(opts(["A", "B", "Both"]), { name: "right" });
    expect(stripped).toEqual({ multiple: true, options: opts(["A", "B"]), upgradedReason: "combo" });

    // Options with unique detail are kept while still upgrading to multi-select.
    const withDetail = guardSingleSelectOptions(
      [{ value: "a", label: "A" }, { value: "b", label: "B" }, { value: "both", label: "Both", detail: "Runs extra migration" }],
      { name: "right" },
    );
    expect(withDetail.multiple).toBe(true);
    expect(withDetail.options).toHaveLength(3);
  });
});

describe("selection-guards: next-steps lists in single-select controls", () => {
  it("flags next-steps lists by name, label, or all-imperative action options", () => {
    expect(isNextStepsSelection("focus", "Try next", opts(["Patch live card", "Try @page mention", "Commit Wave 5"]))).toBe(true);
    expect(isNextStepsSelection("next", undefined, opts(["One-way list", "Open pairs", "Rapha"]))).toBe(true);
    expect(isNextStepsSelection("work", "Pick work", opts(["Draft proposal", "Compare pricing", "Export page"]))).toBe(true);
  });

  it("allows mutually exclusive binary and policy choices", () => {
    expect(isNextStepsSelection("times", "Remove suggested times?", opts(["Yes, remove all times", "No, keep them"]))).toBe(false);
    expect(isNextStepsSelection("env", "Target environment", opts(["Staging", "Production"]))).toBe(false);
    expect(isNextStepsSelection("action", "Next", opts(["Run spike now", "Defer until next week"]))).toBe(false);
  });
});

describe("page_check enforcement", () => {
  it("rejects synthetic combo cards and single-select next-steps lists with actionable errors", () => {
    const comboCheck = checkOpenUi(`root = Form("f", [OptionCards("pick", ["Option A", "Option B", "Both"], "Which?")], [Button("Continue")])`);
    expect(comboCheck.ok).toBe(false);
    expect(comboCheck.issues.some((i) => i.severity === "error" && i.message.includes("Synthetic combo option"))).toBe(true);

    const nextStepsCheck = checkOpenUi(`root = Form("f", [Choice("focus", ["Patch live card", "Try @page mention", "Commit Wave 5"], "Try next")], [Button("Continue")])`);
    expect(nextStepsCheck.ok).toBe(false);
    expect(nextStepsCheck.issues.some((i) => i.severity === "error" && i.message.includes("Next-steps list in single-select Choice"))).toBe(true);

    const fixedCombo = checkOpenUi(`root = Form("f", [OptionCards("pick", ["Option A", "Option B"], "Which?", true)], [Button("Continue")])`);
    expect(fixedCombo.ok).toBe(true);

    const fixedNextSteps = checkOpenUi(`root = Form("f", [Choice("focus", ["Patch live card", "Try @page mention", "Commit Wave 5"], "Try next", true)], [Button("Continue")])`);
    expect(fixedNextSteps.ok).toBe(true);
  });
});
