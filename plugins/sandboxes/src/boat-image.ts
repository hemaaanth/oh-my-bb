import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { SandboxImageRegistryConfig } from "./config.js";
import { shQuote } from "./provider/backends/shell-exec.js";

export const BOAT_RUNTIME_CONTAINER = "bb-sandbox-runtime";
export const BOAT_RUNTIME_ROOT = "/bb-runtime";
const containerWaitSeconds = 7 * 60;
const volumeWaitSeconds = 4 * 60;
// Leave time to retrieve the last detached status and any timeout message.
export const BOAT_RUNTIME_TIMEOUT_SECONDS = containerWaitSeconds + volumeWaitSeconds + 60;

// Boat reports ready before restoring Docker and its containers. Do not
// recreate a missing container or replace the volume that holds the workspace.
// Boat starts containers on a temporary layer, then moves their volumes onto
// local disk. A chroot holds the old mount open, so Boat can restart PID 1.
// Wait for both mounts to use Docker's disk before putting BB work on them.
export const BOAT_START_RUNTIME_COMMAND = `
deadline=$(($(date +%s) + ${containerWaitSeconds}))
volume_deadline=0
previous=""
for attempt in $(seq 1 ${(containerWaitSeconds + volumeWaitSeconds) / 2}); do
  if ! docker_root=$(sudo timeout 15 docker info --format '{{.DockerRootDir}}' 2>/dev/null); then
    stage="Docker daemon"
    if [ "$attempt" = 6 ]; then sudo systemctl start --no-block docker || true; fi
  else
    state=$(sudo timeout 15 docker inspect --format '{{.State.Status}}' ${BOAT_RUNTIME_CONTAINER} 2>/dev/null) || state=missing
    stage="${BOAT_RUNTIME_CONTAINER} ($state)"
    case "$state" in
      paused) sudo timeout 15 docker unpause ${BOAT_RUNTIME_CONTAINER} >/dev/null && state=running ;;
      created|exited) sudo timeout 15 docker start ${BOAT_RUNTIME_CONTAINER} >/dev/null && state=running ;;
    esac
    if [ "$state" = running ]; then
      # A late container still needs time to move to disk. Grant this once.
      if [ "$volume_deadline" = 0 ]; then
        volume_deadline=$(($(date +%s) + ${volumeWaitSeconds}))
        if [ "$volume_deadline" -gt "$deadline" ]; then deadline=$volume_deadline; fi
      fi
      stage="workspace volume on local disk"
      disk=$(sudo timeout 5 stat -Lc %d "$docker_root" 2>/dev/null) || disk=
      mounts=$(sudo timeout 10 docker exec ${BOAT_RUNTIME_CONTAINER} stat -Lc %d ${BOAT_RUNTIME_ROOT} /proc/1/root 2>/dev/null) || mounts=
      if [ -n "$disk" ] && [ "$mounts" = "$(printf '%s\\n%s' "$disk" "$disk")" ]; then
        stage="${BOAT_RUNTIME_CONTAINER} Node and /proc"
        if sudo timeout 20 docker exec ${BOAT_RUNTIME_CONTAINER} chroot ${BOAT_RUNTIME_ROOT} sh -ec 'test -r /proc/self/stat && node --version'; then
          sudo timeout 10 docker inspect --format 'BB_RUNTIME_START={{.State.StartedAt}}' ${BOAT_RUNTIME_CONTAINER} && exit 0
        fi
      fi
    fi
  fi
  if [ "$stage" != "$previous" ]; then echo "BB_RUNTIME_WAIT=$stage"; previous=$stage; fi
  [ "$(date +%s)" -lt "$deadline" ] || break
  sleep 2
done
echo "Boat restore timed out waiting for $stage" >&2
exit 1`;
export const boatCommandResultSchema = z.object({
  exitCode: z.number().int().nullish(),
  signal: z.string().nullish(),
  timedOut: z.boolean().optional(),
  oomKilled: z.boolean().optional(),
  stdoutTruncated: z.boolean().optional(),
  stderrTruncated: z.boolean().optional(),
  stdout: z.string(),
  stderr: z.string(),
});
const detachedStatusSchema = boatCommandResultSchema.extend({
  running: z.boolean(), exitCode: z.number().int().nullable(),
});
const sandboxSchema = z.object({ sandbox: z.object({ id: z.string(), state: z.string() }) });
const journalSchema = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), ids: z.array(z.string()), saved: z.boolean(), verified: z.boolean().default(false) });

