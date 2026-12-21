import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

const source = readFileSync('docker/trusted-browser.mjs', 'utf8');
const selection = source.slice(source.indexOf('function selectedBackend('), source.indexOf('\nfunction nativeProfile('));
function select(placement: string, thread = 'thr_test', remote = false) {
  return runInNewContext(`${selection}; selectedBackend()`, {
    setting: () => 'native', usesUserspaceTailscale: () => remote,
    hyprlandSession: () => false, threadOwner: () => thread,
    wantedPlacement: () => placement,
    fail: (message: string) => { throw new Error(message); },
  });
}
it('allows a native private display without a Hyprland environment', () => {
  expect(select('private')).toBe('native');
});
it('still requires Hyprland for desktop placement and legacy sessions', () => {
  expect(() => select('desktop')).toThrow('Hyprland');
  expect(() => select('private', '')).toThrow('Hyprland');
});
it('keeps native home-routing restrictions', () => {
  expect(() => select('private', 'thr_test', true)).toThrow('local only');
});
it('does not pin .backend on doctor and allows relay discard when relay is unavailable', () => {
  const pin = source.slice(source.indexOf("      if(command!=='doctor'"), source.indexOf("\n    }\n  }\n  const isolated = backend"));
  for (const [command, args, shouldPin] of [["doctor", [], false], ["thread", ["view-info"], false],
    ["thread", ["viewer"], false], ["open", [], true], ["thread", ["pause"], true]] as const) {
    let pinned = false;
    runInNewContext(pin, { command, rest: args, file: "binding", backend: "native", writePrivate: () => { pinned = true; } });
    expect(pinned).toBe(shouldPin);
  }
  expect(source).toContain('if(relayUnavailable && command === "thread" && rest[0] === "discard")');
  expect(source).toContain('if (process.exitCode !== 0 && wroteBackendFile) rmSync(wroteBackendFile, { force: true });');
});
