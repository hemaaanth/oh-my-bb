import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { pipeline, Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWorkerLease,
} from "@get-bb/plugin-sdk/host";
import { hostContract } from "./host-contract.js";
import { effectivePort, isLoopbackHost } from "./lib/host-names.js";

const MIB = 1024 * 1024;
export const MAX_RESPONSE_BYTES = 32 * MIB;
export const RESPONSE_CHUNK_BYTES = 4 * MIB;
const CHUNK_TTL_MS = 30_000;
const MAX_PENDING_BYTES = 200 * MIB;
const MAX_BUDGET_WAITERS = 256;

interface PendingResponse {
  body: Buffer;
  offset: number;
  expiresAt: number;
  timer: NodeJS.Timeout | undefined;
  lease: ExperimentalHostWorkerLease;
}

let pendingBytes = 0;
let activeReservedBytes = 0;
const budgetWaiters = new Set<() => void>();
const pendingResponses = new Map<string, PendingResponse>();

export function chunkResponseBody(
  body: Buffer,
  offset: number,
): { bodyBase64: string; nextOffset: number | null } {
  const end = Math.min(offset + RESPONSE_CHUNK_BYTES, body.length);
  return {
    bodyBase64: body.subarray(offset, end).toString("base64"),
    nextOffset: end < body.length ? end : null,
  };
}

function deletePendingResponse(token: string): boolean {
  const pending = pendingResponses.get(token);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingBytes -= pending.body.length;
  void pending.lease.dispose().catch(() => undefined);
  pendingResponses.delete(token);
  wakeBudgetWaiters();
  return true;
}

function wakeBudgetWaiters(): void {
  for (const wake of budgetWaiters) wake();
  budgetWaiters.clear();
}

function releaseActiveReservation(bytes: number): void {
  activeReservedBytes -= bytes;
  wakeBudgetWaiters();
}

async function acquireActiveReservation(
  bytes: number,
  signal: AbortSignal,
): Promise<void> {
  while (activeReservedBytes + pendingBytes + bytes > MAX_PENDING_BYTES) {
    if (signal.aborted) throw signal.reason;
    if (budgetWaiters.size >= MAX_BUDGET_WAITERS) {
      throw new Error("Shared preview host is busy; retry the request.");
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const wake = () => resolve();
    const abort = () => {
      budgetWaiters.delete(wake);
      reject(signal.reason);
    };
    budgetWaiters.add(wake);
    signal.addEventListener("abort", abort, { once: true });
    try {
      await promise;
    } finally {
      budgetWaiters.delete(wake);
      signal.removeEventListener("abort", abort);
    }
  }
  if (signal.aborted) throw signal.reason;
  activeReservedBytes += bytes;
}

export function responseReservationBytes(response: { headers: Headers }): number {
  const rawLength = response.headers.get("content-length");
  if (rawLength === null) return MAX_RESPONSE_BYTES;
  const declaredLength = Number(rawLength);
  return Number.isFinite(declaredLength) && declaredLength >= 0
    ? Math.min(declaredLength, MAX_RESPONSE_BYTES)
    : MAX_RESPONSE_BYTES;
}

function armPendingExpiry(token: string, pending: PendingResponse): void {
  clearTimeout(pending.timer);
  pending.expiresAt = Date.now() + CHUNK_TTL_MS;
  pending.timer = setTimeout(() => deletePendingResponse(token), CHUNK_TTL_MS);
  pending.timer.unref?.();
}

function prunePendingResponses(now = Date.now()): void {
  for (const [token, pending] of pendingResponses) {
    if (pending.expiresAt <= now) deletePendingResponse(token);
  }
}

function storePendingResponse(
  body: Buffer,
  offset: number,
  lease: ExperimentalHostWorkerLease,
): string {
  prunePendingResponses();
  const token = randomUUID();
  const pending: PendingResponse = {
    body,
    offset,
    expiresAt: 0,
    timer: undefined,
    lease,
  };
  pendingBytes += body.length;
  pendingResponses.set(token, pending);
  armPendingExpiry(token, pending);
  return token;
}

function responseLimitMessage(maxBytes: number, actualBytes?: number): string {
  const limitMiB = Math.round(maxBytes / MIB);
  if (actualBytes === undefined) {
    return `Shared preview response exceeded the ${limitMiB} MiB limit.`;
  }
  const actualMiB = Math.ceil((actualBytes / MIB) * 10) / 10;
  return `Shared preview response is ${actualMiB} MiB; the limit is ${limitMiB} MiB.`;
}

export async function readResponseBody(
  response: { body: ReadableStream<Uint8Array> | null },
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, totalBytes);
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error(responseLimitMessage(maxBytes));
    }
    chunks.push(Buffer.from(value));
  }
}

/** Resolves a host name to every address, like `dns.lookup` with `all`. */
export type PreviewResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: PreviewResolver = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

export interface PreviewResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

export const REFUSED_CONNECT_MESSAGE =
  "A shared preview cannot connect to BB's own port on this machine.";

