Draw small visuals directly in a reply, or publish longer HTML and Markdown
documents as durable artifacts. Agents show instead of tell: diagrams for how things
work, tables for comparisons, charts for numbers, and forms when they need
your input, all from the library before any custom HTML. Reply UI needs no file or publish. Saved documents show
as cards by default; compact visuals can be borderless and inline. Pages keeps
versions and prior work in a searchable library.

## What you get

Publish with the `page_publish` agent tool or `bb pages publish`. Pages accepts
workspace and thread-storage files, or a whole folder with `index.html` and its
images, styles, and linked pages. It follows stable keys across runs, and skips
duplicate versions when the bytes have not changed. Local images referenced by
path are embedded at publish, so a page stays self-contained when shared.

Organize artifacts into project folders such as `Reports/Weekly`. The Pages
library groups them by project and folder, while `page_browse` lets an agent
find earlier pages by project, folder, or title before updating them.

Pages renders Markdown and sandboxed HTML with a light/dark theme, interactive
data tables, and optional charts. Pages and chat components share one icon
set, MingCute, so icons look the same everywhere and unlike most interfaces.
In chat, a page shows as a compact card, or borderless and inline for a
single chart, table, or diagram. A page can be
shared through Here.now with restricted, password, or public-link access.
Sharing requires your own Here.now API key and explicit confirmation in BB.

To ask for changes, type a note in the page panel's feedback box. Pages sends it
to the thread with the page id, so the agent updates the same page as a new
version.

An agent can also ask questions with a form, right in the chat. When you send
it, the answers go to the thread as one message, each under the label you saw.
The form then stays locked as sent. Pick Edit answers to change them and send
again.

For small things that belong to one reply, an agent skips the page and writes
live UI right in its message: a few numbers, a short table, a bar or line
chart, tabs, code, a diff, or a question with choices and sliders. It draws
as the reply streams and uses BB's own colours and code viewers. Buttons send
to the thread, like page forms. The same components work on a published page
or shared site, read-only, with their data saved when you publish.

## Standalone by default

Pages needs BB 0.46.1 or later and no setup. Sharing (a Here.now API key) and a
Mapbox token are optional settings. Without a Mapbox token, maps fall back to
OpenStreetMap tiles. The Share popover says when sharing is not set up. Pages does not require another BB plugin. If PR Review is installed separately,
it can publish structured review documents and receive actions from their page
menus. When `Query("tasks")`, `Query("journal")`, `Query("trace")`, or `Query("gateway")` is used in an interactive card, Pages performs lazy read-only RPC lookups to the optional `task-workspaces`, `journal`, `traces`, and `model-gateway` plugins only when queried (no startup probing, and with secrets/redaction preserved). Those integrations remain inactive otherwise.

## Free charts and legacy Highcharts note

OpenUI charts (`Chart`, `Sparkline`, `Gauge`, `CalendarHeatmap`, `Treemap`, `Waterfall`) in chat and published pages use Pages' built-in MIT SVG chart renderer with no external license required. Only legacy static HTML pages that declare `<figure class="chart">` load the bundled Highcharts runtime (`charts.js`), which is not MIT licensed and requires your own license for commercial use. See the [Highcharts license](https://www.highcharts.com/license).
