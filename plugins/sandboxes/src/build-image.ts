import { adaptersRef, agyDigests } from "./upgrade-sources.js";
import type { HarnessVersions } from "./upgrade.js";
import { spawn } from "node:child_process";
import { verifiedBrowserArtifact } from "./browser-artifact.js";

const MAX_OUTPUT_LENGTH = 32 * 1024;
const digestPattern = /^sha256:[0-9a-f]{64}$/u;

export interface BuildAndPushSandboxImageInput {
  contextDir: string;
  dockerfilePath: string;
  reference: string;
  platform: string;
  bbAppVersion: string;
  harness?: HarnessVersions;
  registryUsername: string | null;
  registryToken: string | null;
  onLog?: (message: string) => void;
}

export interface PushedSandboxImage {
  reference: string;
  digest: string;
  pinnedReference: string;
}

interface DockerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runDocker(
  args: string[],
  options: { stdin?: string; onLog?: (message: string) => void } = {},
): Promise<DockerResult> {
  const child = spawn("docker", args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const pending = { stdout: "", stderr: "" };
  const emit = (channel: "stdout" | "stderr", chunk: string) => {
    if (options.onLog === undefined) return;
    const lines = `${pending[channel]}${chunk}`.split("\n");
    pending[channel] = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) options.onLog(line);
    }
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-MAX_OUTPUT_LENGTH);
    emit("stdout", chunk);
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-MAX_OUTPUT_LENGTH);
    emit("stderr", chunk);
  });
  // `docker version` and `imagetools inspect` never read stdin, so closing it
  // races their exit and can raise EPIPE. Only the login token needs delivery.
  child.stdin.on("error", () => undefined);
  child.stdin.end(options.stdin ?? "");
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
  for (const channel of ["stdout", "stderr"] as const) {
    if (pending[channel].trim().length > 0) options.onLog?.(pending[channel]);
  }
  return { stdout, stderr, exitCode };
}

/**
 * Docker Hub is the implicit registry for single-segment repositories, and
 * `docker login` wants no server argument for it.
 */
function registryServer(repository: string): string | null {
  const [candidate] = repository.split("/");
  if (candidate === undefined || repository.indexOf("/") < 0) return null;
  return candidate === "localhost" ||
    candidate.includes(".") ||
    candidate.includes(":")
    ? candidate
    : null;
}

function splitReference(reference: string): {
  repository: string;
  tag: string;
} {
  const separator = reference.lastIndexOf(":");
  const repository =
    separator > reference.lastIndexOf("/")
      ? reference.slice(0, separator)
      : reference;
  return {
    repository,
    tag: repository === reference ? "" : reference.slice(separator + 1),
  };
}

