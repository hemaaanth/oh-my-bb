import { useCallback, useEffect, useMemo, useState } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SETTINGS_INLINE_SELECT_CLASS,
  SettingsList,
  SettingsListItem,
  SettingsListMessage,
  SettingsSection,
} from "@/components/ui/settings-section";
import { Switch } from "@/components/ui/switch";
import {
  ANDO_PANEL_PATH,
  type AndoChannelRoute,
  type AndoChatSummary,
  type AndoPreferences,
  type AndoPreferencesPatch,
  type ProjectGroupOption,
  type SandboxProviderOption,
} from "../contract.js";
import { realtimeDotClass, useAndoStatus } from "./useAndoData.js";

const NONE_VALUE = "__none__";

export function AndoPreferencesSettings() {
  const { status, refresh, rpc } = useAndoStatus();
  const sdk = useSdk();
  const sidebar = useSidebarThreads();
  const prefs = status?.preferences;
  const [sandboxes, setSandboxes] = useState<SandboxProviderOption[]>([]);
  const [fetchedProjects, setFetchedProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [routes, setRoutes] = useState<AndoChannelRoute[]>([]);
  const [chats, setChats] = useState<AndoChatSummary[]>([]);
  const [newRouteConv, setNewRouteConv] = useState("");
  const [newRouteBehavior, setNewRouteBehavior] = useState<"hint" | "fixed" | "ignore" | "queue">(
    "hint",
  );
  const [newRouteProject, setNewRouteProject] = useState(NONE_VALUE);
  const [trustedInput, setTrustedInput] = useState("");
  const [staleInput, setStaleInput] = useState("10");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const projects = useMemo(() => {
    const byId = new Map<string, string>();
    for (const p of sidebar.projects) {
      if ((p as { kind?: string }).kind === "personal") continue;
      byId.set(p.id, p.name || p.id);
    }
    for (const p of fetchedProjects) {
      if (!byId.has(p.id)) byId.set(p.id, p.name);
    }
    return [...byId.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [sidebar.projects, fetchedProjects]);

  const loadExtras = useCallback(async () => {
    const [envRes, projList, routeRes, chatRes] = await Promise.all([
      rpc.call("listEnvironmentOptions", {}).catch(() => null),
      sdk.projects.list().catch(() => null),
      rpc.call("listChannelRoutes", null).catch(() => null),
      rpc.call("listAndoChats", {}).catch(() => null),
    ]);
    if (envRes) setSandboxes(envRes.sandboxes);
    if (projList) {
      setFetchedProjects(
        projList
          .filter((p) => (p as { kind?: string }).kind !== "personal")
          .map((p) => ({ id: p.id, name: (p as { name?: string }).name ?? p.id })),
      );
    }
    if (routeRes) setRoutes(routeRes.routes);
    if (chatRes) setChats(chatRes.chats);
  }, [rpc, sdk]);

  useEffect(() => {
    void loadExtras();
  }, [loadExtras]);

  useEffect(() => {
    if (prefs) {
      setTrustedInput(prefs.additionalTrustedUserIds.join(", "));
      setStaleInput(String(prefs.staleThresholdMinutes));
    }
  }, [prefs?.additionalTrustedUserIds.join(","), prefs?.staleThresholdMinutes]);

  async function savePatch(patch: AndoPreferencesPatch) {
    setSaving(true);
    setSaveError(null);
    try {
      await rpc.call("updatePreferences", patch);
      await refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (!prefs) return null;

  const pickerProviderId = prefs.providerId ?? "codex";
  const projectSandboxes = sandboxes.filter((s) => !s.projectless);
  const hasSavedFallbackProject =
    Boolean(prefs.defaultProjectId) && !projects.some((p) => p.id === prefs.defaultProjectId);

  return (
    <SettingsSection title="Preferences" bodyClassName="space-y-5 border-0 bg-transparent p-0">
      {saveError ? <SettingsListMessage tone="error">{saveError}</SettingsListMessage> : null}
      <SettingsList
        title="Security & approvals"
        description="Owner-only by default. Messages from teammates wait in the Approval Queue."
      >
        <SettingsListItem
          title="Your own messages"
          description="How your own Ando DMs and tags are handled."
          control={
            <Select
              disabled={saving}
              value={prefs.ownerPolicy}
              onValueChange={(value) =>
                void savePatch({ ownerPolicy: value as AndoPreferences["ownerPolicy"] })
              }
            >
              <SelectTrigger
                aria-label="Your own messages"
                className={SETTINGS_INLINE_SELECT_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="auto-sandbox">Auto-run in Sandbox</SelectItem>
                <SelectItem value="queue">Approval Queue</SelectItem>
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Teammates & other senders"
          description="Messages or tags from anyone else in your workspace."
          control={
            <Select
              disabled={saving}
              value={prefs.othersPolicy}
              onValueChange={(value) =>
                void savePatch({ othersPolicy: value as AndoPreferences["othersPolicy"] })
              }
            >
              <SelectTrigger
                aria-label="Teammates and other senders"
                className={SETTINGS_INLINE_SELECT_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="queue">Approval Queue</SelectItem>
                <SelectItem value="ignore">Ignore (owner only)</SelectItem>
                <SelectItem value="auto-sandbox">Auto-run in Sandbox</SelectItem>
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Direct message replies"
          description="How finished answers post back to your Ando DM."
          control={
            <Select
              disabled={saving}
              value={prefs.dmReplyMode}
              onValueChange={(value) =>
                void savePatch({ dmReplyMode: value as AndoPreferences["dmReplyMode"] })
              }
            >
              <SelectTrigger
                aria-label="Direct message replies"
                className={SETTINGS_INLINE_SELECT_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="auto">Post automatically</SelectItem>
                <SelectItem value="draft">Save in Drafts</SelectItem>
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Channel replies"
          description="How finished answers post to team channels."
          control={
            <Select
              disabled={saving}
              value={prefs.channelReplyMode}
              onValueChange={(value) =>
                void savePatch({ channelReplyMode: value as AndoPreferences["channelReplyMode"] })
              }
            >
              <SelectTrigger aria-label="Channel replies" className={SETTINGS_INLINE_SELECT_CLASS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="draft">Save in Drafts</SelectItem>
                <SelectItem value="auto">Post automatically</SelectItem>
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Offline catch-up window"
          description="Messages older than this (in minutes) always land in the Approval Queue."
          control={
            <Input
              aria-label="Offline catch-up window in minutes"
              type="number"
              min={0}
              max={1440}
              value={staleInput}
              onChange={(e) => setStaleInput(e.target.value)}
              onBlur={() => {
                const parsed = Math.max(0, Math.min(1440, Math.round(Number(staleInput) || 0)));
                setStaleInput(String(parsed));
                if (parsed !== prefs.staleThresholdMinutes) {
                  void savePatch({ staleThresholdMinutes: parsed });
                }
              }}
              className="h-8 w-20 text-right tabular-nums"
            />
          }
        />

        <SettingsListItem
          title="Additional trusted senders"
          description="Optional comma-separated Ando membership IDs that share owner auto-run access."
          control={
            <Input
              aria-label="Additional trusted Ando membership IDs"
              value={trustedInput}
              onChange={(e) => setTrustedInput(e.target.value)}
              onBlur={() => {
                const ids = trustedInput
                  .split(/[\s,]+/)
                  .map((s) => s.trim())
                  .filter(Boolean);
                void savePatch({ additionalTrustedUserIds: ids });
              }}
              placeholder="Owner only"
              className="h-8 w-52"
            />
          }
        />
      </SettingsList>

      <SettingsList
        title="Sandbox & execution"
        description="Ando-originated runs use a Sandbox by default and fail closed to Inbox if unavailable. Manually attached threads keep their own environment."
      >
        <SettingsListItem
          title="Execution environment"
          description="Where new Ando-triggered threads run."
          control={
            <Select
              disabled={saving}
              value={prefs.defaultEnvironmentMode}
              onValueChange={(value) =>
                void savePatch({
                  defaultEnvironmentMode: value as AndoPreferences["defaultEnvironmentMode"],
                })
              }
            >
              <SelectTrigger
                aria-label="Execution environment"
                className={SETTINGS_INLINE_SELECT_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="sandbox">Sandbox (fail-closed)</SelectItem>
                <SelectItem value="project-default">Project default</SelectItem>
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Preferred Sandbox"
          description="Sandbox provider used when launching new Ando runs."
          control={
            <Select
              disabled={saving}
              value={prefs.defaultSandboxProviderId || "auto"}
              onValueChange={(value) => void savePatch({ defaultSandboxProviderId: value })}
            >
              <SelectTrigger
                aria-label="Preferred Sandbox"
                className={SETTINGS_INLINE_SELECT_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="auto">Automatic</SelectItem>
                {projectSandboxes.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.displayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Fallback project"
          description="Used when no channel rule or Projects suggestion matches."
          control={
            <Select
              disabled={saving}
              value={prefs.defaultProjectId ?? NONE_VALUE}
              onValueChange={(value) =>
                void savePatch({ defaultProjectId: value === NONE_VALUE ? null : value })
              }
            >
              <SelectTrigger
                aria-label="Fallback project"
                className={SETTINGS_INLINE_SELECT_CLASS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value={NONE_VALUE}>Personal workspace</SelectItem>
                {hasSavedFallbackProject && prefs.defaultProjectId ? (
                  <SelectItem value={prefs.defaultProjectId}>{prefs.defaultProjectId}</SelectItem>
                ) : null}
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />

        <SettingsListItem
          title="Model & permissions"
          description="Provider, model, reasoning level, and permission mode for Ando runs."
          control={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                align="end"
                value={{
                  providerId: pickerProviderId,
                  model: prefs.model ?? "",
                  reasoningLevel: prefs.reasoningLevel ?? "medium",
                  serviceTier: prefs.serviceTier ?? undefined,
                }}
                onChange={(next) =>
                  void savePatch({
                    providerId: next.providerId,
                    model: next.model || null,
                    reasoningLevel: next.reasoningLevel ?? null,
                    serviceTier: next.serviceTier ?? null,
                  })
                }
              />
              <PermissionModePicker
                align="end"
                providerId={pickerProviderId}
                value={prefs.permissionMode ?? "auto"}
                onChange={(mode) => void savePatch({ permissionMode: mode })}
              />
            </div>
          }
        />

        <SettingsListItem
          title="Outbound realtime listener"
          description="Keep a persistent WebSocket open to receive Ando messages live."
          control={
            <Switch
              aria-label="Outbound realtime listener"
              checked={prefs.realtimeEnabled}
              onCheckedChange={(checked) => void savePatch({ realtimeEnabled: checked })}
            />
          }
        />
      </SettingsList>

      <SettingsList
        title="Channel routing"
        description="With Projects integration on, Jev routes multi-topic channels per message. Add rules only for narrow channels (fallback hint or pinned repo) or channels to ignore."
      >
        {routes.length === 0 ? (
          <SettingsListMessage>
            No overrides configured. Messages use Jev project routing when enabled.
          </SettingsListMessage>
        ) : (
          routes.map((route) => {
            const projName =
              projects.find((p) => p.id === route.projectId)?.name ?? route.projectId ?? null;
            const summaryLabel =
              route.inboundMode === "ignore"
                ? "Ignore channel"
                : route.projectMode === "fixed" && projName
                  ? `Pinned · ${projName}`
                  : projName
                    ? `Jev + fallback · ${projName}`
                    : route.inboundMode === "queue"
                      ? "Always queue"
                      : "Auto (Jev)";
            const extraMeta =
              route.inboundMode === "queue" && projName ? ["Always queue"] : [];
            return (
              <SettingsListItem
                key={route.conversationId}
                title={route.conversationName ?? route.conversationId}
                meta={[summaryLabel, ...extraMeta]}
                control={
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      await rpc.call("deleteChannelRoute", {
                        conversationId: route.conversationId,
                      });
                      await loadExtras();
                    }}
                  >
                    Remove
                  </Button>
                }
              />
            );
          })
        )}

        <div role="listitem" className="grid gap-2 pt-3 sm:grid-cols-[1.1fr_1fr_1fr_auto]">
          {chats.length > 0 ? (
            <Select
              value={newRouteConv || NONE_VALUE}
              onValueChange={(v) => setNewRouteConv(v === NONE_VALUE ? "" : v)}
            >
              <SelectTrigger aria-label="Ando channel" className="h-8 text-xs">
                <SelectValue placeholder="Select Ando chat" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_VALUE}>Select Ando chat…</SelectItem>
                {chats.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                    {c.isBridge ? " (bridge)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              aria-label="Ando conversation ID"
              value={newRouteConv}
              onChange={(e) => setNewRouteConv(e.target.value)}
              placeholder="Ando conversation ID"
              className="h-8 text-xs"
            />
          )}

          <Select
            value={newRouteBehavior}
            onValueChange={(v) =>
              setNewRouteBehavior(v as "hint" | "fixed" | "ignore" | "queue")
            }
          >
            <SelectTrigger aria-label="Routing behavior" className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="hint">Jev + fallback</SelectItem>
              <SelectItem value="fixed">Pinned repo</SelectItem>
              <SelectItem value="queue">Always queue</SelectItem>
              <SelectItem value="ignore">Ignore channel</SelectItem>
            </SelectContent>
          </Select>

          <Select
            disabled={newRouteBehavior === "ignore"}
            value={newRouteBehavior === "ignore" ? NONE_VALUE : newRouteProject}
            onValueChange={setNewRouteProject}
          >
            <SelectTrigger aria-label="Target BB project" className="h-8 text-xs">
              <SelectValue placeholder="Select BB project" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE_VALUE}>
                {newRouteBehavior === "ignore"
                  ? "No project (ignored)"
                  : newRouteBehavior === "fixed"
                    ? "Choose repo…"
                    : "No fallback (ask if unsure)"}
              </SelectItem>
              {projects.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={
              !newRouteConv.trim() ||
              (newRouteBehavior === "fixed" && newRouteProject === NONE_VALUE)
            }
            onClick={async () => {
              const matchedChat = chats.find((c) => c.id === newRouteConv);
              await rpc.call("upsertChannelRoute", {
                conversationId: newRouteConv.trim(),
                conversationName: matchedChat?.name ?? null,
                projectId:
                  newRouteBehavior === "ignore" || newRouteProject === NONE_VALUE
                    ? null
                    : newRouteProject,
                projectMode: newRouteBehavior === "fixed" ? "fixed" : "hint",
                inboundMode:
                  newRouteBehavior === "ignore"
                    ? "ignore"
                    : newRouteBehavior === "queue"
                      ? "queue"
                      : "inherit",
                outboundMode: "inherit",
              });
              setNewRouteConv("");
              setNewRouteBehavior("hint");
              setNewRouteProject(NONE_VALUE);
              await loadExtras();
            }}
          >
            Add rule
          </Button>
        </div>
      </SettingsList>
    </SettingsSection>
  );
}

export function AndoCredentialsSettings() {
  const { status, refresh, rpc } = useAndoStatus();
  const [invite, setInvite] = useState("");
  const [agentName, setAgentName] = useState("Hemanth BB");
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const connected = Boolean(status?.hasApiKey);
  const rtState = status?.realtime.state ?? "stopped";

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    if (!invite.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await rpc.call("connectInvite", {
        passcodeOrUrl: invite.trim(),
        name: agentName.trim() || undefined,
      });
      setInvite("");
      setShowInviteForm(false);
      setNotice(
        res.verified
          ? `Connected and verified as ${res.identity.displayName}.`
          : `Connected as ${res.identity.displayName} (${res.verificationDetail ?? "pending check"}).`,
      );
      await refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection title="Credentials" bodyClassName="border-0 bg-transparent p-0">
      <SettingsList>
        <SettingsListItem
          leading={
            <span
              className={`size-2 rounded-full ${realtimeDotClass(rtState)}`}
              aria-hidden
            />
          }
          title={
            status?.identity?.displayName ??
            (connected ? "Ando agent" : "Not connected to Ando")
          }
          meta={[
            status?.identity?.workspaceName ?? status?.identity?.workspaceId ?? null,
            `Realtime ${rtState}`,
          ]}
          description={
            status?.identity
              ? `Owner: ${status.identity.connectedByName ?? status.identity.connectedByMembershipId ?? "unknown"}`
              : "Redeem a one-time Ando invite link. The API key stays in BB's server-only secret store."
          }
          error={status?.realtime.lastError ?? undefined}
          control={
            <div className="flex flex-wrap items-center gap-1.5">
              {connected ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setNotice(null);
                      try {
                        const res = await rpc.call("testConnection", null);
                        setNotice(
                          res.ok
                            ? `Verified (${res.identity?.displayName ?? "Ando"}) · Realtime ${res.realtimeState}`
                            : `Check failed: ${res.error ?? "unknown error"}`,
                        );
                        await refresh();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Test
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await rpc.call("reconnectRealtime", {});
                        setNotice("Triggered realtime reconnect.");
                        await refresh();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Reconnect
                  </Button>
                </>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant={connected ? "ghost" : "default"}
                onClick={() => setShowInviteForm((v) => !v)}
              >
                {connected ? (showInviteForm ? "Cancel" : "Reconnect invite") : "Connect invite"}
              </Button>
            </div>
          }
        />

        {(!connected || showInviteForm) ? (
          <form
            onSubmit={(e) => void handleConnect(e)}
            className="grid gap-2 pt-3 sm:grid-cols-[1fr_160px_auto]"
          >
            <Input
              type="password"
              value={invite}
              onChange={(e) => setInvite(e.target.value)}
              placeholder="Paste Ando invite URL or one-time passcode"
              className="h-8 text-xs"
            />
            <Input
              type="text"
              value={agentName}
              onChange={(e) => setAgentName(e.target.value)}
              placeholder="Agent display name"
              className="h-8 text-xs"
            />
            <Button type="submit" size="sm" disabled={busy || !invite.trim()}>
              {busy ? "Connecting…" : "Connect"}
            </Button>
          </form>
        ) : null}

        {notice ? <SettingsListMessage>{notice}</SettingsListMessage> : null}
      </SettingsList>
    </SettingsSection>
  );
}

export function AndoMoreSettings() {
  const navigate = useBbNavigate();
  return (
    <SettingsSection title="More" bodyClassName="border-0 bg-transparent p-0">
      <SettingsList>
        <SettingsListItem
          title="Ando workspace"
          description="Open the dedicated Ando tab for Inbox approvals, Outbox drafts, and Sandbox runs."
          control={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => navigate.toPluginPanel(ANDO_PANEL_PATH)}
            >
              Open Ando
            </Button>
          }
        />
        <SettingsListItem
          title="Setup guide"
          description="Sandbox isolation, approval queues, outbox drafts, and attaching existing BB threads."
          control={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => navigate.toPluginPanel(ANDO_PANEL_PATH, { subPath: "setup" })}
            >
              Open setup guide
            </Button>
          }
        />
      </SettingsList>
    </SettingsSection>
  );
}

export function AndoOhMyBbSettings() {
  const { status, refresh, rpc } = useAndoStatus();
  const prefs = status?.preferences;
  const [groups, setGroups] = useState<ProjectGroupOption[]>([]);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!prefs?.integrations.projects) {
      setGroups([]);
      setGroupError(null);
      return;
    }
    let cancelled = false;
    void rpc
      .call("listProjectGroups", null)
      .then((res) => {
        if (cancelled) return;
        setGroups(res.groups);
        setGroupError(res.error);
      })
      .catch((err) => {
        if (cancelled) return;
        setGroupError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, prefs?.integrations.projects]);

  if (!prefs) return null;

  async function updateIntegrations(patch: Partial<AndoPreferences["integrations"]>) {
    setSaving(true);
    setSaveError(null);
    try {
      await rpc.call("updatePreferences", {
        integrations: patch,
      });
      await refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const savedGroupId = prefs.integrations.projectsGroupId;
  const hasUnlistedGroup = Boolean(savedGroupId) && !groups.some((g) => g.id === savedGroupId);

  return (
    <SettingsSection
      title="Oh My BB"
      description="Optional integrations with other installed plugins. Off by default."
      bodyClassName="border-0 bg-transparent p-0"
    >
      <SettingsList dividers={false}>
        <SettingsListItem
          title="Projects"
          description="Scope project suggestions to one Project Group (such as work) and reuse Projects' suggestProject matcher."
          error={saveError ?? groupError ?? undefined}
          control={
            <Switch
              aria-label="Enable Projects integration"
              disabled={saving}
              checked={prefs.integrations.projects}
              onCheckedChange={(checked) => void updateIntegrations({ projects: checked })}
            />
          }
          children={
            prefs.integrations.projects ? (
              <SettingsListItem
                title="Project group"
                description="Restrict Ando project suggestions to this group."
                control={
                  <Select
                    disabled={saving}
                    value={savedGroupId ?? NONE_VALUE}
                    onValueChange={(value) =>
                      void updateIntegrations({
                        projectsGroupId: value === NONE_VALUE ? null : value,
                      })
                    }
                  >
                    <SelectTrigger
                      aria-label="Project group"
                      className={SETTINGS_INLINE_SELECT_CLASS}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      <SelectItem value={NONE_VALUE}>All projects</SelectItem>
                      {hasUnlistedGroup && savedGroupId ? (
                        <SelectItem value={savedGroupId}>{savedGroupId}</SelectItem>
                      ) : null}
                      {groups.map((g) => (
                        <SelectItem key={g.id} value={g.id}>
                          {g.name} ({g.projectIds.length})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                }
              />
            ) : undefined
          }
        />

        <SettingsListItem
          title="Push Notifications"
          description="Alert your phone or desktop when a teammate request enters Inbox or a Draft is ready."
          control={
            <Switch
              aria-label="Enable Push Notifications integration"
              disabled={saving}
              checked={prefs.integrations.pushNotifications}
              onCheckedChange={(checked) =>
                void updateIntegrations({ pushNotifications: checked })
              }
            />
          }
        />
      </SettingsList>
    </SettingsSection>
  );
}
