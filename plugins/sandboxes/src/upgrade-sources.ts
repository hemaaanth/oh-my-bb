/**
 * The outside world `bb sandbox upgrade` reads and drives: npm and GitHub for
 * the latest harness releases, and
 * the registry for the active image's version labels.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { SandboxImageRegistryConfig } from "./config.js";
import { readRegistryImageLabel } from "./register-image.js";
import {
  harnessNames,
  type CarriedVersions,
  type HarnessName,
  type HarnessVersions,
} from "./upgrade.js";

const run = promisify(execFile);
const GH_TIMEOUT_MS = 60_000;

/** The OCI label each harness version is stamped under (docker/Dockerfile). */
export const harnessImageLabels: Record<HarnessName, string> = {
  "claude-code": "bb.harness.claude-code",
  codex: "bb.harness.codex",
  omp: "bb.harness.omp",
  fx: "bb.harness.fx",
  pi: "bb.harness.pi",
  "prime-agent": "bb.harness.prime-agent",
  agy: "bb.harness.agy",
  "fx-acp": "bb.harness.fx-acp",
  "nanocodex-acp": "bb.harness.nanocodex-acp",
  "prime-agent-acp": "bb.harness.prime-agent-acp",
};

export function adaptersRef(): string {
  const installer = readFileSync(new URL("../docker/install-gateway-harnesses.sh", import.meta.url), "utf8");
  return process.env.BB_SANDBOX_ADAPTERS_REF?.trim() ||
    /ADAPTERS_REF="\$\{ADAPTERS_REF:-(.+)\}"/u.exec(installer)![1]!;
}

async function adapterDigest(name: string): Promise<string> {
  const ref = adaptersRef();
  if (!/^[0-9a-f]{40}$/u.test(ref)) {
    throw new Error("Set the immutable oh-my-bb adapter commit in ADAPTERS_REF before rollout");
  }
  const response = await fetch(`https://raw.githubusercontent.com/hemaaanth/oh-my-bb/${ref}/agents/${name}/${name}.mjs`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Cannot read ${name} at ${ref} (${response.status})`);
  return createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex");
}

async function gh(args: string[]): Promise<string> {
  try {
    const { stdout } = await run("gh", args, {
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const detail =
      error !== null && typeof error === "object" && "stderr" in error
        ? String((error as { stderr: unknown }).stderr).trim()
        : "";
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new Error("The GitHub CLI (gh) is not on the bb server's PATH; install it and run gh auth login");
    }
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed${detail.length > 0 ? `: ${detail}` : ""}`);
  }
}

async function npmLatest(name: string): Promise<string> {
  const response = await fetch(
    `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`,
    { signal: AbortSignal.timeout(30_000) },
  );
  if (!response.ok) throw new Error(`npm has no latest release of ${name} (${response.status})`);
  const body = (await response.json()) as { version?: unknown };
  if (typeof body.version !== "string") throw new Error(`npm returned no version for ${name}`);
  return body.version;
}

async function githubLatest(repository: string): Promise<string> {
  const tag = (await gh(["api", `repos/${repository}/releases/latest`, "--jq", ".tag_name"])).trim();
  if (tag.length === 0) throw new Error(`${repository} has no latest release`);
  return tag.replace(/^v/u, "");
}

export interface AgyDigests { x64: string; arm64: string }

const agyDigestCache = new Map<string, Promise<AgyDigests>>();

/**
 * Google publishes no Antigravity CLI checksum file; GitHub records each
 * release asset's SHA-256. Read it once here, through the signed-in gh, so
 * sandboxes never call the GitHub API (anonymous calls share one 60/hour
 * limit per egress IP). null leaves the installer to read it itself.
 */
