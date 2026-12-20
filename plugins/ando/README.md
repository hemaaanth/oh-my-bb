# bb-plugin-ando

Connect BB to [Ando](https://ando.so) as a native external agent with Sandbox-first isolation, an Approval Queue with owner addendums, Outbox drafts, a dedicated Ando workspace tab, and manual attachment to existing BB coding threads.

## Default security model

- **Sandbox by default (fail-closed):** Every Ando-originated run spawns in a BB Sandbox (`defaultEnvironmentMode: "sandbox"`), even for your own messages. If no Sandbox provider is available, requests stage in the Approval Queue instead of running on your local PC.
- **Owner-only auto-run:** Only your own Ando membership (`ownerPolicy: "auto-sandbox"`) runs automatically. Anyone else who messages or tags the agent goes into the **Approval Queue** (`othersPolicy: "queue"`), where you can add an owner addendum/comment, customize project/sandbox/model/permission via BB's `NewThreadComposer`, attach an existing BB thread, reply manually, or dismiss.
- **Dedicated Ando tab:** Auto-created Ando threads spawn `visibility: "hidden"` and render via `ThreadChat` inside the `Ando` nav tab (never cluttering your main left sidebar unless you click **Promote to sidebar**).
- **Manual thread attachment:** Attach any existing BB thread to an Ando chat via the thread menu, context card, or right-panel **Ando** tab. Attached threads keep their own local or worktree environment and default to `manual-pull` mode so internal replies never leak to Ando.
- **Outbox drafts:** Team channel replies stage in the Outbox for your review before posting (`channelReplyMode: "draft"`).

## Key CLI commands

```bash
bb ando status
bb ando test
bb ando queue
bb ando approve <id> --addendum "Check staging only"
bb ando outbox
bb ando outbox --send <draftId>
bb ando attach --thread <bbThreadId> --conversation <andoConversationId>
bb ando prefs --permission auto --others-policy queue
```