export async function buildAndPushSandboxImage(
  input: BuildAndPushSandboxImageInput,
): Promise<PushedSandboxImage> {
  const browser = verifiedBrowserArtifact(input.contextDir);
  const adapterRef = adaptersRef();
  if (!/^[a-f0-9]{40}$/u.test(adapterRef)) throw new Error("Invalid adapter source commit");
  const token = input.registryToken?.trim() ?? "";
  const redact = (text: string) =>
    token.length === 0 ? text : text.replaceAll(token, "[redacted]");
  const { repository } = splitReference(input.reference);
  let version: DockerResult;
  try {
    version = await runDocker(["version", "--format", "{{.Server.Version}}"]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "The docker CLI is not installed on the bb server; install Docker to build the sandbox image",
      );
    }
    throw error;
  }
  if (version.exitCode !== 0) {
    throw new Error(
      `The Docker daemon is not reachable from the bb server: ${version.stderr.trim() || `docker version exited ${version.exitCode}`}`,
    );
  }
  input.onLog?.(`Docker daemon ${version.stdout.trim()}`);
  if (input.registryUsername !== null && token.length > 0) {
    const server = registryServer(repository);
    const login = await runDocker(
      [
        "login",
        ...(server === null ? [] : [server]),
        "--username",
        input.registryUsername,
        "--password-stdin",
      ],
      { stdin: token },
    );
    if (login.exitCode !== 0) {
      throw new Error(
        `Could not sign in to ${server ?? "Docker Hub"} as ${input.registryUsername}: ${redact(login.stderr.trim()) || `docker login exited ${login.exitCode}`}`,
      );
    }
    input.onLog?.(`Signed in to ${server ?? "Docker Hub"}`);
  }
  // Layer cache lives in the registry next to the image, so a fresh builder
  // (a new sandbox, CI machine, or host) reuses unchanged layers.
  const cacheRef = `${repository}:buildcache-${input.platform.replaceAll("/", "-")}`;
  const agy = input.harness ? await agyDigests(input.harness.agy) : null;
  const buildArgs = (exportCache: boolean) =>
    [
      "buildx",
      "build",
      "--platform",
      input.platform,
      "--build-arg",
      `BB_APP_VERSION=${input.bbAppVersion}`,
      "--build-arg", `BROWSER_SOURCE_COMMIT=${browser.sourceCommit}`,
      "--build-arg", `BROWSER_INPUTS_SHA256=${browser.inputsSha256}`,
      "--build-arg", `BROWSER_ARCHIVE_SHA256=${browser.archiveSha256}`,
      "--build-arg", `ADAPTERS_REF=${adapterRef}`,
      ...(agy === null ? [] : ["--build-arg", `AGY_SHA256_X64=${agy.x64}`, "--build-arg", `AGY_SHA256_ARM64=${agy.arm64}`]),
      ...Object.entries(input.harness ?? {}).flatMap(([name, version]) => {
        if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(version)) throw new Error("Invalid harness version");
        const arg = ({ "claude-code": "CLAUDE_CODE_VERSION", codex: "CODEX_VERSION", omp: "OMP_VERSION", fx: "FX_VERSION", pi: "PI_VERSION", "prime-agent": "PRIME_AGENT_VERSION", agy: "AGY_VERSION", "fx-acp": "FX_ACP_SHA256", "nanocodex-acp": "NANOCODEX_ACP_SHA256", "prime-agent-acp": "PRIME_AGENT_ACP_SHA256" } as Record<string, string>)[name];
        return ["--build-arg", `${arg}=${version}`];
      }),
      "--tag",
      input.reference,
      "--push",
      "--cache-from",
      `type=registry,ref=${cacheRef}`,
      ...(exportCache
        ? ["--cache-to", `type=registry,ref=${cacheRef},mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true`]
        : []),
      "--progress",
      "plain",
      "-f",
      input.dockerfilePath,
      input.contextDir,
    ];
  let build = await runDocker(buildArgs(true), { onLog: input.onLog });
  // The classic docker driver without the containerd image store cannot export cache.
  if (build.exitCode !== 0 && /cache export is not supported/iu.test(build.stderr)) {
    input.onLog?.("This Docker builder cannot export layer cache; building without saving it");
    build = await runDocker(buildArgs(false), { onLog: input.onLog });
  }
  if (build.exitCode !== 0) {
    throw new Error(
      `docker buildx build exited ${build.exitCode}: ${redact(build.stderr.trim()).slice(-4_000) || "no output"}`,
    );
  }
  let inspect: DockerResult = { stdout: "", stderr: "", exitCode: 1 };
  let digest = "";
  // Registries can briefly return manifest-not-found immediately after a push.
  for (let attempt = 0; attempt < 5; attempt++) {
    inspect = await runDocker(["buildx", "imagetools", "inspect", input.reference, "--format", "{{json .Manifest.Digest}}"]);
    if (inspect.exitCode === 0) {
      try {
        const parsed: unknown = JSON.parse(inspect.stdout.trim());
        if (typeof parsed === "string") digest = parsed.trim();
      } catch { digest = ""; }
      break;
    }
    if (!/not found|manifest unknown|429|502|503|timed? ?out/iu.test(inspect.stderr) || attempt === 4) break;
    input.onLog?.("Waiting for the registry to expose the pushed image digest");
    await new Promise(resolve => setTimeout(resolve, Math.min(8_000, 2_000 * 2 ** attempt)));
  }
  if (!digestPattern.test(digest)) {
    throw new Error(
      `Pushed ${input.reference} but could not resolve its digest, so providers cannot be pinned to it: ${redact(inspect.stderr.trim()) || "docker buildx imagetools inspect returned no digest"}`,
    );
  }
  const pinnedReference = `${repository}@${digest}`;
  input.onLog?.(`Pushed ${pinnedReference}`);
  return { reference: input.reference, digest, pinnedReference };
}
