import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type { AndoIdentity, AndoStatusResponse } from "../contract.js";
import {
  callMcpTool,
  DEFAULT_API_BASE_URL,
  DEFAULT_MCP_URL,
  listMcpTools,
  openDirectConversation,
  parseRedemptionPayload,
  postMessage,
  preflightNetwork,
  redeemInvite,
  verifyAndoIdentity,
} from "./ando-client.js";
import type { AndoBridge } from "./bridge.js";
import { computeScopeKey } from "./bridge.js";
import type { AndoRealtimeRunner } from "./realtime.js";
import type { AndoStore } from "./store.js";

export interface AndoCliDeps {
  bb: BbPluginApi;
  store: AndoStore;
  bridge: AndoBridge;
  realtime: AndoRealtimeRunner;
  getApiKey: () => Promise<string | null>;
  saveApiKey: (apiKey: string | null) => Promise<void>;
  getStatus: () => Promise<AndoStatusResponse>;
  onStateChange: () => void;
}

export function registerAndoCli(deps: AndoCliDeps): void {
  deps.bb.cli.register(
    defineCli({
      name: "ando",
      summary: "Connect and operate BB as a native Ando external agent",
      commands: {
        status: cliCommand({
          summary: "Show Ando identity, realtime state, security defaults, and queue/outbox counts",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const status = await deps.getStatus();
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(status, null, 2) };
            }
            const p = status.preferences;
            const lines = [
              `Connected: ${status.hasApiKey ? "yes" : "no"}`,
              status.identity
                ? `Agent: ${status.identity.displayName} (${status.identity.agentMembershipId})`
                : "Agent: not connected",
              status.identity
                ? `Workspace: ${status.identity.workspaceName ?? status.identity.workspaceId}`
                : null,
              `Realtime: ${status.realtime.state}${status.realtime.effectiveWakePolicy ? ` (${status.realtime.effectiveWakePolicy})` : ""}`,
              status.realtime.lastError ? `Last error: ${status.realtime.lastError}` : null,
              `Policy: owner=${p.ownerPolicy}, others=${p.othersPolicy}, env=${p.defaultEnvironmentMode} (${p.defaultSandboxProviderId}), permission=${p.permissionMode ?? "default"}`,
              `Replies: DM=${p.dmReplyMode}, channels=${p.channelReplyMode}`,
              `Queue: ${status.counts.pendingQueue} pending | Outbox: ${status.counts.pendingOutbox} drafts | Runs: ${status.counts.managedLinks} managed, ${status.counts.attachedLinks} attached`,
            ].filter(Boolean);
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        connect: cliCommand({
          summary: "Redeem a one-time Ando invite or import a saved redemption response into BB's secret store",
          options: {
            passcode: {
              type: "string",
              stdin: true,
              aliases: ["invite", "url"],
              description: "One-time Ando passcode or invite URL (use --passcode-stdin to read privately from stdin)",
            },
            credential: {
              type: "string",
              stdin: true,
              description: "Already-redeemed Ando JSON response (use --credential-stdin to import without redeeming again)",
            },
            name: {
              type: "string",
              description: "Agent display name for a new agent (omit when reconnecting an existing agent)",
            },
            harness: {
              type: "string",
              default: "custom",
              description: "Ando harness label (defaults to custom)",
            },
            "skip-preflight": {
              type: "boolean",
              description: "Skip the pre-redemption MCP reachability check",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON (never includes api_key)" },
          },
          async run({ options }) {
            if (!options.passcode && !options.credential) {
              throw new PluginCliError("Provide either --passcode/--passcode-stdin or --credential-stdin.", {
                code: "missing_input",
                hint: 'Example: printf "%s" "<passcode>" | bb ando connect --passcode-stdin --name "Hemanth BB"',
              });
            }

            if (!options["skip-preflight"]) {
              const pre = await preflightNetwork();
              if (!pre.ok) {
                throw new PluginCliError(pre.error ?? "Ando network preflight failed.", {
                  code: "preflight_failed",
                  hint: "Verify outbound HTTPS access to agents.ando.so and mcp.ando.so before redeeming.",
                });
              }
            }

            let redeemed;
            if (options.credential) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(options.credential);
              } catch {
                throw new PluginCliError("Credential input is not valid JSON.", {
                  code: "invalid_credential_json",
                });
              }
              redeemed = parseRedemptionPayload(parsed);
            } else {
              redeemed = await redeemInvite({
                passcodeOrUrl: options.passcode!,
                name: options.name,
                harness: options.harness,
              });
            }

            await deps.saveApiKey(redeemed.apiKey);
            deps.store.clearRealtimeCursor();
            deps.store.saveIdentity(redeemed.identity);

            let verified = false;
            let verificationDetail: string | null = null;
            let identity: AndoIdentity = redeemed.identity;
            try {
              const check = await verifyAndoIdentity({
                apiKey: redeemed.apiKey,
                mcpUrl: redeemed.identity.mcpUrl,
                expected: {
                  workspaceId: redeemed.identity.workspaceId,
                  agentMembershipId: redeemed.identity.agentMembershipId,
                },
              });
              verified = check.ok;
              verificationDetail = check.detail;
              if (check.ok) {
                identity = {
                  ...redeemed.identity,
                  verifiedAt: new Date().toISOString(),
                  displayName: check.displayName ?? redeemed.identity.displayName,
                  workspaceName: check.workspaceName ?? redeemed.identity.workspaceName,
                };
                deps.store.saveIdentity(identity);
              }
            } catch (err) {
              verificationDetail = err instanceof Error ? err.message : String(err);
            }

            deps.realtime.triggerReconnect({ resetCursor: true });
            deps.onStateChange();

            const out = { redeemed: true, verified, verificationDetail, identity };
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(out, null, 2) };
            }
            const lines = [
              `Connected to Ando as "${identity.displayName}" (${identity.agentMembershipId}).`,
              `Workspace: ${identity.workspaceName ?? identity.workspaceId}`,
              `Access verified: ${verified ? "yes" : `no (${verificationDetail ?? "check failed"})`}`,
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),

        test: cliCommand({
          summary: "Verify Ando credentials via MCP, check realtime status, and inspect pending inbox",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }, ctx) {
            const apiKey = await deps.getApiKey();
            if (!apiKey) {
              throw new PluginCliError("Ando API key is not configured.", {
                code: "not_configured",
                hint: 'Run `bb ando connect --passcode-stdin --name "Your Agent"` first.',
              });
            }
            const stored = deps.store.getIdentity();
            const mcpUrl = stored?.mcpUrl || DEFAULT_MCP_URL;
            const check = await verifyAndoIdentity({
              apiKey,
              mcpUrl,
              expected: stored
                ? { workspaceId: stored.workspaceId, agentMembershipId: stored.agentMembershipId }
                : null,
              signal: ctx.signal,
            });
            if (check.ok && stored) {
              deps.store.saveIdentity({
                ...stored,
                verifiedAt: new Date().toISOString(),
                displayName: check.displayName ?? stored.displayName,
                workspaceName: check.workspaceName ?? stored.workspaceName,
              });
            }
            let inboxCount: number | null = null;
            try {
              const inbox = await callMcpTool({
                apiKey,
                mcpUrl,
                name: "get_agent_inbox",
                arguments: {},
                signal: ctx.signal,
              });
              if (!inbox.isError && inbox.parsed && typeof inbox.parsed === "object") {
                const rec = inbox.parsed as Record<string, unknown>;
                if (Array.isArray(rec.items)) inboxCount = rec.items.length;
              }
            } catch {
              // Optional
            }
            const realtime = deps.realtime.getStatus();
            const result = {
              ok: check.ok,
              toolUsed: check.toolUsed,
              detail: check.detail,
              identity: check.data,
              realtime,
              inboxCount,
            };
            if (options.json) {
              return { exitCode: check.ok ? 0 : 1, stdout: JSON.stringify(result, null, 2) };
            }
            return {
              exitCode: check.ok ? 0 : 1,
              stdout: [
                `MCP auth (${check.toolUsed}): ${check.ok ? "OK" : `FAILED (${check.detail ?? "error"})`}`,
                `Agent: ${check.displayName ?? stored?.displayName ?? "unknown"} (${check.agentMembershipId ?? stored?.agentMembershipId ?? "unknown"})`,
                `Workspace: ${check.workspaceName ?? stored?.workspaceName ?? check.workspaceId ?? "unknown"}`,
                `Realtime: ${realtime.state}${realtime.effectiveWakePolicy ? ` (${realtime.effectiveWakePolicy})` : ""}`,
                `Pending inbox items: ${inboxCount === null ? "unknown" : inboxCount}`,
              ].join("\n"),
            };
          },
        }),

        queue: cliCommand({
          summary: "List incoming Ando requests waiting in the Approval Queue",
          options: {
            all: { type: "boolean", description: "Include resolved items" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const items = deps.store.listApprovalQueue({
              status: options.all ? "all" : "pending",
              limit: 50,
            });
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ items }, null, 2) };
            }
            if (items.length === 0) {
              return { exitCode: 0, stdout: "Approval Queue is empty." };
            }
            return {
              exitCode: 0,
              stdout: items
                .map(
                  (i) =>
                    `[${i.status}] ${i.id} · ${i.authorName ?? i.authorId ?? "unknown"} in ${i.conversationName ?? i.conversationId}: ${i.content.slice(0, 80)} (${i.reason})`,
                )
                .join("\n"),
            };
          },
        }),

        approve: cliCommand({
          summary: "Approve a queued Ando request with an optional owner addendum",
          positionals: [{ name: "id", description: "Approval queue item ID", required: true }],
          options: {
            addendum: { type: "string", aliases: ["comment", "note"], description: "Optional owner instructions added to the approved prompt" },
            project: { type: "string", description: "Optional BB project ID override" },
            sandbox: { type: "string", description: "Optional Sandbox provider ID override" },
            permission: { type: "string", description: "Optional permissionMode override" },
            promote: { type: "boolean", description: "Show the spawned thread in the main sidebar" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ positionals, options }) {
            const result = await deps.bridge.approveQueueItem({
              id: positionals.id,
              addendum: options.addendum,
              projectId: options.project ?? null,
              sandboxProviderId: options.sandbox ?? null,
              permissionMode: options.permission ?? null,
              promoteToSidebar: Boolean(options.promote),
            });
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify(result, null, 2)
                : `Approved ${result.item.id} -> BB thread ${result.bbThreadId}.`,
            };
          },
        }),

        outbox: cliCommand({
          summary: "List or send drafted Ando replies in the Outbox",
          options: {
            send: { type: "string", description: "Send a specific Outbox draft ID immediately" },
            discard: { type: "string", description: "Discard a specific Outbox draft ID" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            if (options.send) {
              const sent = await deps.bridge.sendOutboxDraft(options.send);
              return {
                exitCode: 0,
                stdout: options.json
                  ? JSON.stringify(sent, null, 2)
                  : `Posted Outbox draft ${sent.id} (${sent.sentMessageId ?? "ok"}).`,
              };
            }
            if (options.discard) {
              const discarded = deps.store.markOutboxStatus({
                id: options.discard,
                status: "discarded",
              });
              deps.onStateChange();
              return {
                exitCode: 0,
                stdout: options.json
                  ? JSON.stringify(discarded, null, 2)
                  : `Discarded Outbox draft ${options.discard}.`,
              };
            }
            const drafts = deps.store.listOutbox({ status: "draft", limit: 50 });
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ drafts }, null, 2) };
            }
            if (drafts.length === 0) {
              return { exitCode: 0, stdout: "No pending Outbox drafts." };
            }
            return {
              exitCode: 0,
              stdout: drafts
                .map((d) => `${d.id} -> ${d.conversationName ?? d.conversationId}: ${d.draftText.slice(0, 90)}`)
                .join("\n"),
            };
          },
        }),

        attach: cliCommand({
          summary: "Manually associate an existing BB thread with an Ando conversation (keeps the thread's own environment)",
          options: {
            thread: { type: "string", required: true, description: "Existing BB thread ID" },
            conversation: { type: "string", required: true, description: "Ando conversation ID" },
            name: { type: "string", description: "Optional display name for the Ando conversation" },
            "thread-root": { type: "string", description: "Optional Ando thread root message ID" },
            "sync-mode": {
              type: "enum",
              values: ["manual-pull", "outbox-draft", "auto-reply"],
              default: "manual-pull",
              description: "Sync policy (defaults to manual-pull so channel chatter never hijacks your thread)",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const scopeKey = computeScopeKey(options.conversation, options["thread-root"] ?? null);
            const link = deps.store.upsertLink({
              scopeKey,
              conversationId: options.conversation,
              threadRootMessageId: options["thread-root"] ?? null,
              conversationName: options.name ?? null,
              bbThreadId: options.thread,
              lastAndoMessageId: null,
              linkMode: "attached",
              syncMode: options["sync-mode"],
            });
            deps.onStateChange();
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify({ link }, null, 2)
                : `Attached BB thread ${link.bbThreadId} to Ando ${link.conversationName ?? link.conversationId} (${link.syncMode}).`,
            };
          },
        }),

        prefs: cliCommand({
          summary: "Show or update Ando security, sandbox, and integration preferences",
          options: {
            "owner-policy": { type: "enum", values: ["auto-sandbox", "queue"], description: "Policy for your own Ando messages" },
            "others-policy": { type: "enum", values: ["queue", "ignore", "auto-sandbox"], description: "Policy for teammates" },
            "env-mode": { type: "enum", values: ["sandbox", "project-default"], description: "Default environment mode" },
            sandbox: { type: "string", description: "Preferred sandbox provider id (or auto)" },
            permission: { type: "enum", values: ["auto", "accept-edits", "full"], description: "Default permissionMode" },
            "projects-integration": { type: "enum", values: ["on", "off"], description: "Enable/disable optional Projects integration" },
            "push-integration": { type: "enum", values: ["on", "off"], description: "Enable/disable optional Push Notifications integration" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const current = deps.store.getPreferences();
            const patch: Record<string, unknown> = {};
            if (options["owner-policy"]) patch.ownerPolicy = options["owner-policy"];
            if (options["others-policy"]) patch.othersPolicy = options["others-policy"];
            if (options["env-mode"]) patch.defaultEnvironmentMode = options["env-mode"];
            if (options.sandbox) patch.defaultSandboxProviderId = options.sandbox;
            if (options.permission) patch.permissionMode = options.permission;
            if (options["projects-integration"] || options["push-integration"]) {
              patch.integrations = {
                ...current.integrations,
                ...(options["projects-integration"]
                  ? { projects: options["projects-integration"] === "on" }
                  : {}),
                ...(options["push-integration"]
                  ? { pushNotifications: options["push-integration"] === "on" }
                  : {}),
              };
            }
            const next =
              Object.keys(patch).length > 0 ? deps.store.savePreferences(patch) : current;
            if (Object.keys(patch).length > 0) deps.onStateChange();
            return {
              exitCode: 0,
              stdout: JSON.stringify(next, null, 2),
            };
          },
        }),

        inbox: cliCommand({
          summary: "Fetch pending items from the Ando agent inbox",
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run({ options }, ctx) {
            const { apiKey, mcpUrl } = await requireAuth(deps);
            const res = await callMcpTool({
              apiKey,
              mcpUrl,
              name: "get_agent_inbox",
              arguments: {},
              signal: ctx.signal,
            });
            return {
              exitCode: res.isError ? 1 : 0,
              stdout:
                options.json || typeof res.parsed !== "string"
                  ? JSON.stringify(res.parsed, null, 2)
                  : res.parsed,
            };
          },
        }),

        chats: cliCommand({
          summary: "List accessible Ando chats and channels",
          options: {
            query: { type: "string", aliases: ["q"], description: "Optional search query" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }, ctx) {
            const { apiKey, mcpUrl } = await requireAuth(deps);
            let res = await callMcpTool({
              apiKey,
              mcpUrl,
              name: "list_chats",
              arguments: { request: { kind: "list", ...(options.query ? { q: options.query } : {}) } },
              signal: ctx.signal,
            });
            if (res.isError) {
              res = await callMcpTool({
                apiKey,
                mcpUrl,
                name: "list_chats",
                arguments: options.query ? { q: options.query } : {},
                signal: ctx.signal,
              });
            }
            return {
              exitCode: res.isError ? 1 : 0,
              stdout:
                options.json || typeof res.parsed !== "string"
                  ? JSON.stringify(res.parsed, null, 2)
                  : res.parsed,
            };
          },
        }),

        send: cliCommand({
          summary: "Send a message to an Ando conversation or thread",
          options: {
            conversation: { type: "string", required: true, aliases: ["chat", "c"], description: "Target Ando conversation ID" },
            message: { type: "string", required: true, aliases: ["text", "m"], description: "Markdown message content" },
            "thread-root": { type: "string", aliases: ["reply-to"], description: "Optional thread root message ID" },
            "idempotency-key": { type: "string", description: "Optional stable Idempotency-Key" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }, ctx) {
            const { apiKey, apiBaseUrl } = await requireAuth(deps);
            const posted = await postMessage({
              apiKey,
              apiBaseUrl,
              conversationId: options.conversation,
              markdownContent: options.message,
              threadRootId: options["thread-root"] ?? null,
              idempotencyKey: options["idempotency-key"],
              signal: ctx.signal,
            });
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify(posted, null, 2)
                : `Sent message ${posted.messageId ?? "(ok)"} to ${options.conversation}.`,
            };
          },
        }),

        dm: cliCommand({
          summary: "Open or reuse a DM with an Ando member and send a message",
          options: {
            member: { type: "string", required: true, aliases: ["to"], description: "Target Ando workspace membership ID" },
            message: { type: "string", required: true, aliases: ["text", "m"], description: "Markdown message content" },
            "idempotency-key": { type: "string", description: "Optional stable Idempotency-Key" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }, ctx) {
            const { apiKey, apiBaseUrl } = await requireAuth(deps);
            const dm = await openDirectConversation({
              apiKey,
              apiBaseUrl,
              memberIds: [options.member],
              signal: ctx.signal,
            });
            const posted = await postMessage({
              apiKey,
              apiBaseUrl,
              conversationId: dm.conversationId,
              markdownContent: options.message,
              idempotencyKey: options["idempotency-key"],
              signal: ctx.signal,
            });
            const result = { conversationId: dm.conversationId, messageId: posted.messageId, raw: posted.raw };
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify(result, null, 2)
                : `Sent DM ${posted.messageId ?? "(ok)"} in conversation ${dm.conversationId}.`,
            };
          },
        }),

        "mcp-tools": cliCommand({
          summary: "List live Ando MCP tools offered by this connection",
          options: {
            query: { type: "string", aliases: ["q"], description: "Filter tool names/descriptions" },
            schemas: { type: "boolean", description: "Include full JSON input schemas" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }, ctx) {
            const { apiKey, mcpUrl } = await requireAuth(deps);
            const tools = await listMcpTools({ apiKey, mcpUrl, signal: ctx.signal });
            const q = options.query?.trim().toLowerCase() ?? "";
            const filtered = q
              ? tools.filter(
                  (t) =>
                    t.name.toLowerCase().includes(q) ||
                    (t.description?.toLowerCase().includes(q) ?? false),
                )
              : tools;
            if (options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  filtered.map((t) => ({
                    name: t.name,
                    description: t.description ?? "",
                    ...(options.schemas ? { inputSchema: t.inputSchema } : {}),
                  })),
                  null,
                  2,
                ),
              };
            }
            return {
              exitCode: 0,
              stdout: filtered
                .map((t) => `${t.name} — ${(t.description ?? "").split("\n")[0]?.slice(0, 100)}`)
                .join("\n"),
            };
          },
        }),

        mcp: cliCommand({
          summary: "Call any live Ando MCP tool directly",
          positionals: [{ name: "tool", description: "Exact Ando MCP tool name", required: true }],
          options: {
            args: { type: "string", default: "{}", description: "JSON object of tool arguments" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ positionals, options }, ctx) {
            const { apiKey, mcpUrl } = await requireAuth(deps);
            let parsedArgs: Record<string, unknown>;
            try {
              const value = JSON.parse(options.args);
              if (!value || typeof value !== "object" || Array.isArray(value)) {
                throw new Error("must be an object");
              }
              parsedArgs = value as Record<string, unknown>;
            } catch {
              throw new PluginCliError("--args must be a valid JSON object.", { code: "invalid_args" });
            }
            const res = await callMcpTool({
              apiKey,
              mcpUrl,
              name: positionals.tool,
              arguments: parsedArgs,
              signal: ctx.signal,
            });
            return {
              exitCode: res.isError ? 1 : 0,
              stdout:
                options.json || typeof res.parsed !== "string"
                  ? JSON.stringify(res.parsed, null, 2)
                  : res.parsed,
            };
          },
        }),

        threads: cliCommand({
          summary: "List Ando conversations currently linked to BB threads",
          options: {
            limit: { type: "integer", min: 1, max: 200, default: 30, description: "Maximum links to display (1-200)" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const links = deps.store.listLinks({ limit: options.limit });
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ links }, null, 2) };
            }
            if (links.length === 0) {
              return { exitCode: 0, stdout: "No linked Ando threads yet." };
            }
            return {
              exitCode: 0,
              stdout: links
                .map(
                  (l) =>
                    `[${l.linkMode}/${l.syncMode}] ${l.bbThreadId} <-> ${l.conversationName ?? l.conversationId}${l.threadRootMessageId ? ` (thread ${l.threadRootMessageId})` : ""}`,
                )
                .join("\n"),
            };
          },
        }),

        reconnect: cliCommand({
          summary: "Reconnect the Ando outbound Realtime listener",
          options: {
            "reset-cursor": { type: "boolean", description: "Drop saved resume cursor before reconnecting" },
          },
          async run({ options }) {
            deps.realtime.triggerReconnect({ resetCursor: Boolean(options["reset-cursor"]) });
            deps.onStateChange();
            return { exitCode: 0, stdout: "Triggered Ando realtime reconnect." };
          },
        }),

        disconnect: cliCommand({
          summary: "Clear saved Ando identity metadata and optionally remove the stored API key",
          options: {
            "clear-key": { type: "boolean", description: "Also delete the stored Ando API key from BB secrets" },
          },
          async run({ options }) {
            deps.store.clearIdentity();
            deps.store.clearRealtimeCursor();
            if (options["clear-key"]) {
              await deps.saveApiKey(null);
            }
            deps.realtime.triggerReconnect({ resetCursor: true });
            deps.onStateChange();
            return {
              exitCode: 0,
              stdout: options["clear-key"]
                ? "Disconnected Ando and cleared stored API key."
                : "Cleared cached Ando identity and cursor (API key kept; pass --clear-key to remove it).",
            };
          },
        }),
      },
    }),
  );
}

async function requireAuth(deps: AndoCliDeps): Promise<{
  apiKey: string;
  mcpUrl: string;
  apiBaseUrl: string;
}> {
  const apiKey = await deps.getApiKey();
  if (!apiKey) {
    throw new PluginCliError("Ando API key is not configured.", {
      code: "not_configured",
      hint: 'Run `printf "%s" "<passcode>" | bb ando connect --passcode-stdin --name "Hemanth BB"` first.',
    });
  }
  const identity = deps.store.getIdentity();
  return {
    apiKey,
    mcpUrl: identity?.mcpUrl || DEFAULT_MCP_URL,
    apiBaseUrl: identity?.apiBaseUrl || DEFAULT_API_BASE_URL,
  };
}
