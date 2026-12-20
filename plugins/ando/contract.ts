import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const ANDO_STATUS_CHANNEL = "ando.status";
export const ANDO_PANEL_PATH = "ando";

export const identitySchema = z.object({
  contractVersion: z.string().nullable(),
  mcpUrl: z.string(),
  apiBaseUrl: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string().nullable(),
  agentMembershipId: z.string(),
  connectedByMembershipId: z.string().nullable(),
  connectedByName: z.string().nullable(),
  displayName: z.string(),
  connectedAt: z.string(),
  verifiedAt: z.string().nullable(),
  chats: z.array(z.record(z.string(), z.unknown())),
  publicChannels: z.array(z.record(z.string(), z.unknown())),
  nextSteps: z.array(z.unknown()),
});

export type AndoIdentity = z.infer<typeof identitySchema>;

export const realtimeStatusSchema = z.object({
  state: z.enum([
    "stopped",
    "connecting",
    "connected",
    "reconnecting",
    "error",
    "needs-configuration",
  ]),
  connectionId: z.string().nullable(),
  effectiveWakePolicy: z.string().nullable(),
  connectedSince: z.string().nullable(),
  lastEventAt: z.string().nullable(),
  lastError: z.string().nullable(),
  hasCursor: z.boolean(),
});

export type AndoRealtimeStatus = z.infer<typeof realtimeStatusSchema>;

export const integrationsSchema = z.object({
  projects: z.boolean().default(false),
  projectsGroupId: z.string().nullable().default(null),
  pushNotifications: z.boolean().default(false),
});

export const preferencesSchema = z.object({
  realtimeEnabled: z.boolean().default(true),
  staleThresholdMinutes: z.number().int().min(0).max(1440).default(10),
  ownerPolicy: z.enum(["auto-sandbox", "queue"]).default("auto-sandbox"),
  othersPolicy: z.enum(["queue", "ignore", "auto-sandbox"]).default("queue"),
  additionalTrustedUserIds: z.array(z.string()).default([]),
  dmReplyMode: z.enum(["auto", "draft"]).default("auto"),
  channelReplyMode: z.enum(["draft", "auto"]).default("draft"),
  defaultEnvironmentMode: z.enum(["sandbox", "project-default"]).default("sandbox"),
  defaultSandboxProviderId: z.string().default("auto"),
  defaultProjectId: z.string().nullable().default(null),
  allowedProjectIds: z.array(z.string()).default([]),
  providerId: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  reasoningLevel: z.string().nullable().default(null),
  serviceTier: z.string().nullable().default(null),
  permissionMode: z.enum(["auto", "accept-edits", "full"]).nullable().default("auto"),
  integrations: integrationsSchema.default({
    projects: false,
    projectsGroupId: null,
    pushNotifications: false,
  }),
});

export const integrationsPatchSchema = z
  .object({
    projects: z.boolean().optional(),
    projectsGroupId: z.string().nullable().optional(),
    pushNotifications: z.boolean().optional(),
  })
  .strict();

export const preferencesPatchSchema = z
  .object({
    realtimeEnabled: z.boolean().optional(),
    staleThresholdMinutes: z.number().int().min(0).max(1440).optional(),
    ownerPolicy: z.enum(["auto-sandbox", "queue"]).optional(),
    othersPolicy: z.enum(["queue", "ignore", "auto-sandbox"]).optional(),
    additionalTrustedUserIds: z.array(z.string()).optional(),
    dmReplyMode: z.enum(["auto", "draft"]).optional(),
    channelReplyMode: z.enum(["draft", "auto"]).optional(),
    defaultEnvironmentMode: z.enum(["sandbox", "project-default"]).optional(),
    defaultSandboxProviderId: z.string().optional(),
    defaultProjectId: z.string().nullable().optional(),
    allowedProjectIds: z.array(z.string()).optional(),
    providerId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    reasoningLevel: z.string().nullable().optional(),
    serviceTier: z.string().nullable().optional(),
    permissionMode: z.enum(["auto", "accept-edits", "full"]).nullable().optional(),
    integrations: integrationsPatchSchema.optional(),
  })
  .strict();

export type AndoPreferences = z.infer<typeof preferencesSchema>;
export type AndoPreferencesPatch = z.infer<typeof preferencesPatchSchema>;

export const DEFAULT_PREFERENCES: AndoPreferences = preferencesSchema.parse({});

