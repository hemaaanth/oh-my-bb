import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOAT_START_RUNTIME_COMMAND } from "../src/boat-image.js";
import { createBoxMachineBackend, startBoatDocker } from "../src/provider/backends/box.js";

const resource = {
  provider: "box" as const, key: "allocation-fixture", providerSandboxId: "bx_fixture",
  name: "bb-allocation-fixture", machineClass: "default" as const,
  environment: "base", sizeTier: "M" as const,
};
const context = () => ({
  signal: new AbortController().signal, report: { step: vi.fn(), log: vi.fn() },
  checkpoint: vi.fn(async () => {}), hostId: "host_fixture", resource,
});
const backend = () => createBoxMachineBackend({ apiKey: "box_existing_key", machineClass: "default", environment: "base" });
let calls: Array<{ url: string; method: string; body: unknown; headers: Headers }>;
beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/commands")) return Response.json({ success: true, stdout: "hello__BBRC__0", stderr: "" });
    return Response.json({ ok: true, sandbox: { id: resource.providerSandboxId, state: "running" } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("creates through Boat with the existing key and trial-compatible auto-stop", async () => {
  const operation = context();
  const created = await backend().create({ ...operation, key: resource.key, attempt: 1, inputs: {} });
  expect(calls[0]).toMatchObject({ url: "https://boat.dev/api/v1/sandboxes", method: "POST", body: { type: "default", environment: "base", ttlSeconds: 7200 } });
  expect(calls[0]!.headers.get("authorization")).toBe("Bearer box_existing_key");
  expect(created.resource).toEqual(resource);
  expect(operation.checkpoint).toHaveBeenCalledWith(resource);
  expect(backend().definition).toMatchObject({ id: "sandbox-box", runtimeName: "Boat", icon: "./boat-logo.svg" });
});

it("uses a saved base snapshot on new allocations and follows configuration changes", async () => {
  const config = { apiKey: "key", machineClass: "default" as const, environment: "base", snapshotId: "prepared-tools" };
  const instance = createBoxMachineBackend(config);
  const create = () => instance.create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  await create();
  expect(calls[0]!.body).toMatchObject({ from: "prepared-tools" });
  config.snapshotId = "";
  await create();
  expect(calls[1]!.body).not.toHaveProperty("from");
});

it.each([
  ["running", 10, true], ["idle", 29, true], ["ready", 30, true],
  ["running", 90, false], ["stopped", 10, false], ["archived", 10, false],
])("renews a %s machine with %i minutes left: %s", async (state, minutes, renew) => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Response.json({ ok: true });
    return Response.json({ sandbox: { id: resource.providerSandboxId, state, archiveAfter: new Date(Date.now() + minutes * 60_000).toISOString() } });
  }));
  await backend().renewLease!(context());
  const patches = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(renew ? 1 : 0);
  if (renew) expect(JSON.parse(String(patches[0]![1]!.body))).toEqual({ ttlSeconds: 7200 });
});

it("reports deadline renewal failure so the scheduler can retry", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "PATCH"
    ? Response.json({ message: "temporarily unavailable" }, { status: 503 })
    : Response.json({ sandbox: { id: resource.providerSandboxId, state: "running", archiveAfter: new Date().toISOString() } })));
  await expect(backend().renewLease!(context())).rejects.toThrow("temporarily unavailable");
});

it("resumes old Box records with finite auto-stop, executes, pauses and deletes", async () => {
  const instance = backend();
  expect(instance.parseResource(resource)).toEqual(resource);
  const resumed = await instance.resume!(context());
  expect(calls.slice(0, 2)).toMatchObject([
    { url: "https://boat.dev/api/v1/sandboxes/bx_fixture/resume", method: "POST", body: { ttlSeconds: 7200 } },
    { url: "https://boat.dev/api/v1/sandboxes/bx_fixture", method: "GET" },
  ]);
  const onOutput = vi.fn();
  expect(await resumed.executor.exec({ command: ["echo", "hello"], timeoutMs: 1000, stdin: "", signal: context().signal, onOutput })).toEqual({ exitCode: 0 });
  expect(onOutput).toHaveBeenCalledWith("hello");
  await instance.suspend!(context());
  await instance.remove(context());
  expect(calls.slice(2).map(({ url, method }) => ({ url, method }))).toEqual([
    { url: "https://boat.dev/api/v1/sandboxes/bx_fixture/commands", method: "POST" },
    { url: "https://boat.dev/api/v1/sandboxes/bx_fixture/stop", method: "POST" },
    { url: "https://boat.dev/api/v1/sandboxes/bx_fixture", method: "DELETE" },
  ]);
  expect(calls.at(-1)!.headers.get("X-Ascii-Confirm-Delete")).toBe("bx_fixture");
});

