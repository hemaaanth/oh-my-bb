import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { registerViewer } from '../src/viewer.js';

const dispose: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of dispose.splice(0)) await close(); });
const loopback = 'http://127.0.0.1:38886', remote = 'https://owner.getbb.app', configured = 'https://configured.example';
it.each([null, configured])('accepts own Connect and loopback for page controls with configured URL %s', async (appUrl) => {
  const connect = vi.fn(async () => JSON.stringify({ state: 'connected', url: remote }));
  const fake = createFakePluginHost({ pluginId: 'browser', appUrl, loopbackBaseUrl: loopback, experimental_hostEntry: true, experimental_callHostRpc: async () => ({ ok: true, data: JSON.stringify({ data: 'fixture-frame' }) }) });
  dispose.push(() => fake.harness.lifecycle.dispose());
  const viewer = registerViewer(fake.bb, connect); expect(connect).not.toHaveBeenCalled();
  const { token } = await viewer.issue('thr_fixture', 'host_fixture', false);
  const post = (origin: string) => fake.harness.behavior.fetchHttp('POST', '/viewer-control', {
    headers: { 'content-type': 'application/json', origin, 'x-bb-browser-grant': token }, body: JSON.stringify({ type: "frame" })
  });
  expect(fake.harness.inspection).toBeDefined();
  for (const origin of [loopback, remote, ...appUrl ? [appUrl] : []]) {
    const input = await post(origin);
    expect(input.status).toBe(200); expect(await input.json()).toEqual({ data: 'fixture-frame' });
  }
  const calls = fake.harness.experimental_hostRpcCalls.length;
  for (const origin of ['https://other.getbb.app', 'https://owner--40000.getbb.app', 'https://evil.example', 'null', ''])
    expect((await post(origin)).status).toBe(403);
  expect(fake.harness.experimental_hostRpcCalls.length).toBe(calls);
  expect(connect).toHaveBeenCalledOnce();
});
it('does not authorize a disconnected Connect origin', async () => {
  const fake = createFakePluginHost({ pluginId: 'browser', loopbackBaseUrl: loopback }); dispose.push(() => fake.harness.lifecycle.dispose());
  const viewer = registerViewer(fake.bb, async () => JSON.stringify({ state: 'disconnected', url: remote }));
  const { token } = await viewer.issue('thr_fixture', 'host_fixture', false);
  expect((await fake.harness.behavior.fetchHttp('POST', '/viewer-control', { headers: { 'content-type': 'application/json', origin: remote, 'x-bb-browser-grant': token }, body: JSON.stringify({ type: 'frame' }) })).status).toBe(403);
});
it('still serves the BB app when Connect is unavailable and drains in-flight input on revoke', async () => {
  const job = Promise.withResolvers<unknown>(), relay = vi.fn(() => job.promise);
  const fake = createFakePluginHost({ pluginId: 'browser', loopbackBaseUrl: loopback }); dispose.push(() => fake.harness.lifecycle.dispose());
  const viewer = registerViewer(fake.bb, async () => { throw Error('Connect unavailable'); });
  const { token } = await viewer.issue('thr_fixture', 'host_fixture', false, relay);
  const post = (origin: string, body: string) => fake.harness.behavior.fetchHttp('POST', '/viewer-control', { headers: { 'content-type': 'application/json', origin, 'x-bb-browser-grant': token }, body });
  const input = JSON.stringify({ type: 'text', current: 'a', document: 'doc', text: 'fixture' });
  expect((await post(remote, input)).status).toBe(403);
  expect((await post(loopback, 'x'.repeat(32769))).status).toBe(413);
  expect((await post(loopback, '{"type":"text","text":"unbound"}')).status).toBe(400);
  const move = { type: "pointer", event: "move", current: "a", document: "doc", x: 4, y: 6 };
  for (const change of [{ trail: Array(64).fill({ x: 0, y: 0 }) }, { trail: [{ x: 1, y: -1 }] }, { buttons: 8 },
    { button: "invalid" }, { modifiers: 16 }, { event: "down", trail: [{ x: 1, y: 2 }] }])
    expect((await post(loopback, JSON.stringify({ ...move, ...change }))).status).toBe(400);
  const writing = post(loopback, input);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledOnce());
  expect((await post(loopback, input)).status).toBe(409);
  const closed = vi.fn(), closing = viewer.revoke('thr_fixture').then(closed);
  expect((await post(loopback, input)).status).toBe(403); expect(closed).not.toHaveBeenCalled();
  job.resolve({}); await closing; expect((await writing).status).toBe(403);
  expect(relay).toHaveBeenCalledOnce();
});