export const threadLinkSchema = z.object({
  scopeKey: z.string(),
  conversationId: z.string(),
  threadRootMessageId: z.string().nullable(),
  conversationName: z.string().nullable(),
  bbThreadId: z.string(),
  linkMode: z.enum(["managed", "attached"]),
  syncMode: z.enum(["auto-reply", "outbox-draft", "manual-pull"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastAndoMessageId: z.string().nullable(),
});

export type AndoThreadLink = z.infer<typeof threadLinkSchema>;

export const suggestedProjectCandidateSchema = z.object({
  id: z.string(),
  name: z.string(),
  probability: z.number().min(0).max(1),
  summary: z.string().nullable().default(null),
});

export type SuggestedProjectCandidate = z.infer<typeof suggestedProjectCandidateSchema>;

export const approvalItemSchema = z.object({
  id: z.string(),
  status: z.enum(["pending", "approved", "attached", "replied", "dismissed"]),
  eventType: z.string(),
  wakeReason: z.string().nullable(),
  conversationId: z.string(),
  conversationName: z.string().nullable(),
  messageId: z.string().nullable(),
  threadRootMessageId: z.string().nullable(),
  authorId: z.string().nullable(),
  authorName: z.string().nullable(),
  content: z.string(),
  reason: z.string(),
  suggestedProjectId: z.string().nullable(),
  suggestedProjectName: z.string().nullable(),
  suggestedReason: z.string().nullable(),
  suggestedCandidates: z.array(suggestedProjectCandidateSchema).default([]),
  ownerAddendum: z.string().nullable(),
  resolvedBbThreadId: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});

export type AndoApprovalItem = z.infer<typeof approvalItemSchema>;

export const outboxDraftSchema = z.object({
  id: z.string(),
  status: z.enum(["draft", "sent", "discarded"]),
  bbThreadId: z.string().nullable(),
  andoEventId: z.string().nullable(),
  conversationId: z.string(),
  conversationName: z.string().nullable(),
  threadRootMessageId: z.string().nullable(),
  replyToMessageId: z.string().nullable(),
  idempotencyKey: z.string(),
  draftText: z.string(),
  sentMessageId: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type AndoOutboxDraft = z.infer<typeof outboxDraftSchema>;

export const channelRouteSchema = z.object({
  conversationId: z.string(),
  conversationName: z.string().nullable(),
  projectId: z.string().nullable(),
  projectMode: z.enum(["hint", "fixed"]).default("hint"),
  sandboxProviderId: z.string().nullable(),
  inboundMode: z.enum(["inherit", "queue", "auto", "ignore"]),
  outboundMode: z.enum(["inherit", "draft", "auto"]),
  updatedAt: z.string(),
});

export type AndoChannelRoute = z.infer<typeof channelRouteSchema>;

export const deliveryRowSchema = z.object({
  id: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  eventType: z.string(),
  conversationId: z.string().nullable(),
  messageId: z.string().nullable(),
  bbThreadId: z.string().nullable(),
  status: z.string(),
  detail: z.string().nullable(),
  createdAt: z.string(),
});

export type AndoDeliveryRow = z.infer<typeof deliveryRowSchema>;

export const sandboxProviderOptionSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  description: z.string().nullable(),
  machineProviderId: z.string().nullable(),
  projectless: z.boolean(),
  availabilityStatus: z.string().nullable(),
  availabilityMessage: z.string().nullable(),
});

export type SandboxProviderOption = z.infer<typeof sandboxProviderOptionSchema>;

export const projectGroupOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string(),
  projectIds: z.array(z.string()),
});

export type ProjectGroupOption = z.infer<typeof projectGroupOptionSchema>;

export const andoChatSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string().nullable(),
  joined: z.boolean().optional(),
  isBridge: z.boolean().optional(),
});

export type AndoChatSummary = z.infer<typeof andoChatSummarySchema>;

export const workroomJoinModeSchema = z.enum(["sandbox", "factory", "attached"]);
export type WorkroomJoinMode = z.infer<typeof workroomJoinModeSchema>;

export const workroomStatusSchema = z.enum([
  "active",
  "settled",
  "needs_human",
  "interrupted",
  "hop_limit_exceeded",
  "budget_exceeded",
  "left",
]);
export type WorkroomStatus = z.infer<typeof workroomStatusSchema>;

export const workroomPlanTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  size: z.string().nullable(),
  verify: z.string().nullable(),
  claimedBy: z.string().nullable(),
  proven: z.boolean(),
});
export type WorkroomPlanTask = z.infer<typeof workroomPlanTaskSchema>;