it("reconciles cleanup by matching allocation name bb-<key>", async () => {
  const operation = { ...context(), key: resource.key };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ sandboxes: [], pageInfo: { hasMore: false } })));
  await expect(backend().reconcileCleanup(operation)).resolves.toBeUndefined();

  // Unrelated sandboxes do not block cleanup confirmation.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ sandboxes: [{ id: "other", name: "bb-other" }], pageInfo: { hasMore: false } })));
  await expect(backend().reconcileCleanup(operation)).resolves.toBeUndefined();

  // A matching allocation name is deleted before confirming cleanup.
  const deleted: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      deleted.push(url);
      return Response.json({ ok: true });
    }
    return Response.json({ sandboxes: [{ id: "bx_match", name: `bb-${resource.key}` }], pageInfo: { hasMore: false } });
  }));
  await expect(backend().reconcileCleanup(operation)).resolves.toBeUndefined();
  expect(deleted).toEqual(["https://boat.dev/api/v1/sandboxes/bx_match"]);
});

it("runs managed machines inside the prepared container and uploads stdin outside command history", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, method: init?.method ?? "GET", body, headers: new Headers(init?.headers) });
    if (url.endsWith("/commands/1")) return Response.json({ running: false, exitCode: 0, stdout: "", stderr: "" });
    if (url.endsWith("/commands")) return Response.json(body.detached ? { processId: 1 } : { success: true, stdout: "hello__BBRC__0", stderr: "" });
    return Response.json({ sandbox: { id: resource.providerSandboxId, state: "running" } });
  }));
  const instance = createBoxMachineBackend({ apiKey: "key", machineClass: "default", environment: "base", snapshotId: "verified", runtimeContainer: true });
  const created = await instance.create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  expect(calls[0]!.body).toMatchObject({ from: "verified" });
  expect(created.resource.runtimeContainer).toBe(true);
  const createCommands = calls.filter(call => call.url.endsWith("/commands")).map(call => (call.body as { command: string }).command);
  expect(createCommands[0]).toBe(BOAT_START_RUNTIME_COMMAND);
  await created.executor.exec({ command: ["node", "-e", "process.stdout.write('hello')"], stdin: "private-bootstrap", timeoutMs: 1000, signal: context().signal, onOutput: () => {} });
  const upload = calls.find(call => call.url.endsWith("/files"));
  expect(upload?.body).toMatchObject({ content: Buffer.from("private-bootstrap").toString("base64"), encoding: "base64" });
  const command = (calls.at(-1)!.body as { command: string }).command;
  expect(command).toMatch(/^sudo docker unpause bb-sandbox-runtime >\/dev\/null 2>&1 \|\| true; chmod 600 .+'docker' 'exec' '-i' '-e' 'IS_SANDBOX=1' 'bb-sandbox-runtime'/);
  expect(command).not.toContain("private-bootstrap");
  expect(command).not.toContain(Buffer.from("private-bootstrap").toString("base64"));
  await created.executor.exec({ command: ["true"], stdin: "", timeoutMs: 1000, signal: context().signal, onOutput: () => {} });
  expect((calls.at(-1)!.body as { command: string }).command).toMatch(/^sudo docker unpause bb-sandbox-runtime >\/dev\/null 2>&1 \|\| true; 'sudo' 'docker' 'exec'/);
  // Resource metadata owns the execution format even after the active image changes.
  const legacyConfig = backend();
  const resumed = await legacyConfig.resume!({ ...context(), resource: created.resource });
  expect(resumed.resource.runtimeContainer).toBe(true);
  const resumeCommands = calls.filter(call => call.url.endsWith("/commands")).map(call => (call.body as { command: string }).command);
  expect(resumeCommands.at(-2)).toBe(BOAT_START_RUNTIME_COMMAND);
  expect(resumeCommands.at(-1)).toContain("install-daemon.pid");
  expect(resumeCommands.at(-1)).toContain("/cmdline");
});

