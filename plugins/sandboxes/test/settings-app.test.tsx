// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { sandboxIntegrations } from "../src/preferences.js";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { registerNativeProjectEnvironmentSync } from "../src/provider/project-env.js";
import { SandboxPreparationStatus } from "../components/sandbox-settings.js";
import { defaultImageTools } from "../src/image-tools.js";
const app = await loadPluginApp(() => import("../app.js"));
afterEach(async () => {
  cleanup();
  // Radix dispatches its unmount event on the next tick. Keep jsdom alive for it.
  await new Promise(resolve => setTimeout(resolve, 0));
});
const values = { sshEnabled: false, idleSleepAfter: "15 minutes", defaultSizeTier: "M", copyGitHubCliAuth: false, browserUserAgent: "", browserExitNode: "", browserHomeEgressIp: "", gitUsername: "", browserTailscaleAuthKeyFile: "", browserStateFile: "" };
const provider = { provider: "freestyle", enabled: true, configured: true, credentialsConfigured: true, credentialCheck: "valid", apiUrl: "", target: "", sandboxClass: "", appName: "", vmRuntime: false, machineClass: "", environment: "", cpu: "4", memory: "8", storage: "20", persistence: "sticky", snapshotId: "snapshot-original", gatewayEndpoint: "", imageUri: "", supportsImages: false, artifactName: null };
const baseRpc = {
  preferences: () => ({ values, revision: 0, migrationPending: false }),
  integrations: () => ({ projectEnvironments: false, catalog: false, agents: false, projects: false }),
  providerSettings: () => ({ providers: [provider] }),
  imageSettings: () => ({ recipe: { revision: 0, tools: [...defaultImageTools] }, repository: "", platform: "", extraPackages: [], providers: [] }),
  versionAudit: () => ({ serverVersion: "1", previousServerVersion: null, findings: [], images: [], pins: [], machines: [] }),
  sandboxUpgradeJob: () => null,
};
it("keeps an unsent preferences draft across realtime refresh and failed save", async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: { ...baseRpc, updatePreferences: () => { throw new Error("fixture save failed"); } } as never });
  const toggle = await slot.findByRole("switch", { name: "Copy GitHub CLI login" });
  fireEvent.click(toggle);
  await slot.behavior.emitRealtime("sandbox-preferences", null);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await slot.findByText("fixture save failed");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});
it("keeps a provider snapshot draft when metadata refreshes, without view-time capacity or setup", async () => {
  const slot = renderSlot(app.settingsSections.find(section => section.id === "providers")!, {}, { rpc: baseRpc as never });
  fireEvent.click(await slot.findByRole("button", { name: "Freestyle options" }));
  const input = await slot.findByRole("textbox", { name: "Base snapshot" });
  fireEvent.change(input, { target: { value: "snapshot-unsent" } });
  await slot.behavior.emitRealtime("sandbox-provider-settings", { type: "changed" });
  await waitFor(() => expect((input as HTMLInputElement).value).toBe("snapshot-unsent"));
  expect(slot.inspection.rpcCalls.some(call => ["daytonaCapacity", "startSandboxUpgrade", "buildImage", "updateThreadAttachments"].includes(call.method))).toBe(false);
});