function decoderFor(encoding: string | null) {
  switch (encoding?.trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return createGunzip();
    case "deflate":
      return createInflate();
    case "br":
      return createBrotliDecompress();
    default:
      return null;
  }
}

/**
 * Sends one preview GET. The socket connects only to the addresses checked
 * in its own lookup, so a DNS change after any earlier check cannot reach a
 * loopback or unspecified address on a refused port (BB's port).
 */
export function requestPreview(
  target: URL,
  options: {
    signal: AbortSignal;
    refusedPorts: readonly number[];
    resolve?: PreviewResolver;
  },
): Promise<PreviewResponse> {
  const port = Number(effectivePort(target));
  const guarded = options.refusedPorts.includes(port);
  // IP literals and listed local names never reach the lookup below.
  if (guarded && isLoopbackHost(target.hostname)) {
    return Promise.reject(new Error(REFUSED_CONNECT_MESSAGE));
  }
  const resolve = options.resolve ?? systemResolver;
  const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
    resolve(hostname).then(
      (resolved) => {
        const family = lookupOptions.family === 4 || lookupOptions.family === 6
          ? lookupOptions.family
          : 0;
        const addresses = family
          ? resolved.filter((entry) => entry.family === family)
          : resolved;
        if (addresses.length === 0) {
          callback(Object.assign(new Error(`Could not resolve ${hostname}.`), { code: "ENOTFOUND" }), "", 0);
          return;
        }
        if (guarded && resolved.some((entry) => isLoopbackHost(entry.address))) {
          callback(new Error(REFUSED_CONNECT_MESSAGE), "", 0);
          return;
        }
        if (lookupOptions.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, "", 0),
    );
  };
  const client = target.protocol === "https:" ? https : http;
  return new Promise((resolvePromise, reject) => {
    const request = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ""),
        port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: { accept: "*/*", "accept-encoding": "gzip, deflate, br" },
        agent: false,
        lookup,
        signal: options.signal,
      },
      (response) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else {
            headers.set(name, value);
          }
        }
        let stream: Readable = response;
        const empty = response.statusCode === 204 || response.statusCode === 304 ||
          headers.get("content-length") === "0";
        const decoder = empty ? null : decoderFor(headers.get("content-encoding"));
        if (decoder) {
          // Errors reach the reader through the decoder stream.
          stream = pipeline(response, decoder, () => undefined);
          headers.delete("content-encoding");
          headers.delete("content-length");
        }
        resolvePromise({
          status: response.statusCode ?? 502,
          headers,
          body: Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>,
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async fetch(input, context) {
      const target = new URL(input.url);
      if ((target.protocol !== "http:" && target.protocol !== "https:") || target.username || target.password) {
        throw new Error("Shared previews support only HTTP and HTTPS targets.");
      }
      const signal = AbortSignal.any([
        context.signal,
        context.lifecycle.signal,
        AbortSignal.timeout(15_000),
      ]);
      // Redirects come back to the plugin server, which checks each hop.
      const response = await requestPreview(target, {
        signal,
        refusedPorts: input.refusedPorts,
      });
      const declaredLength = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > MAX_RESPONSE_BYTES
      ) {
        await response.body?.cancel();
        throw new Error(
          responseLimitMessage(MAX_RESPONSE_BYTES, declaredLength),
        );
      }
      const reservedBytes = responseReservationBytes(response);
      try {
        await acquireActiveReservation(reservedBytes, signal);
      } catch (error) {
        await response.body?.cancel();
        throw error;
      }
      try {
        const body = await readResponseBody(response);
        const firstChunk = chunkResponseBody(body, 0);
        return {
          status: response.status,
          contentType:
            response.headers.get("content-type") ?? "application/octet-stream",
          location: response.headers.get("location"),
          bodyBase64: firstChunk.bodyBase64,
          continuationToken:
            firstChunk.nextOffset === null
              ? null
              : storePendingResponse(
                  body,
                  firstChunk.nextOffset,
                  context.experimental_retainWorker(),
                ),
        };
      } finally {
        releaseActiveReservation(reservedBytes);
      }
    },
    async fetchChunk({ continuationToken }) {
      prunePendingResponses();
      const pending = pendingResponses.get(continuationToken);
      if (!pending) {
        throw new Error("Shared preview response continuation expired.");
      }
      const chunk = chunkResponseBody(pending.body, pending.offset);
      if (chunk.nextOffset === null) {
        deletePendingResponse(continuationToken);
      } else {
        pending.offset = chunk.nextOffset;
        armPendingExpiry(continuationToken, pending);
      }
      return {
        bodyBase64: chunk.bodyBase64,
        continuationToken:
          chunk.nextOffset === null ? null : continuationToken,
      };
    },
    async discardResponse({ continuationToken }) {
      return { discarded: deletePendingResponse(continuationToken) };
    },
  },
  dispose() {
    for (const token of pendingResponses.keys()) deletePendingResponse(token);
    wakeBudgetWaiters();
  },
});