it("directs new machines to the shared image setup until a snapshot exists", async () => {
  expect(await backend().availability()).toMatchObject({ status: "setup-required" });
  const prepared = createBoxMachineBackend({ apiKey: "key", machineClass: "default", environment: "base", snapshotId: "verified", runtimeContainer: true });
  expect(await prepared.availability()).toEqual({ status: "available" });
});

it.each([
  ["archived", "stopped"], ["stopped", "stopped"], ["running", "running"],
  ["ready", "running"], ["idle", "running"], ["archiving", undefined], ["error", undefined],
] as const)("maps Boat state %s without extending an idle disconnected machine", async (state, expected) => {
  const fetch = vi.fn(async () => Response.json({ sandbox: { id: "bx_fixture", state } }));
  vi.stubGlobal("fetch", fetch);
  expect(await backend().renewLease!({ ...context(), extend: false })).toBe(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [{ exitCode: 137, oomKilled: true, signal: "SIGKILL" }, 137, /memory.*SIGKILL/],
  [{ exitCode: null, timedOut: true }, 124, /timed out/],
  [{ exitCode: 23 }, 23, /exit 23/],
  [{ exitCode: null, signal: "SIGTERM" }, 1, /SIGTERM/],
  [{ exitCode: 0, timedOut: true, stdout: "partial__BBRC__0" }, 124, /timed out/],
] as const)("preserves Boat failure details when the shell is interrupted (%j)", async (result, code, message) => {
  const { executor } = await backend().create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  vi.stubGlobal("fetch", async () => Response.json({ success: false, stdout: "partial", stderr: "", ...result }));
  let output = "";
  const execution = await executor.exec({ command: ["private-command"], stdin: "private-input", timeoutMs: 600_000,
    signal: context().signal, onOutput: chunk => { output += chunk; } });
  expect(execution.exitCode).toBe(code);
  expect(output).toContain("partial");
  expect(output).toMatch(message);
  expect(output).not.toMatch(/private|__BBRC__/);
});

it("keeps a real shell exit and ignores marker-like text in program output", async () => {
  const { executor } = await backend().create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  vi.stubGlobal("fetch", async () => Response.json({ success: true, exitCode: 0, stdout: "before__BBRC__3more__BBRC__7", stderr: "error" }));
  const onOutput = vi.fn();
  expect(await executor.exec({ command: ["false"], stdin: "", timeoutMs: 1000, signal: context().signal, onOutput })).toEqual({ exitCode: 7 });
  expect(onOutput).toHaveBeenCalledWith("before__BBRC__3moreerror");
});

it("starts optional Docker without blocking on daemon readiness", async () => {
  const operation = context();
  const exec = vi.fn().mockResolvedValue({ exitCode: 0 });
  await startBoatDocker({ ...operation, executor: { exec } });
  expect(exec.mock.calls[0][0].command.join(" ")).toContain("bb_image_has docker");
  expect(exec.mock.calls[0][0].command.join(" ")).not.toContain("--wait");
  expect(operation.report.log).not.toHaveBeenCalled();
  exec.mockResolvedValueOnce({ exitCode: 1 }).mockRejectedValueOnce(new Error("unreachable"));
  await startBoatDocker({ ...operation, executor: { exec } });
  await startBoatDocker({ ...operation, executor: { exec } });
  expect(operation.report.log).toHaveBeenCalledTimes(2);
  expect(operation.report.log).toHaveBeenCalledWith(expect.stringContaining("bb-sandbox-docker --wait"));
});

it("propagates cancellation during optional Docker startup", async () => {
  const controller = new AbortController();
  const exec = vi.fn(async () => { controller.abort(Error("cancel setup")); throw Error("transport"); });
  await expect(startBoatDocker({ ...context(), signal: controller.signal, executor: { exec } })).rejects.toThrow("cancel setup");
});

it.each([
  [{ exitCode: 137, oomKilled: true, stdout: "installing" }, 137, "out of memory"],
  [{ exitCode: 0, stdout: "installing__BBRC__137" }, 137, "exit 137"],
  [{ exitCode: 0, stdout: "installing", stdoutTruncated: true }, 1, "output truncated"],
] as const)("polls the managed installer and reports its exit when Boat returns %j", async (status, code, reason) => {
  const config = { apiKey: "key", machineClass: "default" as const, environment: "base", runtimeContainer: true };
  let processId = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, method: init?.method ?? "GET", body, headers: new Headers(init?.headers) });
    if (url.endsWith("/commands")) return Response.json(body.detached ? { processId: ++processId } : { success: true });
    if (url.endsWith("/commands/1")) return Response.json({ running: false, exitCode: 0, stdout: "", stderr: "" });
    if (url.endsWith("/commands/2")) return Response.json({ running: false, ...status, stderr: "" });
    return Response.json({ sandbox: { id: resource.providerSandboxId, state: "ready" } });
  }));
  const { executor } = await createBoxMachineBackend(config).create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  const onOutput = vi.fn();
  const result = await executor.exec({ command: ["sh", "-c", "installer", "bb-machine-install"], stdin: "private-bootstrap",
    timeoutMs: 600_000, signal: context().signal, onOutput });
  expect(result.exitCode).toBe(code);
  expect(onOutput).toHaveBeenCalledWith(expect.stringContaining(reason));
  const commands = calls.filter(call => call.url.endsWith("/commands")).map(call => call.body);
  expect(commands[1]).toMatchObject({ detached: true, command: expect.stringContaining("timeout") });
  expect(JSON.stringify(commands)).not.toContain("private-bootstrap");
  expect(processId).toBe(2);
  expect(calls.some(call => call.method === "DELETE" && call.url.includes("/files?path="))).toBe(!status.stdout.includes("__BBRC__"));
});

