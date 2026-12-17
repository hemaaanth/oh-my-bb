import { describe, expect, it } from "vitest";
import { specReference } from "./reference.js";
import { checkOpenUi } from "../../server/spec/check.js";

describe("agent reference", () => {
  it("documents KV-scoped mutations and avoids fabricated source data", () => {
    const reference = specReference()["openui.md"]!;
    expect(reference).toContain("Mutation(");
    expect(reference).toContain("kv_set");
    expect(reference).not.toContain("realistic mock data");
    expect(reference).toContain("@Run(ref)");
    expect(reference).toContain("explain the missing source");
  });

  it("checks the introductory reply example against the actual component catalog", () => {
    const reference = specReference()["openui.md"]!;
    const example = reference.match(/```openui-lang\n([\s\S]*?)```/u)![1]!;
    expect(checkOpenUi(example)).toMatchObject({ ok: true, issues: [] });
  });
});
