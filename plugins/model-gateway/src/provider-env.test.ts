import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createAccountPoolPlugin } from "./server.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function gateway() {
  let providers = [{ id: "hempi", info: { family: "agents" } }];
  let changed = () => {};
  let unsubscribed = false;
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "mgw-provider-"));
  const host = createFakePluginHost({ pluginId: "model-gateway", dataDir, sdk: {
    hosts: { list: async () => [{ id: "host-one", name: "One" }] },
    subscribe: (args) => {
      if (args.event === "system:changed") changed = () => args.callback({
        entity: "system", type: "changed", changes: ["provider-registrations-changed"],
      });
      return () => { unsubscribed = true; };
    },
    providers: { catalog: async () => providers },
    plugins: { list: async () => ({ plugins: [{ id: "model-gateway", enabled: true }] }) },
  } });
  await createAccountPoolPlugin({ fetch: async () => Response.json({}), importCodexCredentials: async () => ({
    accessToken: "fake-access", refreshToken: "fake-refresh", idToken: null,
    accountId: "fake-account", email: null, expiresAt: Date.now() + 3600000,
  }) })(host.bb);
  await host.harness.behavior.callRpc("account.add", { provider: "codex", source: { kind: "import" }, label: null, priority: 100 });
  const service = host.harness.behavior.runService("pi-providers");
  cleanups.push(async () => { service.controller.abort(); await service.done; await host.harness.lifecycle.dispose(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const env = (providerId: string, threadId = "thread-one") => host.harness.behavior.resolveProviderEnv(providerId, { threadId, projectId: "project-one", hostId: "host-one" });
  return { host, env, service, unsubscribed: () => unsubscribed,
    rescan(next: typeof providers) { providers = next; changed(); } };
}

it("loads and serves HTTP while provider discovery is blocked", async () => {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "mgw-provider-"));
  let releaseCatalog!: () => void;
  const pendingCatalog = new Promise<void>((resolve) => { releaseCatalog = resolve; });
  const catalog = vi.fn(async () => { await pendingCatalog; return []; });
  const host = createFakePluginHost({ pluginId: "model-gateway", dataDir, sdk: {
    hosts: { list: async () => [] },
    providers: { catalog },
    subscribe: () => () => {},
    plugins: { list: async () => ({ plugins: [{ id: "model-gateway", enabled: true }] }) },
  } });
  cleanups.push(async () => {
    releaseCatalog();
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await createAccountPoolPlugin({ fetch: async () => Response.json({}) })(host.bb);
  expect(catalog).not.toHaveBeenCalled();
  const service = host.harness.behavior.runService("pi-providers");
  try {
    await vi.waitFor(() => expect(catalog).toHaveBeenCalledOnce());
    expect((await host.harness.behavior.fetchHttp("GET", "/v1/models")).status).toBe(401);
  } finally {
    service.controller.abort();
    releaseCatalog();
    await service.done;
  }
});

it("serves FX's native Codex model catalog through its thread URL", async () => {
  const gw = await gateway();
  const entries = await gw.env("acp-fx");
  const models = entries.find(({ name }) => name === "FX_E2E_OPENAI_CODEX_MODELS_URL")!.value as { serverPath: string };
  const response = await gw.host.harness.behavior.fetchHttp("GET", models.serverPath.replace("/api/v1/plugins/model-gateway/http", ""));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    models: expect.arrayContaining([{ slug: "gpt-6.1-sol", visibility: "list", supported_in_api: true,
      context_window: 500000, input_modalities: ["text", "image"],
      supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] }]),
  });
});

it("shares Pi routing across late providers, isolates threads, and makes removed ids inert", async () => {
  const gw = await gateway();
  const id = "agent-11111111-1111-4111-8111-111111111111";
  await vi.waitFor(async () => expect(await gw.env("hempi")).toHaveLength(3));
  const initial = await gw.env("hempi");
  expect(initial.map(({ name }) => name)).toEqual(["MODEL_GATEWAY_REQUIRED", "MODEL_GATEWAY_BASE_URL", "MODEL_GATEWAY_TOKEN"]);
  expect(initial[1]!.value).toEqual({ serverPath: "/api/v1/plugins/model-gateway/http/v1" });
  expect((await gw.env("hempi", "thread-two"))[2]!.value).not.toBe(initial[2]!.value);
  gw.rescan([{ id, info: { family: "agents" } }, { id: "agents", info: { family: "agents" } }]);
  await vi.waitFor(async () => expect(await gw.env("agents")).toHaveLength(3));
  await vi.waitFor(async () => expect((await gw.env(id)).map(({ name }) => name)).toEqual(["MODEL_GATEWAY_REQUIRED", "MODEL_GATEWAY_BASE_URL", "MODEL_GATEWAY_TOKEN"]));
  expect(await gw.env("hempi")).toEqual([]);
  await gw.host.harness.behavior.callRpc("routing.set", { provider: "pi", enabled: false });
  expect(await gw.env(id)).toEqual([]);
  await gw.host.harness.behavior.callRpc("routing.set", { provider: "pi", enabled: true });
  await gw.host.harness.behavior.callRpc("bypass.set", { threadId: "thread-one", bypassed: true });
  expect(await gw.env(id)).toEqual([]);
  gw.service.controller.abort(); await gw.service.done;
  expect(gw.unsubscribed()).toBe(true);
});