export class BoatApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(`Boat API ${status}: ${message}`);
  }
}

/** Never put credentials in command history. Boat's file API carries stdin. */
export class BoatImageClient {
  constructor(private readonly apiKey: string, readonly signal: AbortSignal) {}
  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    // A failed poll must not discard a running restore. Never replay a write
    // on a network failure: Boat may already have accepted it.
    for (let attempt = 0; ; attempt++) {
      this.signal.throwIfAborted();
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(60_000)]);
      let response: Response;
      try {
        response = await fetch(`https://boat.dev/api/v1${path}`, {
          method, signal,
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        this.signal.throwIfAborted();
        if (method !== "GET" || attempt >= 3 || !(signal.aborted || error instanceof TypeError)) throw error;
        await this.wait();
        continue;
      }
      if (response.status === 404 && method === "GET") return null;
      const result: unknown = await response.json().catch(() => null);
      this.signal.throwIfAborted();
      if (response.ok) {
        // Only a 404 confirms deletion. A truncated poll can arrive after
        // successful headers and must not look like a missing VM or command.
        if (method !== "GET" || result !== null) return result;
        if (attempt >= 3) throw new Error("Boat returned an incomplete response while checking status");
        await this.wait();
        continue;
      }
      if (method !== "GET" || attempt >= 3 || ![429, 502, 503, 504].includes(response.status)) {
        throw new BoatApiError(response.status, `${method} ${path}`);
      }
      await this.wait();
    }
  }
  async wait() {
    this.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.signal.removeEventListener("abort", abort); resolve(); };
      const abort = () => { clearTimeout(timer); this.signal.removeEventListener("abort", abort); reject(this.signal.reason); };
      const timer = setTimeout(done, 3_000);
      this.signal.addEventListener("abort", abort, { once: true });
    });
  }
  async ready(id: string) {
    for (;;) {
      const response = await this.request("GET", `/sandboxes/${encodeURIComponent(id)}`);
      if (response === null) throw new Error(`Boat ${id} disappeared while starting`);
      const { sandbox } = sandboxSchema.parse(response);
      if (["ready", "idle", "running"].includes(sandbox.state)) return;
      if (["error", "archived", "stopped"].includes(sandbox.state)) throw new Error(`Boat ${id} is ${sandbox.state}`);
      await this.wait();
    }
  }
  async runDetached(id: string, command: string, onProgress?: (stdout: string) => void) {
    const path = `/sandboxes/${encodeURIComponent(id)}/commands`;
    const started = z.object({ processId: z.number().int() }).parse(await this.request("POST", path, { command, detached: true }));
    for (;;) {
      const result = await this.request("GET", `${path}/${started.processId}`);
      if (result === null) throw new Error("Boat lost the detached command during startup");
      const status = detachedStatusSchema.parse(result);
      if (!status.running) return status;
      onProgress?.(status.stdout);
      await this.wait();
    }
  }
  async command(id: string, command: string, onProgress?: (stdout: string) => void): Promise<string> {
    const status = await this.runDetached(id, command, onProgress);
    if (status.exitCode !== 0) {
      const reason = status.oomKilled ? "out of memory" : status.signal ?? `exit ${status.exitCode ?? "unknown"}`;
      throw new Error(`Boat command failed (${reason}): ${status.stderr.slice(-2000)}${status.stdout.slice(-2000)}`);
    }
    return status.stdout;
  }
  async upload(id: string, path: string, content: string) {
    await this.request("PUT", `/sandboxes/${encodeURIComponent(id)}/files`, { path, content: Buffer.from(content).toString("base64"), encoding: "base64" });
  }
  async ownedIds(name: string): Promise<string[]> {
    const ids: string[] = [];
    for (const suffix of ["prepare", "verify"]) {
      const exact = `${name}-${suffix}`;
      const result = z.object({ sandboxes: z.array(z.object({ id: z.string(), name: z.string().nullable() })), pageInfo: z.object({ hasMore: z.boolean() }) })
        .parse(await this.request("GET", `/sandboxes?name=${encodeURIComponent(exact)}&limit=200`));
      if (result.pageInfo.hasMore) throw new Error("Boat image cleanup listing is incomplete");
      ids.push(...result.sandboxes.filter(box => box.name === exact).map(box => box.id));
    }
    return ids;
  }
  async remove(id: string) {
    if (await this.request("GET", `/sandboxes/${encodeURIComponent(id)}`) === null) return;
    await this.request("DELETE", `/sandboxes/${encodeURIComponent(id)}`, undefined, { "X-Ascii-Confirm-Delete": id });
    while (await this.request("GET", `/sandboxes/${encodeURIComponent(id)}`) !== null) await this.wait();
  }
}

