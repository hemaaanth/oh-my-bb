import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { registerNativeLeaseRenewal } from "../src/provider/lease-renewal.js";

it("renews connected active machines, isolates failures, and leaves sleeping machines alone", async () => {
  const fake = createFakePluginHost({ pluginId: "sandboxes", sdk: { hosts: { list: vi.fn(async () => [
    { id: "failed", machineProviderId: "sandbox-box", status: "connected", lifecycle: { phase: "active" } },
    { id: "awake", machineProviderId: "sandbox-box", status: "connected", lifecycle: { phase: "active" } },
    { id: "sleeping", machineProviderId: "sandbox-box", status: "disconnected", lifecycle: { phase: "suspended" } },
    { id: "stopping", machineProviderId: "sandbox-box", status: "connected", lifecycle: { phase: "suspending" } },
    { id: "local", machineProviderId: null, status: "connected", lifecycle: { phase: "active" } },
  ]) } } });
  const getResource = vi.spyOn(fake.bb.experimental_machines, "getResource").mockImplementation(async hostId => ({ id: hostId }));
  const renewLease = vi.fn(async ({ hostId }: { hostId: string }) => { if (hostId === "failed") throw Error("provider unavailable"); });
  registerNativeLeaseRenewal(fake.bb, new Map([["sandbox-box", { parseResource: r => r, renewLease }]]));
  await fake.harness.runSchedule("sandbox-lease-renewal");
  expect(renewLease.mock.calls.map(([r]) => r.hostId)).toEqual(["failed", "awake"]);
  expect(getResource).toHaveBeenCalledTimes(2);
  await fake.harness.runSchedule("sandbox-lease-renewal");
  expect(renewLease).toHaveBeenCalledTimes(4);
  await fake.harness.dispose();
});

function disconnectedFixture(alwaysOn = false) {
  const stale = Date.now() - 126_000;
  const host = { id: "boat", machineProviderId: "sandbox-box", status: "disconnected", lifecycle: { phase: "active" }, lastSeenAt: stale, createdAt: stale };
  const threads = [{ id: "builder", status: "active", queuedWork: "none", archivedAt: null as number | null }];
  const list = vi.fn(async ({ offset = 0 }: { offset?: number }) => threads.slice(offset, offset + 100));
  // BB maintenance interrupts every live turn before suspend returns.
  const suspend = vi.fn(async () => {
    for (const thread of threads) thread.status = "idle";
    return {};
  });
  const resume = vi.fn(async () => ({}));
  const get = vi.fn(async () => host);
  const fake = createFakePluginHost({
    pluginId: "sandboxes",
    sdk: {
      hosts: { list: async () => [host], get, experimental_suspend: suspend, experimental_resume: resume },
      threads: { list },
    },
  });
  vi.spyOn(fake.bb.experimental_machines, "getResource").mockResolvedValue({ id: "boat" });
  const renewLease = vi.fn(async (): Promise<"running" | "stopped" | void> => "running");
  const reconnect = vi.fn(async () => ({ key: "fixture", executor: { exec: vi.fn() } }));
  const bootstrap = vi.spyOn(fake.bb.experimental_machines, "bootstrap").mockResolvedValue({ hostId: host.id });
  registerNativeLeaseRenewal(fake.bb, new Map([["sandbox-box", { parseResource: r => r, renewLease, reconnect }]]), () => alwaysOn);
  const tick = () => fake.harness.runSchedule("sandbox-lease-renewal");
  return { fake, tick, host, get, list, threads, renewLease, suspend, resume, reconnect, bootstrap };
}

it("keeps a busy Boat worker alive across a relay outage longer than two minutes", async () => {
  const { fake, tick, host, threads, renewLease, suspend, resume, reconnect } = disconnectedFixture();
  await tick();
  host.status = "connected";
  await tick();
  expect(suspend).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(threads[0].status).toBe("active");
  expect(reconnect).toHaveBeenCalledOnce();
  expect(renewLease).toHaveBeenCalledTimes(2);
  await fake.harness.dispose();
});

it("does not infer a stop from a missing machine, a transition, or a failed probe", async () => {
  const { fake, tick, renewLease, suspend, resume } = disconnectedFixture();
  renewLease.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("service unavailable"));
  await tick();
  await tick();
  expect(renewLease).toHaveBeenCalledTimes(2);
  expect(suspend).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  await fake.harness.dispose();
});

it("rechecks the connection before reconciling a provider stop", async () => {
  const { fake, tick, renewLease, get, host, suspend } = disconnectedFixture();
  renewLease.mockResolvedValue("stopped");
  get.mockResolvedValue({ ...host, status: "connected" });
  await tick();
  expect(suspend).not.toHaveBeenCalled();
  await fake.harness.dispose();
});