it("uses the authenticated file API even on old machines and unlinks input before executing", async () => {
  const { executor } = await backend().create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  await executor.exec({ command: ["cat"], stdin: "private-input", signal: context().signal, timeoutMs: 1000, onOutput: vi.fn() });
  expect(calls[1]?.url).toMatch(/\/files$/);
  const command = (calls[2]?.body as { command: string }).command;
  expect(command).toMatch(/chmod 600 .+ && exec 3<.+ && rm -f .+ \|\| exit 1; 'cat' <&3/);
  expect(command).not.toContain(Buffer.from("private-input").toString("base64"));
});

it("cleans up an interrupted input upload without running the original command", async () => {
  const { executor } = await backend().create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  const fetch = vi.fn().mockRejectedValueOnce(new Error("interrupted")).mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal("fetch", fetch);
  await expect(executor.exec({ command: ["never-run"], stdin: "private-input", timeoutMs: 1000, signal: context().signal, onOutput: vi.fn() })).rejects.toThrow("interrupted");
  const input = JSON.parse(fetch.mock.calls[0][1].body);
  expect(fetch.mock.calls[1][1].method).toBe("DELETE");
  expect(new URL(fetch.mock.calls[1][0]).searchParams.get("path")).toBe(input.path);
});

it("refuses oversize input before sending any commands or files", async () => {
  const { executor } = await backend().create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  await expect(executor.exec({ command: ["cat"], stdin: "é".repeat(3 * 1024 ** 2), timeoutMs: 1000, signal: context().signal, onOutput: vi.fn() })).rejects.toThrow("5 MiB");
  expect(calls).toHaveLength(1);
});

it.each([
  ["default", "M", undefined, "M", "default"],
  ["default", "L", undefined, "L", "large"],
  ["small", "M", undefined, "S", "small"],
  ["large", "M", undefined, "L", "large"],
  ["large", "L", "M", "M", "default"],
  ["small", "M", "XL", "XL", "xlarge"],
] as const)("uses Boat class %s, fallback %s and requested tier %s in order", async (machineClass, fallback, size, sizeTier, expected) => {
  const instance = createBoxMachineBackend({ apiKey: "key", machineClass, environment: "base" }, () => fallback);
  const { resource: saved } = await instance.create({ ...context(), key: resource.key, attempt: 1, inputs: { size } });
  expect(saved).toMatchObject({ sizeTier, machineClass: expected });
  expect(calls[0].body).toMatchObject({ type: expected });
});