it("gives Prime its own routing switch and rejects Claude OAuth chains", async () => {
  const gw = await gateway();
  const entries = await gw.env("acp-prime-agent");
  expect(entries[1]!.value).toEqual({ serverPath: "/api/v1/plugins/model-gateway/http/v1" });
  expect(entries[2]!.name).toBe("MODEL_GATEWAY_TOKEN");
  await expect(gw.host.harness.behavior.callRpc("chain.set", { harness: "acp-prime-agent", entries: ["claude-oauth:*"] })).rejects.toThrow(/claude-code/);
  await gw.host.harness.behavior.callRpc("routing.set", { provider: "acp-prime-agent", enabled: false });
  expect(await gw.env("acp-prime-agent")).toEqual([]);
  expect((await gw.env("pi")).map(({ name }) => name)).toEqual(["MODEL_GATEWAY_REQUIRED", "MODEL_GATEWAY_BASE_URL", "MODEL_GATEWAY_TOKEN"]);
});

it("keeps every managed transport on the gateway when all accounts are disabled", async () => {
  const gw = await gateway();
  await vi.waitFor(async () => expect(await gw.env("hempi")).toHaveLength(3));
  const accounts = await gw.host.harness.behavior.callRpc("account.list", null) as Array<{ id: string }>;
  for (const account of accounts) await gw.host.harness.behavior.callRpc("account.disable", { id: account.id });
  for (const provider of ["claude-code", "codex", "acp-omp", "acp-fx", "acp-nanocodex", "acp-prime-agent", "pi", "hempi"])
    expect((await gw.env(provider)).length, provider).toBeGreaterThan(0);
  const entries = await gw.env("acp-omp");
  const token = entries.find(({ name }) => name === "MODEL_GATEWAY_TOKEN")!.value as string;
  const response = await gw.host.harness.behavior.fetchHttp("POST", "/v1/responses", {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6-sol", input: "hi" }),
  });
  expect(response.status).toBe(503);
});

it("skips thread-scoped routing for BB model discovery with null thread and project ids", async () => {
  const gw = await gateway();
  await vi.waitFor(async () => expect(await gw.env("hempi")).toHaveLength(3));
  // SDK 0.6.49 predates the nullable discovery context introduced by BB 0.47.
  const context = { threadId: null, projectId: null, hostId: "host-one" } as unknown as Parameters<typeof gw.host.harness.behavior.resolveProviderEnv>[1];
  for (const provider of ["claude-code", "codex", "acp-omp", "acp-fx", "acp-nanocodex", "acp-prime-agent", "pi", "hempi"])
    expect(await gw.host.harness.behavior.resolveProviderEnv(provider, context), provider).toEqual([]);
  expect(gw.host.harness.logEntries.filter(({ message }) => message.includes("provider environment contribution failed"))).toEqual([]);
  expect((await gw.env("claude-code")).find(({ name }) => name === "ANTHROPIC_AUTH_TOKEN")?.value).toEqual(expect.any(String));
});

it("returns host setup files over the schema RPC with the caller's server URL", async () => {
  const gw = await gateway();
  const result = await gw.host.harness.behavior.callRpc("host.setupFiles", { hostId: "remote-host", serverBaseUrl: "https://remote.example", piAgentDirs: [".pi/agent", ".profiles/sol"] }) as { files: Array<{ content: string; path: string }> };
  expect(result.files[0]!.content).toContain("https://remote.example/api/v1/plugins/model-gateway/http/v1");
  expect(result.files.map(({ path }) => path)).toEqual([".omp/agent/models.yml", ".config/nanocodex-acp/model-gateway.json", ".config/bb/model-gateway-models.json", ".pi/agent/extensions/model-gateway.js", ".profiles/sol/extensions/model-gateway.js", ".omp/agent/extensions/model-gateway.js", ".omp/agent/config.yml", ".pi/agent/settings.json", ".profiles/sol/settings.json"]);
});

it("carries Claude Code's gateway token via ANTHROPIC_CUSTOM_HEADERS across Authorization overwrites", async () => {
  const gw = await gateway();
  const accounts = await gw.host.harness.behavior.callRpc("account.list", null) as Array<{ id: string }>;
  for (const account of accounts) await gw.host.harness.behavior.callRpc("account.disable", { id: account.id });
  const entries = await gw.env("claude-code");
  const token = entries.find(({ name }) => name === "ANTHROPIC_AUTH_TOKEN")!.value as string;
  expect(entries.find(({ name }) => name === "ANTHROPIC_CUSTOM_HEADERS")?.value).toBe(`x-bb-model-gateway-token: ${token}`);

  const body = JSON.stringify({ model: "claude-fable-5-2", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
  const authenticated = await gw.host.harness.behavior.fetchHttp("POST", "/v1/messages", {
    headers: {
      authorization: "Bearer wrong-host-key",
      "x-bb-model-gateway-token": token,
      "content-type": "application/json",
    },
    body,
  });
  expect(authenticated.status).toBe(503);

  const rejected = await gw.host.harness.behavior.fetchHttp("POST", "/v1/messages", {
    headers: {
      authorization: "Bearer wrong-host-key",
      "content-type": "application/json",
    },
    body,
  });
  expect(rejected.status).toBe(401);
});