it("does not restore another client's revoked integration when a stale settings panel changes Catalog", async () => {
  const host = createFakePluginHost({ pluginId: "sandboxes" });
  try {
    const state = sandboxIntegrations(host.bb);
    await state.import({
      schemaVersion: 1, sourceGeneration: "synthetic-existing-baseline", sourceSemanticDigest: "d".repeat(64),
      values: { projectEnvironments: true, catalog: true, agents: true, projects: true },
    });
    const sharedRpc = {
      ...baseRpc,
      integrations: () => state.read(),
      updateIntegrations: (input: unknown) => state.update(input as Parameters<typeof state.update>[0]),
    };
    const a = renderSlot(app.settingsSections.find(section => section.id === "oh-my-bb")!, {}, { rpc: sharedRpc as never });
    const b = renderSlot(app.settingsSections.find(section => section.id === "oh-my-bb")!, {}, { rpc: sharedRpc as never });
    const aCredentials = await within(a.container).findByRole("switch", { name: "Enable Project environments integration" });
    const aCatalog = await within(a.container).findByRole("switch", { name: "Enable Executor integration" });
    const bCredentials = await within(b.container).findByRole("switch", { name: "Enable Project environments integration" });
    fireEvent.click(bCredentials);
    await waitFor(() => expect(bCredentials.getAttribute("aria-checked")).toBe("false"));
    expect(aCredentials.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(aCatalog);
    await waitFor(() => expect(aCatalog.getAttribute("aria-checked")).toBe("false"));
    expect(await state.read()).toEqual({ projectEnvironments: false, catalog: false, agents: true, projects: true });
  } finally { await host.harness.dispose(); }
});

it("removes stale retry eligibility when the real observer re-reads an expired source job", async () => {
  const thread = makeThreadResponse({ id: "preparation-thread", environmentId: "preparation-environment" });
  const jobId = "33333333-3333-4333-8333-333333333333";
  let phase = "retryable";
  let starts = 0;
  const jobRequest = z.object({ jobId: z.string().uuid() });
  const host = createFakePluginHost({ pluginId: "sandboxes", sdk: {
    threads: { get: async () => thread },
    environments: { get: async () => ({ id: thread.environmentId!, projectId: "project", hostId: "host", path: "/fixture/workspace", status: "ready" }) },
    hosts: { get: async () => makeHostResponse({ id: "host", name: "Fixture", machineProviderId: "sandbox-daytona" }) },
    plugins: { callRpc: async ({ method, input, outputSchema }) => {
      let result: unknown;
      if (method === "environment_startPrepare") { starts++; result = { jobId }; }
      else {
        const request = jobRequest.parse(input);
        result = phase === "retryable"
          ? { schemaVersion: 1, jobId: request.jobId, state: "complete", ready: false, retryable: true, reason: "not_ready" }
          : { schemaVersion: 1, jobId: request.jobId, state: "unknown", retryable: false, reason: phase === "expired" ? "job_unavailable" : "completion_unconfirmed" };
      }
      return outputSchema instanceof z.ZodType ? outputSchema.parse(result) : result;
    } },
  } });
  try {
    const observer = registerNativeProjectEnvironmentSync(host.bb, { isPluginRunning: async () => true, pollMs: 1 });
    await host.harness.behavior.emitThreadEvent("thread.active", { thread });
    await waitFor(async () => expect((await observer.status(thread.id)).state).toBe("not-ready"));
    const slot = renderSlot({ component: SandboxPreparationStatus }, { threadId: thread.id }, { rpc: {
      projectPreparationStatus: () => observer.status(thread.id),
      reconcileProjectPreparation: () => observer.reconcile(thread.id),
      retryProjectPreparation: () => observer.retry(thread.id),
    } as never });
    const retry = await slot.findByRole("button", { name: "Retry preparation" });
    phase = "expired";
    fireEvent.click(retry);
    await waitFor(() => expect(slot.queryByRole("button", { name: "Retry preparation" })).toBeNull());
    expect(slot.getByRole("button", { name: "Refresh job status" })).toBeTruthy();
    expect(starts).toBe(1);
  } finally { await host.harness.dispose(); }
});

it("registers settings without a rail page and loads only local metadata on view", async () => {
  expect(app.settingsSections.map(section => section.id)).toEqual(["preferences", "providers", "runtime-images", "more", "oh-my-bb"]);
  const slots = app.settingsSections.map(section => renderSlot(section, {}, { rpc: baseRpc as never }));
  await slots[0]!.findByRole("switch", { name: "Copy GitHub CLI login" });
  await slots[1]!.findByRole("button", { name: "Daytona options" });
  expect(slots.flatMap(slot => slot.inspection.rpcCalls.map(call => call.method)).every(method => ["preferences", "providerSettings", "integrations", "imageSettings"].includes(method))).toBe(true);
  expect(slots[0]!.queryByRole("button", { name: "Save preferences" })).toBeNull();
  expect(slots[0]!.queryByRole("button", { name: "Connection options" })).toBeNull();
  expect(slots[0]!.getByRole("textbox", { name: /Git HTTPS username/ })).toBeTruthy();
  expect(slots[0]!.queryByRole("textbox", { name: /Browser auth state file/ })).toBeNull();
  expect(slots[1]!.queryByText("Nirvana")).toBeNull();
  fireEvent.click(slots[3]!.getByRole("button", { name: "Open setup guide" }));
  expect(await slots[3]!.findByRole("heading", { name: "Sandboxes setup guide" })).toBeTruthy();
});

it("lets owners choose image contents, keeps project CLIs opt-in and saves a recipe without building", async () => {
  let saved: unknown;
  const slot = renderSlot(app.settingsSections.find(section => section.id === "runtime-images")!, {}, { rpc: { ...baseRpc, updateImageConfiguration: (input: unknown) => { saved = input; return { ...baseRpc.imageSettings(), recipe: { revision: 1, tools: [] } }; } } as never });
  fireEvent.click(await slot.findByRole("button", { name: "Build first image" }));
  const goldsky = await slot.findByRole("checkbox", { name: "Goldsky" });
  expect((goldsky as HTMLInputElement).checked).toBe(false);
  expect((slot.getByRole("checkbox", { name: "HubSpot" }) as HTMLInputElement).checked).toBe(false);
  expect(slot.queryByRole("textbox", { name: "Image build repository" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Required only" }));
  fireEvent.click(slot.getByRole("button", { name: "Save image settings" }));
  await slot.findByText("Image settings saved.");
  expect(saved).toMatchObject({ recipe: { revision: 0, tools: [] } });
  expect(slot.inspection.rpcCalls.some(call => call.method === "buildImage")).toBe(false);
});

it("observes a saved build job on reopen and never starts a replacement", async () => {
  window.sessionStorage.setItem("sandboxes:image-build", "fixture-running-job");
  const slot = renderSlot(app.settingsSections.find(section => section.id === "runtime-images")!, {}, { rpc: { ...baseRpc, imageBuildStatus: () => ({ state: "ready", progress: [], cursor: 0, error: null, pinnedReference: "fixture/image@sha256:fixture", registrationErrors: [] }) } as never });
  fireEvent.click(await slot.findByRole("button", { name: "Build first image" }));
  await slot.findByText("Built image fixture/image@sha256:fixture");
  expect(slot.inspection.rpcCalls.filter(call => call.method === "imageBuildStatus")).toHaveLength(1);
  expect(slot.inspection.rpcCalls.some(call => ["buildImage", "startImageBuild"].includes(call.method))).toBe(false);
  expect(window.sessionStorage.getItem("sandboxes:image-build")).toBeNull();
});

it("keeps Browser-owned connection fields out of Sandboxes preferences", async () => {
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: baseRpc as never });
  await slot.findByRole("switch", { name: "Copy GitHub CLI login" });
  expect(slot.queryByText("Expected home IP")).toBeNull();
  expect(slot.queryByText("Browser enrollment file")).toBeNull();
  expect(slot.queryByText("Browser auth state file")).toBeNull();
});

it("locks provider options until an explicit credential check succeeds", async () => {
  let checks = 0;
  const unchecked = { ...provider, credentialCheck: "unchecked" };
  const slot = renderSlot(app.settingsSections.find(section => section.id === "providers")!, {}, { rpc: {
    ...baseRpc, providerSettings: () => ({ providers: [unchecked] }),
    checkProviderCredentials: () => { checks++; return { ...unchecked, credentialCheck: "valid" }; },
  } as never });
  const options = await slot.findByRole("button", { name: "Freestyle options" });
  expect((options as HTMLButtonElement).disabled).toBe(true);
  expect(checks).toBe(0);
  fireEvent.click(slot.getByRole("button", { name: "Check Freestyle connection" }));
  await waitFor(() => expect((options as HTMLButtonElement).disabled).toBe(false));
  expect(checks).toBe(1);
});

it("shows Boat's managed image without another snapshot configuration field", async () => {
  const boat = { ...provider, provider: "box", supportsImages: true, artifactName: "verified-image" };
  const slot = renderSlot(app.settingsSections.find(section => section.id === "providers")!, {}, { rpc: {
    ...baseRpc, providerSettings: () => ({ providers: [boat] }),
  } as never });
  fireEvent.click(await slot.findByRole("button", { name: "Boat options" }));
  expect(await slot.findByText("verified-image")).toBeTruthy();
  expect(await slot.findByRole("combobox", { name: "Machine class" })).toBeTruthy();
  expect(slot.getByText(/eligible Boat plan/)).toBeTruthy();
  expect(slot.queryByRole("textbox", { name: "Base snapshot" })).toBeNull();
});

it("shows Boat build progress in the shared image builder", async () => {
  window.sessionStorage.removeItem("sandboxes:image-build");
  const slot = renderSlot(app.settingsSections.find(section => section.id === "runtime-images")!, {}, { rpc: baseRpc as never });
  fireEvent.click(await slot.findByRole("button", { name: "Build first image" }));
  await slot.findByRole("checkbox", { name: "Goldsky" });
  await slot.behavior.emitRealtime("sandbox-image-builds", { provider: "box", phase: "building", message: "Verifying restored Boat snapshot" });
  expect(await slot.findByText("Verifying restored Boat snapshot")).toBeTruthy();
});