it.each(["active", "starting", "waiting", "idle", "pending", "failed"])("checks %s work before reconciling a confirmed stop", async state => {
  const { fake, tick, threads, renewLease, list, suspend, resume } = disconnectedFixture();
  renewLease.mockResolvedValue("stopped");
  threads[0].status = state === "waiting" || state === "failed" ? "idle" : state;
  if (state === "failed") threads[0].queuedWork = "failed";
  if (state === "waiting") {
    for (let index = 1; index < 100; index++) threads.push({ ...threads[0], id: String(index) });
    threads.push({ ...threads[0], queuedWork: "waiting", id: "queued" });
  }
  await tick();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ hostId: "boat", includeHidden: true, archived: false }));
  expect(list.mock.invocationCallOrder[0]).toBeLessThan(suspend.mock.invocationCallOrder[0]);
  expect(suspend).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledTimes(["active", "starting", "waiting"].includes(state) ? 1 : 0);
  await tick();
  expect(suspend).toHaveBeenCalledTimes(1);
  await fake.harness.dispose();
});

it("recovers a long-disconnected daemon in place once, preserving its active turn", async () => {
  const { fake, tick, host, threads, reconnect, bootstrap, suspend, resume } = disconnectedFixture();
  host.lastSeenAt = Date.now() - 301_000;
  await tick();
  await tick();
  expect(reconnect).toHaveBeenCalledTimes(1);
  expect(bootstrap).toHaveBeenCalledTimes(1);
  expect(bootstrap).toHaveBeenCalledWith(expect.objectContaining({ key: "fixture" }));
  expect(suspend).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(threads[0].status).toBe("active");
  await fake.harness.dispose();
});

it.each(["reconnected", "suspending", "new heartbeat", "never enrolled"])(
  "leaves a running VM alone during recovery when %s", async scenario => {
    const { fake, tick, host, get, threads, reconnect, bootstrap, suspend } = disconnectedFixture();
    host.lastSeenAt = Date.now() - 400_000;
    if (scenario === "reconnected") get.mockResolvedValue({ ...host, status: "connected" });
    if (scenario === "suspending") get.mockResolvedValue({ ...host, lifecycle: { phase: "suspending" } });
    if (scenario === "new heartbeat") get.mockResolvedValue({ ...host, lastSeenAt: Date.now() - 1_000 });
    if (scenario === "never enrolled") Object.assign(host, { lastSeenAt: null, createdAt: Date.now() - 400_000 });
    await tick();
    expect(reconnect).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();
    await fake.harness.dispose();
  });

it("honours Always on during an actual provider stop", async () => {
  const { fake, tick, list, renewLease, suspend, resume } = disconnectedFixture(true);
  renewLease.mockResolvedValue("stopped");
  await tick();
  expect(list).not.toHaveBeenCalled();
  expect(suspend).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledOnce();
  await fake.harness.dispose();
});

it("rechecks a machine after inspecting the running container", async () => {
  const { fake, tick, get, host, reconnect, bootstrap } = disconnectedFixture();
  host.lastSeenAt = Date.now() - 400_000;
  get.mockResolvedValueOnce(host).mockResolvedValue({ ...host, status: "connected" });
  await tick();
  expect(reconnect).toHaveBeenCalledTimes(1);
  expect(bootstrap).not.toHaveBeenCalled();
  await fake.harness.dispose();
});

it("keeps background commands alive and does not overlap recovery attempts", async () => {
  const { fake, tick, host, threads, renewLease, reconnect, bootstrap, suspend } = disconnectedFixture();
  host.lastSeenAt = Date.now() - 400_000;
  Object.assign(threads[0], { status: "idle", activity: { activeBackgroundCommandCount: 1 } });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  renewLease.mockImplementationOnce(async () => { await pending; return "running"; });
  const run = tick();
  await vi.waitFor(() => expect(renewLease).toHaveBeenCalledOnce());
  await tick();
  finish();
  await run;
  expect(renewLease).toHaveBeenCalledOnce();
  expect(renewLease).toHaveBeenCalledWith(expect.objectContaining({ extend: true }));
  expect(reconnect).toHaveBeenCalledOnce();
  expect(bootstrap).toHaveBeenCalledOnce();
  expect(suspend).not.toHaveBeenCalled();
  await fake.harness.dispose();
});

it("will not start or suspend a machine for a momentary disconnect", async () => {
  const { fake, tick, host, renewLease, reconnect, suspend } = disconnectedFixture();
  host.lastSeenAt = Date.now() - 90_000;
  await tick();
  expect(renewLease).not.toHaveBeenCalled();
  expect(reconnect).not.toHaveBeenCalled();
  expect(suspend).not.toHaveBeenCalled();
  await fake.harness.dispose();
});


it.each(["idle", "unattached", "archived"])("recovers the live daemon on an %s VM without extending the lease", async state => {
  const { fake, tick, threads, renewLease, bootstrap, suspend, resume } = disconnectedFixture();
  if (state === "idle") threads[0].status = "idle";
  if (state === "unattached") threads.length = 0;
  if (state === "archived") threads[0].archivedAt = Date.now();
  await tick();
  expect(renewLease).toHaveBeenCalledWith(expect.objectContaining({ extend: false }));
  expect(bootstrap).toHaveBeenCalledOnce();
  expect(suspend).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  await fake.harness.dispose();
});
