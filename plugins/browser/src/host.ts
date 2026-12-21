import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
type Stream = ChildProcessByStdio<Writable, Readable, null>;
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { browserHandoffHostContract, browserThreadControl } from "./browser-handoff.js";
import { browserSyncHostContract, provisionBrowser } from "./browser-sync.js";
import { browserViewerHostContract, browserViewerSignals, STREAM_LINE_LIMIT } from "./viewer-contract.js";
import { browserTaskHostContract } from "./fast.js";

function run(threadId: string, argv: string[], signal: AbortSignal, maxBytes: number, input?: string) {
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; data: string; }>();
  const child = spawn("bb-browser", argv, { env: { ...process.env, BB_THREAD_ID: threadId }, stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) });
  child.stdin.on("error", () => { }).end(input);
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; if (output.length > maxBytes) child.kill(); });
  child.once("error", () => resolve({ ok: false, data: "" }));
  child.once("close", code => resolve({ ok: code === 0 && output.length <= maxBytes, data: code === 0 ? output.trim() : "" }));
  return promise;
}
const streams = new Map<string, Stream>();
// Closing stdin ends the stream process. bb-browser then removes its lease.
function stopStream(child: Stream) {
  child.stdin.end();
  setTimeout(() => { if (child.exitCode === null) child.kill(); }, 5000).unref();
}
export default experimental_defineHostEntry({
  contract: { ...browserHandoffHostContract, ...browserSyncHostContract, ...browserViewerHostContract, ...browserTaskHostContract },
  experimental_signals: browserViewerSignals,
  dispose: () => { for (const child of streams.values()) stopStream(child); },
  handlers: {
    browserThreadControl: (input, context) => browserThreadControl(input, context.signal),
    provisionBrowser: (input, context) => provisionBrowser(input.payload, context.signal),
    browserViewTarget: async ({ threadId }, context) => {
      const result = await run(threadId, ["thread", "view-info"], context.signal, 8192);
      if (!result.ok) throw Error("Open the browser first and check the host has an updated bb-browser");
      return JSON.parse(result.data);
    },
    browserViewerControl: ({ threadId, action }, context) => run(threadId, ["thread", "viewer", "--stdin"], context.signal, 8 * 1024 * 1024, JSON.stringify(action)),
    browserViewerStream: ({ threadId, streamId }, context) => {
      if (streams.has(streamId)) throw Error("Stream already open");
      const { promise, resolve } = Promise.withResolvers<{ code: number }>();
      const child = spawn("bb-browser", ["thread", "viewer", "--stream"], { env: { ...process.env, BB_THREAD_ID: threadId }, stdio: ["pipe", "pipe", "ignore"] });
      streams.set(streamId, child);
      child.stdin.on("error", () => { });
      context.signal.addEventListener("abort", () => stopStream(child), { once: true });
      // Send the newest frame only. Results, tab lists and close notices always go.
      let frame: string | undefined, sending = false, buffer = "";
      const emit = (line: string) => context.experimental_emitSignal("viewerStream", { streamId, line });
      const pump = () => {
        if (sending || !frame) return;
        const line = frame; frame = undefined; sending = true;
        emit(line).catch(() => { }).finally(() => { sending = false; pump(); });
      };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        for (let index; (index = buffer.indexOf("\n")) >= 0;) {
          const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
          if (line.length > STREAM_LINE_LIMIT) continue;
          if (line.startsWith('{"type":"frame"')) { frame = line; pump(); }
          else void emit(line).catch(() => { });
        }
        if (buffer.length > STREAM_LINE_LIMIT) { buffer = ""; stopStream(child); }
      });
      child.once("error", () => { streams.delete(streamId); resolve({ code: 1 }); });
      child.once("close", code => { streams.delete(streamId); resolve({ code: code ?? 1 }); });
      return promise;
    },
    browserViewerStreamInput: ({ streamId, lines }) => {
      const child = streams.get(streamId);
      if (!child || child.stdin.writableEnded) return { ok: false };
      child.stdin.write(lines.join("\n") + "\n");
      return { ok: true };
    },
    browserTaskStep: (input, context) => run(input.threadId, input.action.operation === "observe" ? ["observe"] : ["act", JSON.stringify(input.action)], context.signal, 128 * 1024),
  },
});
