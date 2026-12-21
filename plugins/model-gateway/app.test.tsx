// @vitest-environment jsdom
// Settings pane: the route Edit drawer shows illegal entries as blocked, key
// values are never rendered, the routing and Jev auto switches call the RPC, and
// the thread badge shows the route and Jev's pick.
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  AccountPoolConfig,
  AccountSummary,
  PoolStatus,
} from "./src/contracts.js";

// jsdom omits this browser method; Radix uses it when a Select opens.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const app = await loadPluginApp(() => import("./app"));
afterEach(() => { cleanup(); window.localStorage.clear(); });

const CLAUDE_BLOCK = "Claude OAuth accounts serve only the claude-code harness";

function account(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    kind: "oauth",
    label: "max",
    email: "person@example.com",
    accountUuid: null,
    subscriptionType: "Max",
    rateLimitTier: null,
    enabled: true,
    priority: 100,
    createdAt: 1,
    lastUsedAt: null,
    lastUsedHostId: null,
    lastUsedHostName: null,
    fiveHourUtilization: 0.21,
    fiveHourResetAt: null,
    fiveHourStatus: null,
    sevenDayUtilization: null,
    sevenDayResetAt: null,
    sevenDayStatus: null,
    representativeClaim: null,
    familyWeekly: {
      fable: null,
      sonnet: null,
      opus: null,
      haiku: null,
      other: null,
    },
    limitWindows: [],
    resetCredits: null,
    apiCreditBenefit: null,
    observedAt: null,
    heldUntil: null,
    error: null,
    inFlight: 0,
    status: "ready",
    ...overrides,
  };
}

function status(accounts: AccountSummary[]): PoolStatus {
  return {
    route: "/api/v1/plugins/model-gateway/http",
    enabledAccountCount: accounts.length,
    inFlight: 0,
    accepting: true,
    hosts: [],
    routedThreadsWithoutLocalLogin: [],
    accounts,
    routing: { claude: false, codex: false },
  };
}

const CONFIG: AccountPoolConfig = {
  anthropicUpstreamBaseUrl: "https://api.anthropic.com",
  codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
  switchThreshold: 0.98,
  chains: {
    "claude-code": ["claude-oauth:*"],
    codex: ["chatgpt-oauth:*"],
    "acp-omp": ["chatgpt-oauth:*"],
    "acp-fx": ["chatgpt-oauth:*"],
    "acp-nanocodex": ["chatgpt-oauth:*"],
    "acp-prime-agent": ["chatgpt-oauth:*"],
    pi: ["chatgpt-oauth:*"],
  },
  modelMap: {},
  auto: { harnesses: [], key: null, model: "typesafe/jev-1.13" },
} as AccountPoolConfig;

const HARNESSES = [
  "claude-code",
  "codex",
  "acp-omp",
  "acp-fx",
  "acp-nanocodex",
  "acp-prime-agent",
  "pi",
] as const;

function chainOptions() {
  return Object.fromEntries(
    HARNESSES.map((harness) => [
      harness,
      [
        {
          entry: "claude-oauth:*",
          label: "Claude Max",
          blocked: harness === "claude-code" ? null : CLAUDE_BLOCK,
        },
        { entry: "chatgpt-oauth:*", label: "ChatGPT", blocked: null },
        {
          entry: "responses-compatible-key:openrouter",
          label: "openrouter",
          blocked: null,
        },
      ],
    ]),
  );
}

function render(extraRpc: Record<string, (input: unknown) => unknown> = {}) {
  return renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        "status.get": () =>
          status([
            account(),
            account({
              id: "22222222-2222-4222-8222-222222222222",
              provider: "codex",
              kind: "api-key",
              label: "openrouter",
              subscriptionType: null,
              baseUrl: "https://openrouter.ai/api/v1",
            }),
          ]),
        "config.get": () => CONFIG,
        "routing.get": () => ({
          enabled: {
            claude: false,
            codex: false,
            "acp-omp": false,
            "acp-fx": false,
            "acp-nanocodex": false,
            "acp-prime-agent": false,
            pi: false,
          },
          blockedBy: null,
          setup: {
            "acp-omp": "bb gateway setup omp",
            "acp-fx": "fx login codex",
            "acp-nanocodex": "nanocodex setup",
            "acp-prime-agent": "bb gateway setup prime-agent",
            pi: "bb gateway setup pi",
          },
          ladders: Object.fromEntries(
            HARNESSES.map((harness) => [
              harness,
              harness === "claude-code"
                ? ["claude-sonnet-5", "claude-opus-5-5"]
                : ["gpt-6-luna", "gpt-6-sol", "gpt-6-astra"],
            ]),
          ),
        }),
        "chain.options": chainOptions,
        "live.get": () => ({ threads: [], holds: [] }),
        ...extraRpc,
      } as never,
      openUrl: () => true,
    },
  );
}