export async function agyDigests(version: string): Promise<AgyDigests | null> {
  if (!/^[0-9]+[.][0-9]+[.][0-9]+$/u.test(version)) return null;
  let pending = agyDigestCache.get(version);
  if (!pending) {
    pending = (async () => {
      const out = await gh(["api", `repos/google-antigravity/antigravity-cli/releases/tags/${version}`,
        "--jq", '.assets[] | "\\(.name) \\(.digest)"']);
      const digest = (arch: string) => {
        const line = out.split("\n").find(row => row.startsWith(`agy_cli_linux_${arch}.tar.gz `));
        const match = /sha256:([0-9a-f]{64})$/u.exec(line?.trim() ?? "");
        if (!match) throw new Error(`No Antigravity CLI ${version} digest for ${arch}`);
        return match[1]!;
      };
      return { x64: digest("x64"), arm64: digest("arm64") };
    })();
    agyDigestCache.set(version, pending);
    pending.catch(() => agyDigestCache.delete(version));
  }
  return pending.catch(() => null);
}

export async function latestHarnessVersions(): Promise<HarnessVersions> {
  const [claudeCode, codex, omp, fx, pi, prime, agy, fxAcp, nanocodexAcp, primeAcp] = await Promise.all([
    npmLatest("@anthropic-ai/claude-code"),
    npmLatest("@openai/codex"),
    githubLatest("can1357/oh-my-pi"),
    githubLatest("vercel-labs/fx"),
    npmLatest("@earendil-works/pi-coding-agent"),
    githubLatest("PrimeIntellect-ai/prime-agent"),
    githubLatest("google-antigravity/antigravity-cli"),
    adapterDigest("fx-acp"),
    adapterDigest("nanocodex-acp"),
    adapterDigest("prime-agent-acp"),
  ]);
  return { "claude-code": claudeCode, codex, omp, fx, pi, "prime-agent": prime, agy,
    "fx-acp": fxAcp, "nanocodex-acp": nanocodexAcp, "prime-agent-acp": primeAcp };
}


/** The bb and harness versions an image's labels name, read without pulling. */
export async function readImageVersions(input: {
  registry: SandboxImageRegistryConfig;
  tag: string;
}): Promise<CarriedVersions> {
  const read = (label: string) =>
    readRegistryImageLabel({
      registry: input.registry,
      reference: input.tag,
      label,
      platform: input.registry.platform,
    });
  const [bb, ...harness] = await Promise.all([
    read("bb.app.version"),
    ...harnessNames.map((name) => read(harnessImageLabels[name])),
  ]);
  return {
    bb: bb ?? null,
    harness: Object.fromEntries(
      harnessNames.map((name, index) => [name, harness[index] ?? null]),
    ) as Record<HarnessName, string | null>,
  };
}

/** Startup uses the same pinned versions as the Dockerfile, never moving latest releases. */
let bundledVersions: Promise<HarnessVersions> | undefined;
export function bundledHarnessVersions(): Promise<HarnessVersions> {
  return bundledVersions ??= (async () => {
    const dockerfile = readFileSync(new URL("../docker/Dockerfile", import.meta.url), "utf8");
    const pin = (name: string) => {
      const version = new RegExp(`^ARG ${name}=([^\\s]+)$`, "mu").exec(dockerfile)?.[1];
      if (!version) throw new Error(`Missing sandbox Dockerfile pin ${name}`);
      return version;
    };
    const [fxAcp, nanocodexAcp, primeAcp] = await Promise.all([
      adapterDigest("fx-acp"), adapterDigest("nanocodex-acp"), adapterDigest("prime-agent-acp"),
    ]);
    return {
      "claude-code": pin("CLAUDE_CODE_VERSION"), codex: pin("CODEX_VERSION"),
      omp: pin("OMP_VERSION"), fx: pin("FX_VERSION"), pi: pin("PI_VERSION"),
      "prime-agent": pin("PRIME_AGENT_VERSION"), agy: pin("AGY_VERSION"),
      "fx-acp": fxAcp, "nanocodex-acp": nanocodexAcp, "prime-agent-acp": primeAcp,
    };
  })().catch(error => { bundledVersions = undefined; throw error; });
}
