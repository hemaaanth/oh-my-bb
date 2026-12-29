import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { BOAT_START_RUNTIME_COMMAND, BoatImageClient } from "../src/boat-image.js";

afterEach(() => vi.unstubAllGlobals());

// Run the actual readiness script without Docker. Replay the states a snapshot
// passes through while Boat restores the daemon, container and named volume.
function restore(states: string[]) {
  return spawnSync("sh", ["-c", `
    exec 3>&2
    states="${states.join(" ")}"
    fixture=\${states%% *}
    now=0
    date() { echo "$now"; }
    sleep() { now=$((now + 30)); states=\${states#* }; fixture=\${states%% *}; }
    sudo() {
      echo "$*" >&3
      case "$*" in
        *"docker info"*) test "$fixture" != starting && echo /var/lib/docker ;;
        *"docker inspect"*"BB_RUNTIME_START"*) echo BB_RUNTIME_START=2026-12-29T22:11:54Z ;;
        *"docker inspect"*) case "$fixture" in
          absent) return 1 ;; temporary|handoff) echo running ;; *) echo "$fixture" ;; esac ;;
        *"stat -Lc %d /var/lib/docker"*) echo 77 ;;
        *"docker exec"*"stat -Lc %d"*) case "$fixture" in
          temporary) printf '95\\n95\\n' ;; handoff) printf '77\\n95\\n' ;; *) printf '77\\n77\\n' ;; esac ;;
        *"docker exec"*) return 0 ;;
        *"docker unpause"*) test "$fixture" = paused && fixture=running ;;
        *"docker start"*) test "$fixture" = exited && fixture=running ;;
        *"systemctl"*) return 0 ;;
        *) return 1 ;;
      esac
    }
    ${BOAT_START_RUNTIME_COMMAND}
  `], { encoding: "utf8", timeout: 3_000 });
}

it.each(["running", "paused", "exited"])("checks a restored %s container before bootstrapping", state => {
  const result = restore(["starting", "absent", state]);
  expect(result.status).toBe(0);
  expect(result.stderr).toContain("docker info");
  expect(result.stderr).toContain("docker exec bb-sandbox-runtime chroot /bb-runtime");
  expect(result.stderr.includes("docker unpause")).toBe(state === "paused");
  expect(result.stderr.includes("docker start")).toBe(state === "exited");
});

it("does not enroll while the volume or PID 1 is still on Boat's temporary layer", () => {
  const result = restore(["temporary", "handoff", "restarting", "running"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("BB_RUNTIME_WAIT=workspace volume");
  expect(result.stdout).toContain("BB_RUNTIME_WAIT=bb-sandbox-runtime (restarting)");
  expect(result.stdout).toContain("BB_RUNTIME_START=2026-12-29T22:11:54Z");
  expect(result.stderr.match(/chroot \/bb-runtime/g)).toHaveLength(1);
});

it("gives a late container time to finish the volume restore", () => {
  // Each fixture step represents 30 seconds. Docker appears at 390 seconds.
  const result = restore([...Array(13).fill("absent"), "temporary", "handoff", "restarting", "running"]);
  expect(result.status).toBe(0);
  expect(result.stderr.match(/chroot \/bb-runtime/g)).toHaveLength(1);
});

it("does not extend the volume deadline on every poll or restart", () => {
  const result = restore([...Array(13).fill("absent"), "temporary", "restarting", ...Array(8).fill("handoff"), "running"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("timed out waiting for workspace volume");
});

it.each([["temporary", "workspace volume"], ["starting", "Docker daemon"], ["absent", "bb-sandbox-runtime"], ["restarting", "restarting"]])(
  "explains the timeout if the runtime remains %s", (state, stage) => {
    const result = restore([state]);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n").at(-1)).toContain(stage);
  });

it("retries transient reads without launching the command twice", async () => {
  const client = new BoatImageClient("key", new AbortController().signal);
  vi.spyOn(client, "wait").mockResolvedValue();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ processId: 17 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockRejectedValueOnce(new TypeError("connection reset"))
    .mockResolvedValueOnce(new Response('{"running":'))
    .mockResolvedValueOnce(Response.json({ running: false, stdout: "ok", stderr: "", exitCode: 0 }));
  vi.stubGlobal("fetch", fetch);
  expect(await client.command("vm", "once")).toBe("ok");
  expect(fetch.mock.calls.map(call => call[1].method)).toEqual(["POST", "GET", "GET", "GET", "GET"]);
});

it("does not confirm cleanup when Boat returns incomplete status responses", async () => {
  const client = new BoatImageClient("key", new AbortController().signal);
  vi.spyOn(client, "wait").mockResolvedValue();
  const fetch = vi.fn(async () => new Response('{"sandbox":'));
  vi.stubGlobal("fetch", fetch);
  await expect(client.remove("vm")).rejects.toThrow("incomplete response");
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("does not retry an ambiguous write or a cancelled poll", async () => {
  const controller = new AbortController();
  const client = new BoatImageClient("key", controller.signal);
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 504 }));
  vi.stubGlobal("fetch", fetch);
  await expect(client.command("vm", "once")).rejects.toThrow("504");
  expect(fetch).toHaveBeenCalledTimes(1);
  controller.abort(new Error("cancelled"));
  await expect(client.ready("vm")).rejects.toThrow("cancelled");
  expect(fetch).toHaveBeenCalledTimes(1);
});