async function openRoute(slot: ReturnType<typeof render>, harness: string) {
  fireEvent.click(
    await slot.findByRole("button", { name: `Edit ${harness} route` }),
  );
}

describe("Model Gateway settings", () => {
  it("shows Claude Max as blocked in the Codex Edit drawer and cannot add it", async () => {
    const slot = render({ "chain.set": () => CONFIG });
    await openRoute(slot, "Codex");
    const add = await slot.findByRole("combobox", {
      name: "Add to the Codex route",
    });
    fireEvent.click(add);
    const blocked = await slot.findByRole("option", {
      name: new RegExp(`Claude Max.*${CLAUDE_BLOCK}`),
    });
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(blocked);
    fireEvent.click(await slot.findByRole("option", { name: /openrouter/i }));
    await waitFor(() =>
      expect(
        slot.rpcCalls.filter((call) => call.method === "chain.set"),
      ).toEqual([
        {
          method: "chain.set",
          input: {
            harness: "codex",
            entries: ["chatgpt-oauth:*", "responses-compatible-key:openrouter"],
          },
        },
      ]),
    );
  });

  it("shows a blocked entry already in a route with its reason", async () => {
    const slot = render({
      "config.get": () => ({
        ...CONFIG,
        chains: { ...CONFIG.chains, codex: ["claude-oauth:*", "chatgpt-oauth:*"] },
      }),
    });
    await openRoute(slot, "Codex");
    await slot.findByRole("button", { name: "Remove Claude Max from Codex" });
    expect(slot.getAllByText(CLAUDE_BLOCK).length).toBeGreaterThan(0);
    expect(slot.getAllByText("Blocked").length).toBeGreaterThan(0);
  });

  it("sends a new API key to key.add and never renders its value", async () => {
    const secret = "sk-test-NEVER-RENDERED";
    const slot = render({ "key.add": () => account() });
    fireEvent.keyDown(await slot.findByRole("button", { name: "Add" }), {
      key: "Enter",
    });
    fireEvent.click(
      await slot.findByRole("menuitem", { name: /Add API key/ }),
    );
    fireEvent.change(await slot.findByLabelText("Key label"), {
      target: { value: "anthropic" },
    });
    const keyInput = slot.getByLabelText("API key") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    fireEvent.change(keyInput, { target: { value: secret } });
    expect(document.body.textContent).not.toContain(secret);
    fireEvent.click(slot.getByRole("button", { name: "Add API key" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "key.add",
        input: {
          kind: "claude-key",
          label: "anthropic",
          apiKey: secret,
          priority: 100,
        },
      }),
    );
    expect(document.body.textContent).not.toContain(secret);
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it("returns focus to Add after canceling a menu-opened key form", async () => {
    const slot = render();
    const add = await slot.findByRole("button", { name: "Add" });
    add.focus();
    fireEvent.keyDown(add, { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: /Add API key/ }));
    await slot.findByRole("dialog", { name: "Add an API key" });
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(add));
  });

  it("routes a harness through routing.set", async () => {
    const slot = render({ "routing.set": () => ({ ok: true }) });
    const toggle = await slot.findByRole("switch", {
      name: "Route Pi threads",
    });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "routing.set",
        input: { provider: "pi", enabled: true },
      }),
    );
  });
  it("uses friendly API-key names without changing route identifiers", async () => {
    const entry = "responses-compatible-key:monthly-api-credits";
    const key = account({
      id: "22222222-2222-4222-8222-222222222222", provider: "codex", kind: "api-key",
      label: "monthly-api-credits", email: null,
    });
    const slot = render({
      "status.get": () => status([account(), key]),
      "chain.options": () => ({
        ...chainOptions(),
        pi: [
          { entry: "chatgpt-oauth:*", label: "ChatGPT", blocked: null },
          { entry, label: key.label, blocked: null },
        ],
      }),
      "config.get": () => ({ ...CONFIG, chains: { ...CONFIG.chains, pi: ["chatgpt-oauth:*", entry] } }),
      "chain.set": () => CONFIG,
    });
    await openRoute(slot, "Pi");
    fireEvent.click(await slot.findByRole("button", { name: "Remove Monthly API credits from Pi" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({
      method: "chain.set", input: { harness: "pi", entries: ["chatgpt-oauth:*"] },
    }));
  });

  it("keeps API-key details factual instead of rendering subscription quota controls", async () => {
    const key = account({ kind: "api-key", label: "monthly-api-credits", email: null, observedAt: 10 });
    const slot = render({ "status.get": () => status([key]) });
    fireEvent.click(await slot.findByRole("button", { name: "Open Monthly API credits" }));
    await slot.findByRole("dialog", { name: "Monthly API credits" });
    expect(slot.queryByRole("button", { name: "Refresh usage" })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Technical details" }));
    expect(slot.getByText(key.label)).toBeTruthy();
    expect(slot.getByRole("button", { name: "Disable" })).toBeTruthy();
  });

  it("shows the Boundless team balance and key limit in Credentials", async () => {
    const key = account({
      kind: "api-key", provider: "codex", label: "boundless", email: null,
      apiSpend: { balanceUsd: 18.51, keySpentUsd: 12.04, keyLimitUsd: 20, observedAt: Date.now() },
    });
    const slot = render({ "status.get": () => status([key]) });
    expect(await slot.findByText("$18.51 team balance · $12.04 key spend / $20.00")).toBeTruthy();
    const actions = await slot.findByRole("button", { name: /boundless actions/i });
    fireEvent.keyDown(actions, { key: "Enter" });
    expect(await slot.findByRole("menuitem", { name: "Refresh usage" })).toBeTruthy();
  });


  it("turns Jev auto on for one harness from its Edit drawer", async () => {
    const withKey = { ...CONFIG, auto: { ...CONFIG.auto, key: "openrouter" } };
    const slot = render({
      "config.get": () => withKey,
      "auto.set": () => ({
        ...withKey,
        auto: { ...withKey.auto, harnesses: ["claude-code"] },
      }),
    });
    await openRoute(slot, "Claude Code");
    const toggle = await slot.findByRole("switch", {
      name: "Auto (Jev) for Claude Code",
    });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "auto.set",
        input: { harness: "claude-code", off: false },
      }),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("keeps the saved Jev key when discovery has not returned that account", async () => {
    let discovered = false;
    const slot = render({
      "config.get": () => ({ ...CONFIG, auto: { ...CONFIG.auto, key: "saved-router" } }),
      "status.get": () => status(discovered ? [account({
        provider: "codex", kind: "api-key", label: "saved-router",
      })] : []),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Advanced" }));
    const picker = await slot.findByRole("combobox", { name: "Jev key" });
    expect(picker.hasAttribute("disabled")).toBe(true);
    discovered = true;
    await slot.emitRealtime("model-gateway.accounts-changed", {});
    await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
    fireEvent.click(picker);
    expect(slot.getByRole("option", { name: "Saved router" }).getAttribute("data-state")).toBe("checked");
    expect(slot.rpcCalls.filter((call) => call.method === "auto.set")).toEqual([]);
  });

  it("disables Jev auto with the reason when no responses-compatible key exists", async () => {
    const slot = render({ "status.get": () => status([account()]) });
    await openRoute(slot, "Pi");
    const toggle = await slot.findByRole("switch", { name: "Auto (Jev) for Pi" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
  });
});

describe("Model Gateway thread header", () => {
  it("leaves the route to the Sandboxes machine popover", () => {
    expect(app.threadHeaderActions).toHaveLength(0);
  });
});

describe("Gateway thread fallback popover", () => {
  it("renders an inline composer fallback button with billing, model, usage, and drag handles", async () => {
    const action = app.composerCustomizations.find((item) => item.id === "gateway-chain")?.actions?.[0];
    expect(action).toBeDefined();

    const saved: Array<{ threadId: string; harness: string; entries: string[] | null }> = [];
    const chainPayload = {
      harness: "codex" as const,
      entries: ["chatgpt-oauth:*", "responses-compatible-key:openai-api", "claude-oauth:*"],
      defaultEntries: ["chatgpt-oauth:*", "responses-compatible-key:openai-api", "claude-oauth:*"],
      custom: false,
      requestedModel: "gpt-6.3-astra",
      options: [
        {
          entry: "chatgpt-oauth:*",
          label: "ChatGPT",
          kind: "chatgpt-oauth" as const,
          billing: "subscription" as const,
          creditRemainingUsd: null,
          mappedModel: "gpt-6.3-astra",
          blocked: null,
          accounts: [
            { id: "a1", label: "dalle2@soni.im", provider: "codex" as const, status: "exhausted" as const, utilization: 0.98, utilizationLabel: "98%" },
          ],
        },
        {
          entry: "responses-compatible-key:openai-api",
          label: "openai-api",
          kind: "responses-compatible-key" as const,
          billing: "api" as const,
          creditRemainingUsd: 244.67,
          mappedModel: "gpt-6.3-astra",
          blocked: null,
          accounts: [
            { id: "a2", label: "openai-api", provider: "codex" as const, status: "ready" as const, utilization: null, utilizationLabel: "$244.67" },
          ],
        },
        {
          entry: "claude-oauth:*",
          label: "Claude Max",
          kind: "claude-oauth" as const,
          billing: "subscription" as const,
          creditRemainingUsd: null,
          mappedModel: "claude-opus-5-5",
          blocked: null,
          accounts: [
            { id: "a3", label: "BB", provider: "claude" as const, status: "ready" as const, utilization: 0.87, utilizationLabel: "87%" },
            { id: "a4", label: "hemanth@goldsky.com", provider: "claude" as const, status: "ready" as const, utilization: 0.27, utilizationLabel: "27%" },
          ],
        },
        {
          entry: "responses-compatible-key:grok-build-subscription",
          label: "grok-build-subscription",
          kind: "responses-compatible-key" as const,
          billing: "api" as const,
          creditRemainingUsd: null,
          mappedModel: "grok-4.7-build-fast",
          blocked: null,
          accounts: [
            { id: "a5", label: "grok-build-subscription", provider: "codex" as const, status: "ready" as const, utilization: null, utilizationLabel: null },
          ],
        },
      ],
      route: {
        upstreamKind: "responses-compatible-key",
        accountLabel: "openai-api",
        model: "gpt-6.3-astra",
        chainIndex: 1,
        fallbackCause: null,
      },
    };
    const slot = renderSlot(action!, {}, {
      composer: { scope: { kind: "thread", threadId: "thr_fallback" } },
      rpc: {
        "thread.chain.get": () => chainPayload,
        "thread.chain.set": (input: { threadId: string; harness: string; entries: string[] | null }) => {
          saved.push(input);
          return {};
        },
      } as never,
    });
    const trigger = await slot.findByRole("button", { name: "Fallback: 6.3-Astra" });
    expect(trigger.textContent).toContain("API");
    fireEvent.click(trigger);
    await slot.findByRole("dialog", { name: "Thread fallback order" });
    expect(slot.getByText("$244.67")).toBeTruthy();
    expect(slot.getByText(/Opus 5\.5/)).toBeTruthy();
    expect(slot.getByText("hemanth@goldsky.com")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Drag to reorder ChatGPT" })).toBeTruthy();
    expect(slot.getByRole("combobox", { name: "Add upstream to this thread" })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Remove openai-api" }));
    await waitFor(() => expect(saved).toEqual([{
      threadId: "thr_fallback",
      harness: "codex",
      entries: ["chatgpt-oauth:*", "claude-oauth:*"],
    }]));
  });
});

describe("Model usage footer", () => {
  it("keeps API-key accounts out of subscription usage, including cached accounts", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const key = account({
      id: "22222222-2222-4222-8222-222222222222",
      kind: "api-key", label: "monthly-api-credits", email: null,
    });
    const rpc = { "account.list": () => [account(), key] } as never;
    const first = renderSlot(footer, { dismiss: () => {} }, { rpc });
    await first.findByRole("progressbar", { name: "max 5h usage" });
    expect(first.queryByText(key.label)).toBeNull();
    first.unmount();
    const cached = renderSlot(footer, { dismiss: () => {} }, { rpc });
    expect(cached.getByRole("progressbar", { name: "max 5h usage" }).getAttribute("aria-valuenow")).toBe("21");
    expect(cached.queryByText(key.label)).toBeNull();
  });

  it("shows one row per provider account across duplicate logins", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    expect(footer?.kind).toBe("disclosure");
    if (footer?.kind !== "disclosure") return;
    const first = account({ accountUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    const duplicate = account({
      id: "33333333-3333-4333-8333-333333333333",
      accountUuid: first.accountUuid,
      label: "same Claude login",
    });
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [first, duplicate],
    } as never });
    await slot.findByText("person@example.com");
    expect(slot.getAllByText("person@example.com")).toHaveLength(1);
    expect(slot.getByRole("progressbar", { name: "max 5h usage" }).getAttribute("aria-valuenow")).toBe("21");
    expect(slot.queryByText("same Claude login")).toBeNull();
  });

  it("omits empty Codex secondary windows", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const codex = account({
      provider: "codex", label: "pro", subscriptionType: "pro", fiveHourUtilization: null,
      limitWindows: [
        { slot: "primary", windowMinutes: 10_080, utilization: 0.76, resetAt: null, status: null, observedAt: 1, source: "usage" },
        { slot: "secondary", windowMinutes: null, utilization: 0, resetAt: 0, status: null, observedAt: 1, source: "header" },
      ],
    });
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [codex],
    } as never });
    await slot.findByText("person@example.com");
    expect(slot.getAllByRole("progressbar")).toHaveLength(1);
    expect(slot.getByRole("progressbar", { name: "pro 7d usage" }).getAttribute("aria-valuenow")).toBe("76");
  });

  it("renders accounts cached before reset credits existed", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const { resetCredits: _, ...legacy } = account({ provider: "codex", label: "pro" });
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [legacy],
    } as never });
    await slot.findByText("person@example.com");
  });

  it.each([
    { remainingUsd: 198.21, used: 1 }, { remainingUsd: 0, used: 100 }, { remainingUsd: null, used: undefined },
  ])("shows API credits as one usage row: $remainingUsd remaining", async ({ remainingUsd, used }) => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [account({ apiCreditBenefit: {
        organizationId: "22222222-2222-4222-8222-222222222222", organizationName: "Example",
        monthlyUsd: 200, remainingUsd, nextGrantAt: Date.now() + 2 * 86400_000, heldReason: null,
      } })],
    } as never });
    await slot.findByText("API");
    const bar = slot.getByRole("progressbar", { name: / API usage/u });
    expect(bar.getAttribute("aria-valuenow")).toBe(used === undefined ? null : String(used));
    expect(bar.parentElement?.textContent).toContain("2d");
    expect(bar.parentElement?.title).toContain(remainingUsd === null ? "Balance unavailable" : `$${remainingUsd.toFixed(2)} of $200.00 remaining`);
    expect(slot.queryByText("Next credit")).toBeNull();
  });

  it("shows overlapping API grants as side-by-side pills with a combined percentage", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const day = 86400_000;
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [account({ apiCreditBenefit: {
        organizationId: "22222222-2222-4222-8222-222222222222", organizationName: "Example",
        monthlyUsd: 200, remainingUsd: 300, nextGrantAt: Date.now() + 28 * day, heldReason: null,
        grants: [
          { grantedUsd: 200, remainingUsd: 100, expiresAt: Date.now() + 2 * day },
          { grantedUsd: 200, remainingUsd: 200, expiresAt: Date.now() + 30 * day },
        ],
      } })],
    } as never });
    await slot.findByText("API");
    const bar = slot.getByRole("progressbar", { name: / API usage/u });
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
    expect(bar.children).toHaveLength(2);
    expect((bar.children[0] as HTMLElement).title).toContain("$100.00 of $200.00 remaining");
    expect(((bar.children[0] as HTMLElement).firstElementChild as HTMLElement).style.width).toBe("50%");
    expect(((bar.children[1] as HTMLElement).firstElementChild as HTMLElement).style.width).toBe("0%");
    expect(bar.parentElement?.textContent).toContain("2d");
    expect(bar.parentElement?.title).toContain("$300.00 of $400.00 remaining across 2 grants");
  });

  it("collapses accounts and shows an OpenAI billing snapshot as joined grant segments", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const day = 86400_000;
    const key = account({
      provider: "codex", kind: "api-key", label: "openai-api", email: null,
      id: "88888888-8888-4888-8888-888888888888",
      apiCreditSnapshot: { organizationName: "Personal Organization", observedAt: Date.now(), grants: [
        { grantedUsd: 62, remainingUsd: 62, expiresAt: Date.now() + day },
        { grantedUsd: 50, remainingUsd: 50, expiresAt: Date.now() + 30 * day },
        { grantedUsd: 30, remainingUsd: 7.90, expiresAt: Date.now() + 20 * day },
        { grantedUsd: 1, remainingUsd: 1, expiresAt: Date.now() - day },
      ] },
    });
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [account(), key],
    } as never });
    const name = await slot.findByText("Personal Organization");
    expect(slot.getByText("$119.90 API")).toBeTruthy();
    expect(name.closest("details")?.open).toBe(false);
    fireEvent.click(name.closest("summary")!);
    expect(name.closest("details")?.open).toBe(true);
    expect(slot.getByRole("progressbar", { name: "openai-api API usage" }).children).toHaveLength(3);
    expect(slot.getByRole("progressbar", { name: "openai-api API usage" }).parentElement?.title).toMatch(/Billing snapshot/);
  });

  it("shows a linked organization as an API bar under its ChatGPT account", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const owner = account({ provider: "codex", label: "chatgpt", email: "example@example.com" });
    const key = account({
      provider: "codex", kind: "api-key", label: "openai-api", email: null,
      id: "88888888-8888-4888-8888-888888888888",
      apiCreditSnapshot: { organizationName: "Personal Organization", ownerAccountId: owner.id, observedAt: Date.now(),
        grants: [{ grantedUsd: 50, remainingUsd: 40, expiresAt: null }],
      },
    });
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: { "account.list": () => [owner, key] } as never });
    const name = await slot.findByText("example@example.com");
    expect(slot.queryByText("Personal Organization")).toBeNull();
    expect(slot.queryByText(/Billing snapshot/)).toBeNull();
    const bar = slot.getByRole("progressbar", { name: "chatgpt API usage" });
    expect(bar.closest("details")).toBe(name.closest("details"));
    expect(bar.parentElement?.title).toContain("Personal Organization: $40.00 of $50.00 remaining");
  });

  it("refreshes linked live OpenAI billing accounts and surfaces session errors", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const owner = account({ provider: "codex", label: "chatgpt", email: "example@example.com" });
    const key = account({
      provider: "codex", kind: "api-key", label: "openai-api", email: null,
      baseUrl: "https://api.openai.com/v1",
      id: "88888888-8888-4888-8888-888888888888",
      apiCreditSnapshot: {
        organizationName: "Personal Organization",
        ownerAccountId: owner.id,
        observedAt: Date.now(),
        source: "billing",
        error: "OpenAI Billing session expired or rejected (HTTP 401). Renew with bb gateway account billing-connect.",
        grants: [{ grantedUsd: 200, remainingUsd: 186.77, expiresAt: null }],
      },
    });
    const refreshed: string[] = [];
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [owner, key],
      "account.refreshUsage": ({ accountId }: { accountId: string }) => {
        refreshed.push(accountId);
        return { account: null };
      },
    } as never });
    await slot.findByText("example@example.com");
    expect(slot.getByRole("alert").textContent).toContain("HTTP 401");
    fireEvent.click(slot.getByRole("button", { name: "Refresh Gateway usage" }));
    await waitFor(() => expect(refreshed).toEqual([owner.id, key.id]));
  });

  it("shows Grok and Cursor as one collapsed weekly usage row", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [],
      "usage.xSnapshot": () => ({
        plan: "Premium", weeklyUtilization: 0.261105, resetDate: "2026-11-18",
        observedAt: Date.parse("2026-11-17T12:00:00"), extraSpentUsd: 0.02, extraBalanceUsd: 0,
      }),
    } as never });
    const heading = await slot.findByText("Grok + Cursor");
    expect(heading.closest("details")?.open).toBe(false);
    const summary = heading.closest("summary")!;
    expect(summary.textContent).toBe("Grok + CursorPremium·26%");
    expect(summary.querySelector(".group-open\\:inline")?.textContent).toBe("Premium");
    expect((summary.querySelector(".bg-warning, .bg-success, .bg-destructive") as HTMLElement).style.width).toBe("26%");
    fireEvent.click(heading.closest("summary")!);
    expect(slot.getByRole("progressbar", { name: "Grok + Cursor 7d usage" }).getAttribute("aria-valuenow")).toBe("26");
    expect(slot.getByText("$0.00 extra credits · $0.02 used this month")).toBeTruthy();
    expect(slot.getByText(/^Updated /u)).toBeTruthy();
    expect(slot.queryByText(/Reset ·|Checked/u)).toBeNull();
    expect(heading.closest("details")?.querySelector("a")).toBeNull();
  });

  it("names Grok and Antigravity panels by their signed-in email", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [],
      "usage.xSnapshot": () => ({ plan: "SuperGrok", weeklyUtilization: 0.12, observedAt: Date.now(), email: "grok@example.com" }),
      "usage.antigravitySnapshot": () => ({
        plan: "Weekly quota", observedAt: Date.now(), email: "google@example.com",
        groups: [{ name: "Gemini Models", weeklyUtilization: 0.01 }],
      }),
    } as never });
    expect(await slot.findByText("grok@example.com")).toBeTruthy();
    expect(slot.getByText("google@example.com")).toBeTruthy();
    expect(slot.queryByText("Grok + Cursor")).toBeNull();
    expect(slot.queryByText(/Weekly quota/u)).toBeNull();
    expect(slot.getByText("google@example.com").closest("summary")?.textContent).toBe("google@example.com1%");
  });

  it("shows Antigravity weekly quotas by model group without requiring a routing account", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [],
      "usage.antigravitySnapshot": () => ({
        plan: "Starter", observedAt: Date.now(),
        groups: [
          { name: "Gemini Models", weeklyUtilization: 0, fiveHourUtilization: 0.3 },
          { name: "Claude and GPT models", weeklyUtilization: 0.14 },
        ],
      }),
    } as never });
    const heading = await slot.findByText("Google Antigravity");
    expect(heading.closest("summary")?.textContent).toBe("Google AntigravityStarter·30%");
    fireEvent.click(heading.closest("summary")!);
    expect(slot.getByRole("progressbar", { name: "Antigravity Gemini 5h usage" }).getAttribute("aria-valuenow")).toBe("30");
    expect(slot.getByRole("progressbar", { name: "Antigravity Gemini 7d usage" }).getAttribute("aria-valuenow")).toBe("0");
    expect(slot.getByRole("progressbar", { name: "Antigravity Other usage" }).getAttribute("aria-valuenow")).toBe("14");
    expect(slot.getByText(/^Updated /u)).toBeTruthy();
  });

  it("shows Codex one-off reset credits", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [
        account({ provider: "codex", label: "pro", resetCredits: { available: 3, usable: 0 } }),
        account({ id: "22222222-2222-4222-8222-222222222222", provider: "codex", label: "lite",
          email: "other@example.com", resetCredits: { available: 1, usable: 1 } }),
      ],
    } as never });
    await slot.findByText("3 resets available");
    expect(slot.getByText("1 reset available")).toBeTruthy();
  });

  it("groups Claude accounts before Codex accounts while preserving their order and limits", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const codex = account({
      id: "22222222-2222-4222-8222-222222222222", provider: "codex", label: "pro", email: "other@example.com",
      fiveHourUtilization: null, limitWindows: [
        { slot: "primary", windowMinutes: 10_080, utilization: 0.76, resetAt: null, status: null, observedAt: 1, source: "usage" },
      ],
    });
    const secondClaude = account({
      id: "33333333-3333-4333-8333-333333333333", email: "second-claude@example.com", label: "second-claude",
    });
    const secondCodex = account({
      ...codex, id: "44444444-4444-4444-8444-444444444444", email: "second-codex@example.com", label: "second-codex",
    });
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [codex, account(), secondCodex, secondClaude],
    } as never });
    await slot.findByText("other@example.com");
    expect(slot.getByText("person@example.com")).toBeTruthy();
    expect(slot.getByRole("progressbar", { name: "pro 7d usage" }).getAttribute("aria-valuenow")).toBe("76");
    expect(slot.getAllByRole("progressbar").map((bar) => bar.getAttribute("aria-label"))).toEqual([
      "max 5h usage", "second-claude 5h usage", "pro 7d usage", "second-codex 7d usage",
    ]);
    expect(slot.getByRole("button", { name: "Refresh Gateway usage" }).querySelector('[data-icon="RotateCcw"]')).toBeTruthy();
    expect(slot.container.querySelector(".overflow-y-auto")).toBeNull();
  });

  it("surfaces cached authentication errors and reconnects the same account from the footer", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    const failed = account({ error: "OAuth refresh failed with HTTP 400.", status: "error", observedAt: Date.now() - 6 * 86400000 });
    let target: unknown;
    let completion: unknown;
    const slot = renderSlot(footer, { dismiss: () => {} }, { rpc: {
      "account.list": () => [failed],
      "account.reconnect": (input: unknown) => { target = input; return { provider: "claude", sessionId: "reconnect-session", authorizeUrl: "https://claude.ai/oauth/authorize" }; },
      "login.complete": (input: unknown) => { completion = input; return failed; },
    } as never });
    expect((await slot.findByRole("alert")).textContent).toContain(failed.error);
    expect(slot.queryByRole("progressbar")).toBeNull();
    expect(slot.getByText(/Last successful update/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Reconnect" }));
    await slot.findByRole("textbox", { name: "Claude authorization code" });
    expect(target).toEqual({ accountId: failed.id });
    expect(slot.getByRole("dialog").textContent).toContain("person@example.com");
    fireEvent.change(slot.getByRole("textbox", { name: "Claude authorization code" }), { target: { value: "new-code" } });
    fireEvent.click(slot.getByRole("button", { name: "Complete" }));
    await slot.findByText("Connected max");
    expect(completion).toEqual({ sessionId: "reconnect-session", pasted: "new-code" });
    expect(slot.queryByRole("button", { name: "Add another" })).toBeNull();
  });

  it("opens instantly from cached usage and rechecks account errors on every open", async () => {
    const footer = app.experimentalSidebarFooterItems.find((item) => item.id === "gateway-usage");
    if (footer?.kind !== "disclosure") throw new Error("Missing Gateway usage disclosure");
    let lists = 0;
    let refreshes = 0;
    const rpc = {
      "account.list": () => { lists++; return [account()]; },
      "account.refreshUsage": () => { refreshes++; return account(); },
    } as never;
    const first = renderSlot(footer, { dismiss: () => {} }, { rpc });
    await first.findByRole("progressbar");
    expect(lists).toBe(1);
    first.unmount();
    const second = renderSlot(footer, { dismiss: () => {} }, { rpc });
    expect(second.getByRole("progressbar")).toBeTruthy();
    await waitFor(() => expect(lists).toBe(2));
    fireEvent.click(second.getByRole("button", { name: "Refresh Gateway usage" }));
    await waitFor(() => expect(refreshes).toBe(1));
    await waitFor(() => expect(lists).toBe(3));
  });
});


it("opens the setup guide in settings without registering a rail page", async () => {
  expect(app.navPanels).toEqual([]);
  const slot = render();
  const button = await slot.findByRole("button", { name: "Open setup guide" });
  fireEvent.click(button);
  expect(await slot.findByRole("dialog", { name: "Set up Model Gateway" })).toBeTruthy();
  expect(await slot.findByText("bb gateway setup omp")).toBeTruthy();
  expect(slot.inspection.navigateCalls).toEqual([]);
});

it("offers Reconnect on OAuth account menus and keeps failed sign-in retryable", async () => {
  let target: unknown;
  const slot = render({
    "account.reconnect": (input: unknown) => { target = input; throw new Error("Cannot start sign-in"); },
  });
  fireEvent.keyDown(await slot.findByRole("button", { name: "max actions" }), { key: "Enter" });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Reconnect" }));
  await slot.findByText("Cannot start sign-in");
  expect(target).toEqual({ accountId: account().id });
  expect(slot.getByRole("button", { name: "Try again" })).toBeTruthy();
});
