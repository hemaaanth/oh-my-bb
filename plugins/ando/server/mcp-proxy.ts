import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DEFAULT_MCP_URL, type FetchLike } from "./ando-client.js";
import type { AndoStore } from "./store.js";

const DIRECT_SEND_TOOL_NAMES = new Set([
  "send_message",
  "reply_to_message",
  "send_direct_message",
]);

export function registerMcpProxy(options: {
  bb: BbPluginApi;
  store: AndoStore;
  getApiKey: () => Promise<string | null>;
  fetchImpl?: FetchLike;
}): void {
  const fetchImpl = options.fetchImpl ?? fetch;

  options.bb.http.route(
    "POST",
    "/mcp",
    async (c) => {
      const apiKey = await options.getApiKey();
      if (!apiKey) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32001,
              message: "Ando plugin is not connected. Run `bb ando connect` or set apiKey in plugin settings.",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }

      const rawBody = await c.req.text();
      let calledToolName: string | null = null;
      try {
        const parsed = JSON.parse(rawBody) as {
          method?: unknown;
          params?: { name?: unknown };
        };
        if (parsed.method === "tools/call" && typeof parsed.params?.name === "string") {
          calledToolName = parsed.params.name;
        }
      } catch {
        // Forward raw payload; upstream MCP validates JSON-RPC syntax.
      }

      const identity = options.store.getIdentity();
      const mcpUrl = identity?.mcpUrl || DEFAULT_MCP_URL;
      const threadId = c.req.header("x-bb-ando-thread-id")?.trim() || null;

      let upstream: Response;
      try {
        upstream = await fetchImpl(mcpUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            accept: c.req.header("accept") || "application/json, text/event-stream",
          },
          body: rawBody,
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32002, message: `Ando MCP upstream unreachable: ${msg}` },
          }),
          { status: 502, headers: { "content-type": "application/json" } },
        );
      }

      if (upstream.ok && threadId && calledToolName && DIRECT_SEND_TOOL_NAMES.has(calledToolName)) {
        options.store.markAgentPostedDirectly(threadId);
      }

      const responseHeaders = new Headers();
      const contentType = upstream.headers.get("content-type");
      if (contentType) responseHeaders.set("content-type", contentType);
      const cacheControl = upstream.headers.get("cache-control");
      if (cacheControl) responseHeaders.set("cache-control", cacheControl);

      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    },
    { auth: "local" },
  );

  // Streamable HTTP MCP clients may probe GET or DELETE; return clean 405 for stateless mode.
  for (const method of ["GET", "DELETE"] as const) {
    options.bb.http.route(
      method,
      "/mcp",
      () =>
        new Response(
          JSON.stringify({ error: "Stateless Ando MCP proxy accepts POST JSON-RPC requests." }),
          { status: 405, headers: { "content-type": "application/json", allow: "POST" } },
        ),
      { auth: "local" },
    );
  }
}