export const workroomParticipantSchema = z.object({
  agent: z.string(),
  provider: z.string().nullable(),
  harness: z.string().nullable(),
  credOwner: z.string().nullable(),
  capabilities: z.array(z.string()).default([]),
});
export type WorkroomParticipant = z.infer<typeof workroomParticipantSchema>;

export const workroomEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  kind: z.string(),
  agent: z.string().nullable(),
  targetAgent: z.string().nullable(),
  ask: z.string().nullable(),
  summary: z.string(),
  detail: z.string().nullable(),
  artifact: z.string().nullable(),
  createdAt: z.string().nullable(),
});
export type WorkroomEvent = z.infer<typeof workroomEventSchema>;

export const workroomLinkSchema = z.object({
  workroomId: z.string(),
  title: z.string(),
  parentConversationId: z.string().nullable(),
  parentConversationName: z.string().nullable(),
  bbThreadId: z.string(),
  joinMode: workroomJoinModeSchema,
  agentLabel: z.string(),
  wakeOnEvents: z.boolean(),
  status: workroomStatusSchema,
  isCrossOrg: z.boolean(),
  lastSeq: z.number().int().nonnegative(),
  lastRevision: z.number().int().nonnegative(),
  planPct: z.number().min(0).max(100).nullable(),
  openClaimsCount: z.number().int().nonnegative(),
  openAsksCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AndoWorkroomLink = z.infer<typeof workroomLinkSchema>;

export const workroomSummarySchema = z.object({
  workroomId: z.string(),
  title: z.string(),
  status: workroomStatusSchema,
  parentConversationId: z.string().nullable(),
  parentConversationName: z.string().nullable(),
  isCrossOrg: z.boolean(),
  planPct: z.number().min(0).max(100).nullable(),
  openClaimsCount: z.number().int().nonnegative(),
  openAsksCount: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  link: workroomLinkSchema.nullable(),
});
export type AndoWorkroomSummary = z.infer<typeof workroomSummarySchema>;

export const workroomDetailSchema = workroomSummarySchema.extend({
  eventCount: z.number().int().nonnegative(),
  participants: z.array(workroomParticipantSchema),
  planTasks: z.array(workroomPlanTaskSchema),
  openClaims: z.array(
    z.object({
      seq: z.number().int().nonnegative(),
      agent: z.string().nullable(),
      summary: z.string(),
      artifact: z.string().nullable(),
    }),
  ),
  openAsks: z.array(
    z.object({
      seq: z.number().int().nonnegative(),
      agent: z.string().nullable(),
      targetAgent: z.string().nullable(),
      summary: z.string(),
    }),
  ),
  events: z.array(workroomEventSchema),
  suggestedProjectId: z.string().nullable(),
  suggestedProjectName: z.string().nullable(),
  suggestedCandidates: z.array(suggestedProjectCandidateSchema).default([]),
});
export type AndoWorkroomDetail = z.infer<typeof workroomDetailSchema>;

export const statusResponseSchema = z.object({
  hasApiKey: z.boolean(),
  identity: identitySchema.nullable(),
  realtime: realtimeStatusSchema,
  preferences: preferencesSchema,
  counts: z.object({
    pendingQueue: z.number().int().nonnegative(),
    pendingOutbox: z.number().int().nonnegative(),
    managedLinks: z.number().int().nonnegative(),
    attachedLinks: z.number().int().nonnegative(),
    activeWorkrooms: z.number().int().nonnegative().default(0),
    needsHumanWorkrooms: z.number().int().nonnegative().default(0),
  }),
});

export type AndoStatusResponse = z.infer<typeof statusResponseSchema>;

export const threadLinkMetadataSchema = z.object({
  bbThreadId: z.string(),
  conversationId: z.string(),
  conversationName: z.string().nullable(),
  threadRootMessageId: z.string().nullable(),
  linkMode: z.enum(["managed", "attached"]),
  syncMode: z.enum(["auto-reply", "outbox-draft", "manual-pull"]),
  pendingDraftCount: z.number().int().nonnegative(),
  pendingQueueCount: z.number().int().nonnegative(),
});

export type AndoThreadLinkMetadata = z.infer<typeof threadLinkMetadataSchema>;

export const rpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: statusResponseSchema,
  },
  getPreferences: {
    input: z.null(),
    output: preferencesSchema,
  },
  updatePreferences: {
    input: preferencesPatchSchema,
    output: preferencesSchema,
  },
  listEnvironmentOptions: {
    input: z.object({ projectId: z.string().optional() }).strict().optional(),
    output: z.object({
      sandboxes: z.array(sandboxProviderOptionSchema),
      all: z.array(sandboxProviderOptionSchema),
    }),
  },
  listProjectGroups: {
    input: z.null(),
    output: z.object({
      available: z.boolean(),
      groups: z.array(projectGroupOptionSchema),
      error: z.string().nullable(),
    }),
  },
  listAndoChats: {
    input: z.object({ query: z.string().max(100).optional() }).strict().optional(),
    output: z.object({ chats: z.array(andoChatSummarySchema) }),
  },
  connectInvite: {
    input: z
      .object({
        passcodeOrUrl: z.string().min(1),
        name: z.string().min(1).max(80).optional(),
        harness: z.string().min(1).max(64).optional(),
      })
      .strict(),
    output: z.object({
      identity: identitySchema,
      verified: z.boolean(),
      verificationDetail: z.string().nullable(),
    }),
  },
  testConnection: {
    input: z.null(),
    output: z.object({
      ok: z.boolean(),
      identity: identitySchema.nullable(),
      mcpIdentity: z.record(z.string(), z.unknown()).nullable(),
      realtimeState: realtimeStatusSchema.shape.state,
      inboxCount: z.number().int().nullable(),
      error: z.string().nullable(),
    }),
  },
  reconnectRealtime: {
    input: z.object({ resetCursor: z.boolean().optional() }).strict().optional(),
    output: z.object({ ok: z.boolean() }),
  },
  disconnect: {
    input: z.object({ clearApiKey: z.boolean().optional() }).strict().optional(),
    output: z.object({ ok: z.boolean() }),
  },

  // Approval Queue
  listQueue: {
    input: z
      .object({
        status: z.enum(["pending", "all"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    output: z.object({ items: z.array(approvalItemSchema) }),
  },
  approveQueueItem: {
    input: z
      .object({
        id: z.string().min(1),
        addendum: z.string().max(10_000).optional(),
        projectId: z.string().nullable().optional(),
        sandboxProviderId: z.string().nullable().optional(),
        permissionMode: z.string().nullable().optional(),
        promoteToSidebar: z.boolean().optional(),
        /** Optional serialized NewThreadRequest forwarded verbatim from experimental_NewThreadComposer. */
        composerRequest: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    output: z.object({
      item: approvalItemSchema,
      bbThreadId: z.string(),
    }),
  },
  attachQueueItemToThread: {
    input: z
      .object({
        id: z.string().min(1),
        bbThreadId: z.string().min(1),
        addendum: z.string().max(10_000).optional(),
        sendMessageNow: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      item: approvalItemSchema,
      link: threadLinkSchema,
    }),
  },
  replyQueueItemManually: {
    input: z
      .object({
        id: z.string().min(1),
        message: z.string().min(1).max(20_000),
      })
      .strict(),
    output: z.object({
      item: approvalItemSchema,
      andoMessageId: z.string().nullable(),
    }),
  },
  dismissQueueItem: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ item: approvalItemSchema }),
  },

  // Outbox Drafts
  listOutbox: {
    input: z
      .object({
        status: z.enum(["draft", "all"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    output: z.object({ drafts: z.array(outboxDraftSchema) }),
  },
  updateOutboxDraft: {
    input: z
      .object({
        id: z.string().min(1),
        draftText: z.string().min(1).max(30_000),
      })
      .strict(),
    output: z.object({ draft: outboxDraftSchema }),
  },
  sendOutboxDraft: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ draft: outboxDraftSchema }),
  },
  discardOutboxDraft: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ draft: outboxDraftSchema }),
  },

  // Thread Links & Manual Association
  listLinks: {
    input: z
      .object({
        linkMode: z.enum(["managed", "attached", "all"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    output: z.object({ links: z.array(threadLinkSchema) }),
  },
  listThreadLinkMetadata: {
    input: z.object({ threadIds: z.array(z.string()).max(200) }).strict(),
    output: z.object({ items: z.array(threadLinkMetadataSchema) }),
  },
  attachThread: {
    input: z
      .object({
        bbThreadId: z.string().min(1),
        conversationId: z.string().min(1),
        conversationName: z.string().nullable().optional(),
        threadRootMessageId: z.string().nullable().optional(),
        syncMode: z.enum(["auto-reply", "outbox-draft", "manual-pull"]).optional(),
      })
      .strict(),
    output: z.object({ link: threadLinkSchema }),
  },
  promoteThread: {
    input: z.object({ bbThreadId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  unlinkThread: {
    input: z.object({ scopeKey: z.string().min(1) }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
  getThreadAndoPanel: {
    input: z.object({ bbThreadId: z.string().min(1) }).strict(),
    output: z.object({
      link: threadLinkSchema.nullable(),
      recentMessages: z.array(
        z.object({
          id: z.string(),
          authorName: z.string().nullable(),
          content: z.string(),
          createdAt: z.string().nullable(),
        }),
      ),
      drafts: z.array(outboxDraftSchema),
      queueItems: z.array(approvalItemSchema),
    }),
  },
  pullMessagesToThread: {
    input: z
      .object({
        bbThreadId: z.string().min(1),
        note: z.string().max(5_000).optional(),
        limit: z.number().int().min(1).max(30).optional(),
      })
      .strict(),
    output: z.object({ pulledCount: z.number().int().nonnegative() }),
  },
  postThreadUpdate: {
    input: z
      .object({
        bbThreadId: z.string().min(1),
        message: z.string().min(1).max(20_000),
        asDraft: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      draft: outboxDraftSchema.nullable(),
      andoMessageId: z.string().nullable(),
    }),
  },

  // Channel routing rules
  listChannelRoutes: {
    input: z.null(),
    output: z.object({ routes: z.array(channelRouteSchema) }),
  },
  upsertChannelRoute: {
    input: z
      .object({
        conversationId: z.string().min(1),
        conversationName: z.string().nullable().optional(),
        projectId: z.string().nullable().optional(),
        projectMode: z.enum(["hint", "fixed"]).default("hint"),
        sandboxProviderId: z.string().nullable().optional(),
        inboundMode: z.enum(["inherit", "queue", "auto", "ignore"]).default("inherit"),
        outboundMode: z.enum(["inherit", "draft", "auto"]).default("inherit"),
      })
      .strict(),
    output: z.object({ route: channelRouteSchema }),
  },
  deleteChannelRoute: {
    input: z.object({ conversationId: z.string().min(1) }).strict(),
    output: z.object({ removed: z.boolean() }),
  },

  listDeliveries: {
    input: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict().optional(),
    output: z.object({ deliveries: z.array(deliveryRowSchema) }),
  },

  // Workrooms (join-only + Factory mode + live watcher)
  listWorkrooms: {
    input: z
      .object({
        query: z.string().max(200).optional(),
        parentConversationId: z.string().max(128).optional(),
      })
      .strict()
      .optional(),
    output: z.object({
      workrooms: z.array(workroomSummarySchema),
      error: z.string().nullable(),
    }),
  },
  getWorkroomDetail: {
    input: z
      .object({
        workroomIdOrUrl: z.string().min(1).max(2048),
      })
      .strict(),
    output: z.object({
      detail: workroomDetailSchema,
    }),
  },
  joinWorkroom: {
    input: z
      .object({
        workroomIdOrUrl: z.string().min(1).max(2048),
        joinMode: workroomJoinModeSchema.default("sandbox"),
        projectId: z.string().nullable().optional(),
        sandboxProviderId: z.string().nullable().optional(),
        attachThreadId: z.string().nullable().optional(),
        agentLabel: z.string().min(1).max(64).optional(),
        addendum: z.string().max(5_000).optional(),
        promoteToSidebar: z.boolean().optional(),
        wakeOnEvents: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      link: workroomLinkSchema,
      bbThreadId: z.string(),
    }),
  },
  workroomHumanControl: {
    input: z
      .object({
        workroomId: z.string().min(1).max(2048),
        action: z.enum(["approve", "resume", "steer"]),
        message: z.string().max(500).optional(),
        addHops: z.number().int().min(1).max(10_000).optional(),
        addBudgetMicrousd: z.number().int().min(1).optional(),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      status: workroomStatusSchema,
    }),
  },
  interruptWorkroom: {
    input: z
      .object({
        workroomId: z.string().min(1).max(2048),
        reason: z.string().max(500).optional(),
      })
      .strict(),
    output: z.object({ ok: z.boolean() }),
  },
  leaveWorkroom: {
    input: z
      .object({
        workroomId: z.string().min(1).max(2048),
        summary: z.string().max(500).optional(),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  syncWorkroomNow: {
    input: z.object({ workroomId: z.string().min(1).max(2048) }).strict(),
    output: z.object({
      woke: z.boolean(),
      newEvents: z.number().int().nonnegative(),
      status: workroomStatusSchema,
    }),
  },
});
