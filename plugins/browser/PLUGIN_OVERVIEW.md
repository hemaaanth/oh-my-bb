Watch Brave and take control in BB’s Browser panel. Each thread owns its
window and tabs. Native threads with the same project and profile share
sign-ins and site storage. Choose a separate profile for another account
or a disposable profile for isolated work.

Choose **Open browser** on a request to take control in one click.
Sign in or complete the action on the page, then **Hand back control**.
The controls stay below the page in fullscreen. When watching the agent work,
use **Take control** to pause it. Reply sends the agent a note.
Cancel stops the browser task.

Shared profiles show only this thread’s pages. An isolated private display
can also show browser menus and system dialogs through the optional Sandboxes
integration. On an updated private desktop, take control to drop files onto
a page that accepts them. Each file can be up to 100 MiB. If the stream
cannot load, the panel can switch to page controls after it closes the
desktop connection. Your personal desktop stays private.

An optional extension connects a regular Brave or Chrome profile. You choose
whether to export cookies. Some sites still require a manual sign-in.

## Getting started

Install Browser in BB. For managed sandbox viewing and routing, also install
Sandboxes and enable **Enable Sandboxes integration** under Oh My BB.
Configure that plugin's provider and runtime image separately. Browser never
installs or probes it at startup. The `bb-browser` CLI must be installed on
the browser host; plugin startup does not change your command or profiles.

To use your regular profile, open Settings → Browser → More → Browser connection,
download the extension, load it unpacked in Brave or Chrome, and pair it.
The local browser remains open. Pairing does not enable cookie export by itself.

Home Tailscale routing and personal-login sharing are separate global choices.
Both and the Sandboxes integration are off on a fresh installation. Saved
routing, sharing and migrated integration choices remain enabled on upgrade
unless explicitly turned off. Home routing needs an exit node and reusable
enrollment key; it fails closed if unavailable. Login sharing seeds new isolated
sessions. Turning it off stops future sharing, not logins already in use.

Configuration holds keys and authentication-file inputs. Preferences holds
behavior. Connection controls and the collapsed setup guide are under More.

## Support and integrations

The managed native backend requires Linux, Brave, Hyprland, TigerVNC, xauth
and Openbox. Isolated headed sessions also need a private session bus; the
Sandboxes image supplies these tools. The regular-profile extension supports Chromium
browsers, not Firefox. Native process ownership checks are Linux-specific.
There is no claim of full macOS or Windows automation support.

Browser works without Sandboxes for local native and relay workflows. Sandboxes
adds cloud lifecycle, private remote viewing and home-network enrollment.
Pages is not a dependency; the extension carries its own theme assets.
Fast-model tasks are optional and off by default. They send page observations
to the configured provider only after explicit task authorization.

Use `bb-browser`, `browser_handoff` and `browser_live` from a BB thread.
See the package README for setup, commands and verification limits.


After navigation, agents can use `bb-browser settle` to wait briefly for a
complete document and quiet DOM, then inspect the result. Relay form filling
supports controlled inputs, textareas, contenteditable fields and date controls,
with checks for readonly, disabled and unsupported fields.