/** Replay only exact allocations journaled by a prior, interrupted image build. */
export async function cleanupBoatImageBuilds(directory: string, apiKey: string, onLog: (message: string) => void) {
  const files = await readdir(directory).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return []; throw e; });
  for (const file of files.filter(file => file.endsWith(".json"))) {
    try {
      const record = journalSchema.parse(JSON.parse(await readFile(join(directory, file), "utf8")));
      const client = new BoatImageClient(apiKey, AbortSignal.timeout(5 * 60_000));
      for (const id of new Set([...record.ids, ...await client.ownedIds(record.name)])) await client.remove(id);
      if (record.saved && !record.verified) {
        const path = `/saved-snapshots/${encodeURIComponent(record.name)}`;
        if (await client.request("GET", path) !== null) await client.request("DELETE", path);
      }
      // A completed snapshot may already be active. Keep it; the image catalog owns it.
      await rm(join(directory, file));
      onLog(`Cleaned interrupted Boat image allocation ${record.name}`);
    } catch { onLog(`Boat image cleanup retained ${file} for retry`); }
  }
}

export async function registerBoatImage(input: {
  apiKey: string; name: string; pinnedReference: string; registry: SandboxImageRegistryConfig;
  journalDirectory: string; signal?: AbortSignal; onName?: (name: string) => void; onLog?: (message: string) => void;
}): Promise<{ name: string; placement: null }> {
  z.string().min(1).max(512).parse(input.name);
  if (input.registry.platform !== "linux/amd64") throw new Error("Boat managed images require linux/amd64");
  if (!/@sha256:[a-f0-9]{64}$/.test(input.pinnedReference)) throw new Error("Boat images require an immutable registry digest");
  const client = new BoatImageClient(input.apiKey, AbortSignal.any([input.signal ?? new AbortController().signal, AbortSignal.timeout(45 * 60_000)]));
  // Never replace an active saved snapshot before its replacement is verified.
  const baseName = input.name.toLowerCase().replace(/[^a-z0-9-]/gu, "-").replace(/^-+/u, "") || "bb-sandbox";
  const name = journalSchema.shape.name.parse(`${baseName.slice(0, 54)}-${randomUUID().slice(0, 8)}`);
  input.onName?.(name);
  const record = { name, ids: [] as string[], saved: false, verified: false };
  await mkdir(input.journalDirectory, { recursive: true, mode: 0o700 });
  const journal = join(input.journalDirectory, `${name}.json`);
  const persist = async () => {
    await writeFile(journal + ".tmp", JSON.stringify(record), { mode: 0o600 });
    await rename(journal + ".tmp", journal);
  };
  const log = input.onLog ?? (() => {});
  const create = async (from?: string) => {
    const key = `${name}-${from ? "verify" : "prepare"}`;
    const { sandbox } = sandboxSchema.parse(await client.request("POST", "/sandboxes", {
      name: key, type: "default", ttlSeconds: 7200, noEnv: true, ...(from ? { from } : {}),
    }, { "Idempotency-Key": key }));
    record.ids.push(sandbox.id); await persist(); await client.ready(sandbox.id); return sandbox.id;
  };
  const runtime = (script: string) => `sudo docker exec ${BOAT_RUNTIME_CONTAINER} chroot ${BOAT_RUNTIME_ROOT} sh -ec ${shQuote(script)}`;
  let verified = false;
  let primaryError: unknown;
  try {
    // Persist before allocation so an interrupted job has a durable recovery marker.
    await persist();
    log("Preparing a temporary Boat machine from the shared runtime image");
    const source = await create();
    await client.command(source, "sudo systemctl start docker && sudo docker info >/dev/null");
    const config = `/tmp/bb-image-${randomUUID()}`;
    try {
      if (input.registry.username && input.registry.token) {
        const first = input.registry.repository.split("/")[0]!;
        const host = first.includes(".") || first.includes(":") || first === "localhost" ? first : "https://index.docker.io/v1/";
        await client.command(source, `install -d -m 700 ${shQuote(config)}`);
        await client.upload(source, `${config}/config.json`, JSON.stringify({ auths: { [host]: { auth: Buffer.from(`${input.registry.username}:${input.registry.token}`).toString("base64") } } }));
        await client.command(source, `chmod 700 ${shQuote(config)} && chmod 600 ${shQuote(config + "/config.json")}`);
      }
      await client.command(source, `sudo docker --config ${shQuote(config)} pull ${shQuote(input.pinnedReference)}`);
    } finally {
      await client.command(source, `sudo rm -rf ${shQuote(config)}`);
    }
    // Keep the prepared image tagged: Boat retains tagged Docker images in snapshots.
    await client.command(source, `sudo docker tag ${shQuote(input.pinnedReference)} bb-sandbox-runtime:prepared && sudo docker volume create bb-sandbox-root && sudo docker create --name bb-runtime-seed bb-sandbox-runtime:prepared`);
    const copy = `sudo docker export bb-runtime-seed | sudo docker run --rm -i --user 0 --entrypoint tar -v bb-sandbox-root:${BOAT_RUNTIME_ROOT} bb-sandbox-runtime:prepared -xpf - -C ${BOAT_RUNTIME_ROOT}`;
    await client.command(source, `bash -o pipefail -c ${shQuote(copy)} && sudo docker rm -v bb-runtime-seed`);
    // Keep automatic volume migration enabled. The temporary layer cannot
    // back nested Docker's overlay2 driver. Readiness waits for the migration.
    const boot = `mount -t proc proc ${BOAT_RUNTIME_ROOT}/proc; mount --rbind /sys ${BOAT_RUNTIME_ROOT}/sys; mount --rbind /dev ${BOAT_RUNTIME_ROOT}/dev; for file in resolv.conf hosts hostname; do rm -f ${BOAT_RUNTIME_ROOT}/etc/$file; touch ${BOAT_RUNTIME_ROOT}/etc/$file; mount --bind /etc/$file ${BOAT_RUNTIME_ROOT}/etc/$file; done; exec chroot ${BOAT_RUNTIME_ROOT} /bin/sh -c 'exec sleep infinity'`;
    await client.command(source, `sudo docker run -d --name ${BOAT_RUNTIME_CONTAINER} --restart always --user 0 -e IS_SANDBOX=1 --privileged -v bb-sandbox-root:${BOAT_RUNTIME_ROOT} --tmpfs ${BOAT_RUNTIME_ROOT}/run:mode=755 --tmpfs ${BOAT_RUNTIME_ROOT}/tmp:mode=1777 --entrypoint /bin/sh bb-sandbox-runtime:prepared -ec ${shQuote(boot)}`);
    await client.command(source, runtime("test -r /proc/self/stat"));
    const layers = (output: string) => z.array(z.string()).min(1).parse(JSON.parse(output));
    const sourceLayers = layers(await client.command(source, `sudo docker image inspect ${shQuote(input.pinnedReference)} --format '{{json .RootFS.Layers}}'`));
    await client.command(source, runtime(`printf %s ${shQuote(input.pinnedReference)} > /usr/local/share/bb-snapshot-reference`));
    const identityCheck = `test -z "$(find /root/.bb /root/.bb-machines -type f \\( -name auth.json -o -name host-id \\) -print 2>/dev/null)"`;
    await client.command(source, runtime(`command -v bb-host-daemon; command -v bb-sandbox-smoke-test; ${identityCheck}`));
    log("Saving the prepared Boat snapshot");
    record.saved = true; await persist();
    await client.request("POST", "/saved-snapshots", { sandboxId: source, name });
    for (;;) {
      const result = z.object({ snapshot: z.object({ status: z.string() }) }).parse(await client.request("GET", `/saved-snapshots/${encodeURIComponent(name)}`));
      if (result.snapshot.status === "ready") break;
      if (result.snapshot.status === "failed") throw new Error("Boat snapshot capture failed");
      await client.wait();
    }
    log("Restoring a new machine to verify the saved runtime and selected tools");
    const restored = await create(name);
    await client.command(restored, BOAT_START_RUNTIME_COMMAND);
    // A fresh restore must run the same immutable image, without pulling or reinstalling.
    // Boat may recreate the container from a committed image, changing its reference.
    // Its ordered base layers must still be exactly the image pulled by digest.
    const restoredLayers = layers(await client.command(restored, `sudo docker image inspect "$(sudo docker inspect --format '{{.Image}}' ${BOAT_RUNTIME_CONTAINER})" --format '{{json .RootFS.Layers}}'`));
    if (sourceLayers.some((layer, index) => restoredLayers[index] !== layer)) throw new Error("Restored Boat runtime has the wrong image layers");
    const restoredReference = (await client.command(restored, runtime("cat /usr/local/share/bb-snapshot-reference"))).trim();
    if (restoredReference !== input.pinnedReference) throw new Error("Boat did not preserve the prepared container filesystem");
    log(await client.command(restored, runtime(`${identityCheck}; bb-sandbox-smoke-test`)));
    verified = true; record.verified = true; await persist();
    log("Boat snapshot passed restored runtime verification");
  } catch (error) { primaryError = error; }
  // Cleanup gets its own deadline even if preparation timed out. Retain a receipt on failure.
  const cleanup = new BoatImageClient(input.apiKey, AbortSignal.timeout(5 * 60_000));
  const failures: string[] = [];
  let owned = record.ids;
  try { owned = [...new Set([...owned, ...await cleanup.ownedIds(name)])]; } catch { failures.push("allocation lookup"); }
  for (const id of owned) { try { await cleanup.remove(id); } catch { failures.push(id); } }
  if (!verified && record.saved) {
    try {
      const path = `/saved-snapshots/${encodeURIComponent(name)}`;
      if (await cleanup.request("GET", path) !== null) await cleanup.request("DELETE", path);
    } catch { failures.push("snapshot"); }
  }
  if (failures.length === 0) await rm(journal, { force: true });
  else throw new Error(`Boat image cleanup pending (${failures.join(", ")}); recovery receipt retained${primaryError ? "; preparation also failed" : ""}`);
  if (primaryError) throw primaryError;
  if (!verified) throw new Error("Boat image was not verified");
  return { name, placement: null };
}
