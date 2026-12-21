import { randomBytes, createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { viewerAction, browserViewerHostContract, type ViewerAction } from "./viewer-contract.js";
import { viewerOrigins, type ConnectStatus } from "./viewer-origins.js";

export type RelayViewer = (threadId: string, action: ViewerAction) => Promise<unknown>;

// Grants live in the visible panel only. Never place them in a URL or the chat.
export function registerViewer(bb: BbPluginApi, connect?: ConnectStatus) {
  const client = bb.hosts.experimental_client({ contract: browserViewerHostContract });
  const grants = new Map<string, {
    threadId: string; hostId: string; expires: number; origins: string[];
    readOnly: boolean; relay?: RelayViewer; pending?: Promise<unknown>; writing?: boolean;
  }>();
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  const revoke = async (threadId: string) => {
    for (const [key, grant] of grants) if (grant.threadId === threadId) {
      grants.delete(key);
      // A failed screenshot cannot write. A failed input may already have run.
      if (grant.writing) await grant.pending;
      else await grant.pending?.catch(() => { });
    }
  };
  const issue = async (threadId: string, hostId: string, readOnly: boolean, relay?: RelayViewer) => {
    const origins = await viewerOrigins(bb, connect);
    await revoke(threadId);
    const token = randomBytes(32).toString("base64url"), expires = Date.now() + 15 * 60_000;
    grants.set(hash(token), { threadId, hostId, expires, origins, readOnly, relay });
    return { token, expires };
  };
  bb.onDispose(() => grants.clear());
  bb.http.route("POST", "/viewer-control", async c => {
    c.header("Cache-Control", "no-store");
    const key = hash(c.req.header("x-bb-browser-grant") ?? "");
    const grant = grants.get(key);
    if (!grant || grant.expires <= Date.now() || !grant.origins.includes(c.req.header("origin") ?? "") ||
      c.req.header("content-type") !== "application/json") return c.json({ error: "Viewer expired" }, 403);
    const reader = c.req.raw.body?.getReader(), chunks: Buffer[] = [];
    let size = 0;
    if (reader) for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 32768) { await reader.cancel(); return c.json({ error: "Input too large" }, 413); }
      chunks.push(Buffer.from(value));
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return c.json({ error: "Invalid input" }, 400); }
    const action = viewerAction.safeParse(body);
    if (!action.success) return c.json({ error: "Invalid input" }, 400);
    if (grants.get(key) !== grant || grant.expires <= Date.now() || (grant.readOnly && action.data.type !== "frame"))
      return c.json({ error: "No control of this page" }, 403);
    if (grant.pending) return c.json({ error: "Viewer input busy" }, 409);
    const { threadId, hostId } = grant;
    try {
      grant.writing = action.data.type !== "frame";
      grant.pending = grant.relay ? grant.relay(threadId, action.data) :
        client.call("browserViewerControl", { threadId, action: action.data }, { hostId, timeoutMs: 30_000 }).then(result => {
          if (!result.ok) throw Error("Session unavailable");
          return action.data.type === "frame" ? JSON.parse(result.data) : null;
        });
      const result = await grant.pending;
      if (grants.get(key) !== grant || grant.expires <= Date.now()) return c.json({ error: "Viewer expired" }, 403);
      return c.json(action.data.type === "frame" ? result as object : { ok: true });
    } catch { return c.json({ error: "Page unavailable" }, 503); }
    finally { grant.pending = undefined; grant.writing = false; }
  });
  return { issue, revoke };
}
