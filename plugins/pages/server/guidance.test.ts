import { describe, expect, it } from "vitest";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { pagesHost } from "./test-fakes.js";
import {
  CATALOG_COMPONENT_NAMES,
  CATALOG_INDEX,
  CODE_WORK_INSTRUCTIONS,
  EXAMPLES_INSTRUCTIONS,
  GUIDANCE_COMPONENT_MAP,
  PAGES_GUIDANCE,
  pagesGuidance,
  parseSkipPlugins,
  PUBLISH_INSTRUCTIONS,
  WORKER_INSTRUCTIONS,
  isPersonReadThread,
} from "./guidance.js";
import { specLibrary } from "../app/spec/catalog.js";
import { checkSource } from "./spec/authoring.js";
import { checkOpenUi } from "./spec/check.js";
import { RECIPES } from "./spec/recipes.js";
import { ASK_INSTRUCTIONS } from "./spec/ask.js";
import { PIN_INSTRUCTIONS } from "./spec/pin.js";
import examples from "./spec/examples.json";

const surfaces = {
  PAGES_GUIDANCE,
  PAGES_GUIDANCE_BALANCED: pagesGuidance("balanced"),
  CODE_WORK_INSTRUCTIONS,
  EXAMPLES_INSTRUCTIONS,
  PUBLISH_INSTRUCTIONS,
  WORKER_INSTRUCTIONS,
  ASK_INSTRUCTIONS,
  PIN_INSTRUCTIONS,
};

describe("Pages guidance delivery", () => {
  it.each([
    [{}, {}, true],
    [{ thread: { parentThreadId: "parent" } }, {}, false],
    [{ origin: { pluginId: "agent-profiles" } }, {}, true],
    [{ origin: { pluginId: "automation" } }, {}, true],
    [{ origin: { pluginId: "automation" } }, { skipPlugins: new Set(["automation"]) }, false],
    [{ origin: { pluginId: "side-chat" } }, { skipPlugins: new Set(["automation"]) }, true],
    [{ thread: { parentThreadId: "parent" }, pluginMetadata: { audience: "person" } }, {}, true],
    [{ origin: { pluginId: "automation" }, pluginMetadata: { audience: "person" } }, { skipPlugins: new Set(["automation"]) }, true],
    [{ pluginMetadata: { audience: "agent" } }, {}, false],
    [{ pluginMetadata: { audience: { instruction: "person" } } }, {}, true],
    [{ origin: { pluginId: "automation" }, pluginMetadata: { audience: "PERSON" } }, { skipPlugins: new Set(["automation"]) }, false],
  ] as const)("gates person vs worker guidance for %j (opts=%j)", async (overrides, opts, person) => {
    expect(isPersonReadThread(makePluginAgentConfigurationContext(overrides), opts)).toBe(person);
  });

  it("wires settings stance and skipPlugins into agent configuration", async () => {
    const { harness } = pagesHost();
    try {
      const configure = harness.inspection.registrations.agentConfigurationProvider!;
      const defaultTop = await configure(makePluginAgentConfigurationContext({ origin: { pluginId: "agent-profiles" } }));
      expect(defaultTop.instructions).toBe(PAGES_GUIDANCE);
      expect(defaultTop.tools).toEqual(["page_publish", "page_lookup", "page_browse", "page_share", "page_check", "page_examples", "page_ask", "page_pin"]);
      expect(defaultTop.skills).toEqual(["pages"]);
      for (const tool of harness.inspection.registrations.agentTools) {
        if (tool.instructions) expect(tool.instructions.length).toBeLessThanOrEqual(4096);
      }

      await harness.behavior.setSettings({ stance: "balanced", skipPlugins: "automation, webhooks" });
      await new Promise(resolve => setTimeout(resolve, 0));

      const balanced = await configure(makePluginAgentConfigurationContext({}));
      expect(balanced.instructions).toBe(pagesGuidance("balanced"));
      expect(balanced.instructions).not.toBe(PAGES_GUIDANCE);

      const skipped = await configure(makePluginAgentConfigurationContext({ origin: { pluginId: "automation" } }));
      expect(skipped.instructions).toBe(WORKER_INSTRUCTIONS);
      expect(parseSkipPlugins(" a , , b ")).toEqual(new Set(["a", "b"]));
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("indexes every catalog component compactly within BB's 4,096-char cap", () => {
    const components = specLibrary.toSpec().components;
    for (const group of GUIDANCE_COMPONENT_MAP) for (const name of group.components) expect(components[name], name).toBeDefined();
    expect(CATALOG_COMPONENT_NAMES).toHaveLength(examples.length);
    for (const entry of examples) {
      expect(components[entry.name], entry.name).toBeDefined();
      expect(CATALOG_INDEX).toContain(`${entry.name}(`);
      expect(EXAMPLES_INSTRUCTIONS).toContain(`${entry.name}(`);
    }
    for (const [name, text] of Object.entries(surfaces)) expect(text.length, name).toBeLessThanOrEqual(4096);
  });

  it("points saved pages at components, not hand-built CSS", () => {
    for (const text of [PAGES_GUIDANCE, PUBLISH_INSTRUCTIONS]) {
      expect(text).toContain('<script type="text/openui-lang">');
      expect(text).toMatch(/Tabs for (several )?sections/);
    }
  });

  it("validates every worked program and recipe through the production author checker", async () => {
    const { bb, harness } = pagesHost();
    try {
      const programs = Object.values(surfaces).flatMap(text => [...text.matchAll(/```openui-lang\n([\s\S]*?)```/g)].map(match => match[1]!));
      expect(programs).toHaveLength(10);
      for (const code of programs) expect(await checkSource(bb, undefined, code, "openui-lang"), code).toMatchObject({ ok: true, issues: [] });
      for (const recipe of RECIPES) {
        expect(checkOpenUi(recipe.code), recipe.name).toMatchObject({ ok: true, issues: [] });
        if (!recipe.code.includes("Query(")) {
          expect(await checkSource(bb, undefined, recipe.code, "openui-lang"), recipe.name).toMatchObject({ ok: true, issues: [] });
        }
      }
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
