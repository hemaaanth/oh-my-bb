import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  REFUSED_CONNECT_MESSAGE,
  RESPONSE_CHUNK_BYTES,
  type PreviewResolver,
  chunkResponseBody,
  readResponseBody,
  requestPreview,
} from "./host.js";

describe("shared preview host responses", () => {
  it("chunks large assets below the host RPC output ceiling", () => {
    const body = Buffer.alloc(13 * 1024 * 1024, 0x61);
    const chunks: Buffer[] = [];
    let offset: number | null = 0;

    while (offset !== null) {
      const encoded = chunkResponseBody(body, offset);
      expect(Buffer.byteLength(encoded.bodyBase64, "utf8")).toBeLessThan(
        8 * 1024 * 1024,
      );
      chunks.push(Buffer.from(encoded.bodyBase64, "base64"));
      offset = encoded.nextOffset;
    }

    expect(RESPONSE_CHUNK_BYTES).toBeLessThan(body.length);
    expect(Buffer.compare(Buffer.concat(chunks), body)).toBe(0);
  });

  it("cancels an unbounded response once it exceeds the configured limit", async () => {
    let pulls = 0;
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );

    await expect(
      readResponseBody(response, 2 * 1024 * 1024),
    ).rejects.toThrow("exceeded the 2 MiB limit");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(4);
  });
});

describe("shared preview host connect check", () => {
  let server: Server | null = null;
  const seen: IncomingHttpHeaders[] = [];

  afterEach(async () => {
    seen.length = 0;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  // A local server that stands in for BB on this machine.
  async function listen(gzip = false): Promise<number> {
    server = createServer((request, response) => {
      seen.push(request.headers);
      const body = Buffer.from("bb private page");
      if (gzip) {
        response.setHeader("content-encoding", "gzip");
        response.end(gzipSync(body));
      } else {
        response.end(body);
      }
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return (server.address() as { port: number }).port;
  }
  const resolveTo = (...addresses: Array<[string, number]>): PreviewResolver & { names: string[] } => {
    const names: string[] = [];
    return Object.assign(async (hostname: string) => {
      names.push(hostname);
      return addresses.map(([address, family]) => ({ address, family }));
    }, { names });
  };
  const signal = () => AbortSignal.timeout(5_000);

  it("refuses a name that resolves to loopback on a refused port, after any earlier check", async () => {
    const port = await listen();
    for (const addresses of [
      [["127.0.0.1", 4]],
      [["::1", 6], ["127.0.0.1", 4]],
      [["192.0.2.10", 4], ["127.0.0.1", 4]],
      [["::ffff:127.0.0.1", 6]],
      [["0.0.0.0", 4]],
    ] as Array<Array<[string, number]>>) {
      const resolve = resolveTo(...addresses);
      await expect(requestPreview(new URL(`http://bb-rebind.example.test:${port}/`), {
        signal: signal(), refusedPorts: [port], resolve,
      })).rejects.toThrow(REFUSED_CONNECT_MESSAGE);
      expect(resolve.names).toEqual(["bb-rebind.example.test"]);
    }
    expect(seen).toEqual([]);
  });

  it("refuses loopback literals and local names on a refused port without a lookup", async () => {
    const port = await listen();
    for (const host of [
      "127.0.0.1", "[::1]", "0.0.0.0", "localhost", "localhost..", "localhost6", "ip6-loopback",
      "[::ffff:0:7f00:1]", "[64:ff9b:1::7f00:1]", "app.localhost.",
    ]) {
      const resolve = resolveTo(["127.0.0.1", 4]);
      await expect(requestPreview(new URL(`http://${host}:${port}/`), {
        signal: signal(), refusedPorts: [port], resolve,
      }), host).rejects.toThrow(REFUSED_CONNECT_MESSAGE);
      expect(resolve.names, host).toEqual([]);
    }
    expect(seen).toEqual([]);
  });

  it("connects to the checked address on other ports and keeps the Host name", async () => {
    const port = await listen(true);
    const resolve = resolveTo(["127.0.0.1", 4]);
    const response = await requestPreview(new URL(`http://preview.example.test:${port}/page?q=1`), {
      signal: signal(), refusedPorts: [port + 1], resolve,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect((await readResponseBody(response)).toString("utf8")).toBe("bb private page");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.host).toBe(`preview.example.test:${port}`);
  });
});