it.each(["changed", "same", "missing"])("requires a changed container start time for bootstrap recovery (%s)", async scenario => {
  const config = { apiKey: "key", machineClass: "default" as const, environment: "base", runtimeContainer: true };
  let processId = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/commands")) return Response.json({ processId: ++processId });
    if (url.includes("/commands/")) {
      const changed = processId > 1 && scenario === "changed";
      const stdout = processId > 1 && scenario === "missing" ? "" : `BB_RUNTIME_START=2026-12-29T22:05:0${changed ? "2" : "1"}.000000000Z\n`;
      return Response.json({ running: false, exitCode: 0, stdout, stderr: "" });
    }
    return Response.json({ sandbox: { id: resource.providerSandboxId, state: "ready" } });
  }));
  const created = await createBoxMachineBackend(config).create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  expect(await created.bootstrapInterrupted!()).toBe(scenario === "changed");
});

it.each([409, 502, 503, 504])("uses a machine that is already resuming after HTTP %s", async status => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
    ? Response.json({ message: "ambiguous resume" }, { status })
    : Response.json({ sandbox: { id: resource.providerSandboxId, state: "running" } }));
  vi.stubGlobal("fetch", fetch);
  expect((await backend().resume!(context())).resource).toEqual(resource);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it("preserves the provider error if a failed resume has not started", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
    ? Response.json({ message: "still stopping" }, { status: 409 })
    : Response.json({ sandbox: { id: resource.providerSandboxId, state: "stopping" } })));
  await expect(backend().resume!(context())).rejects.toThrow("still stopping");
});

it("does not issue a resume from the daemon recovery path", async () => {
  const runtime = await backend().reconnect!({ ...context(), lastSeenAt: Date.now() });
  expect(runtime.key).toBe(resource.key);
  expect(calls.map(call => call.method)).toEqual(["GET"]);
});

it("keeps the installer input out of logs if Boat rejects an upload", async () => {
  const config = { apiKey: "key", machineClass: "default" as const, environment: "base", runtimeContainer: true };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ sandbox: { id: "vm", state: "ready" } }))
    .mockResolvedValueOnce(Response.json({ sandbox: { id: "vm", state: "ready" } }))
    .mockResolvedValueOnce(Response.json({ processId: 1 }))
    .mockResolvedValueOnce(Response.json({ running: false, exitCode: 0, stdout: "", stderr: "" }))
    .mockResolvedValueOnce(Response.json({ message: "private-input" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal("fetch", fetch);
  const { executor } = await createBoxMachineBackend(config).create({ ...context(), key: resource.key, attempt: 1, inputs: {} });
  const onOutput = vi.fn();
  const result = await executor.exec({ command: ["sh", "-c", "installer", "bb-machine-install"], stdin: "private-input", timeoutMs: 600_000, signal: context().signal, onOutput });
  expect(result.exitCode).toBe(1);
  expect(onOutput).toHaveBeenCalledWith("Boat installer failed (HTTP 403).\n");
  expect(fetch.mock.calls.at(-1)![1].method).toBe("DELETE");
});

it.each([true, false])("only starts nested Docker in daemon recovery if the container restarted (%s)", async restarted => {
  const startedAt = "2026-12-29T22:11:54.000000000Z";
  const processId = 8;
  const commands: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/commands")) {
      const body = JSON.parse(String(init?.body));
      commands.push(body.command);
      return Response.json(body.detached ? { processId } : { success: true, stdout: "__BBRC__0", stderr: "" });
    }
    if (url.includes("/commands/")) {
      return Response.json({ running: false, exitCode: 0, stdout: `BB_RUNTIME_START=${startedAt}\n`, stderr: "" });
    }
    return Response.json({ sandbox: { id: resource.providerSandboxId, state: "ready" } });
  }));
  const recovery = await backend().reconnect!({
    ...context(), resource: { ...resource, runtimeContainer: true },
    lastSeenAt: Date.parse(startedAt) + (restarted ? -10_000 : 10_000),
  });
  expect(recovery.key).toBe(resource.key);
  expect(recovery.restarted).toBe(restarted);
  expect(commands.some(command => command.includes("bb-sandbox-docker"))).toBe(restarted);
  expect(commands.some(command => command.includes("install-daemon.pid"))).toBe(true);
});
