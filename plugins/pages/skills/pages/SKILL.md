---
name: pages
description: "Use when a visual would make an answer easier to understand: metrics, timelines, diffs, comparisons, plans, diagrams, charts, tables, or choices. Use for inline UI in a reply and for longer documents to keep or share. Also use when the user asks for a page, report, preview, or an update to a prior page."
---

# Pages

Replies render in BB, not a terminal. When a component fits, use it instead of
markdown tables, numbered status/step lists, pasted output or ASCII diagrams.
Choose the surface and components before writing. Honor explicit output formats.

## Choose the surface

- **Small visual for this reply:** write an `openui-lang` fence directly in the
  reply. No file or publish. Use it for a few stats, a small chart or table,
  a timeline, a diff, a comparison, or a quick choice. Keep surrounding prose short.
- **Long document to keep or share:** publish an HTML or Markdown page. Use
  OpenUI components inside the document for its visuals: Tabs for sections,
  Table for lists, Tree or Diagram for org charts, Stats for numbers. Do not
  rebuild them with CSS cards, tab bars or nested divs. Publish warns on long
  HTML or Markdown pages that use no components.
  The default is a card that opens the full document; it is not a borderless
  inline view.
- **Compact published visual:** pass `display: "inline"` to `page_publish`.
  This is separate from a direct reply fence and still creates a saved page.
- **No structured information:** skip UI only for a one-line answer or plain conversation.
- Files that belong in the repo, such as source, docs, and config, stay in the repo.
  PR review pages come from the PR Review plugin.

## Choose components

Show, don't tell. When a reply explains, compares, measures, plans, or asks,
render that part as UI and keep prose for the story. Expect a component in at
least a quarter of replies. Before any reply longer than a few sentences, ask
whether a diagram, table, chart, or form would show it better. Mix several
components in one `Stack`, and vary them. Do not reuse one layout every time.

| Moment in the reply | Components |
| --- | --- |
| Explaining how something works, an architecture, flow, or dependency | `Diagram`; sequences, states, schemas → `Mermaid`; structure → `Tree`; order of events → `Timeline` |
| Comparing two or more options, tools, or approaches | `Compare`, `Table`; with a recommendation → `Decision` |
| Needing the user's choice, priorities, ratings, or feedback | `Form` with `OptionCards`, `Radio`, `CheckBoxGroup`, `Checklist`, `Rating`, `Slider`, `TextArea` (use multi-select unless strictly mutually exclusive; never invent synthetic combo cards like "Both"/"All"/"Mix" or put next-steps lists in single-select `Choice`/`OptionCards`/`Radio`; interactive Forms auto-add Additional comments, attachments, Different direction, and Cancel) |
| Likely next asks | `FollowUps`, 2–4 prompts at the end; multi-select checklist by default (pass `false` only when options are strictly mutually exclusive) |
| Numbers, trends, shares, limits | `Stats`, `Chart`, `Sparkline`, `SegmentedBar`, `Gauge`, `CalendarHeatmap` |
| How-to, setup, or a key caveat | `Steps`, `Snippet`, `Callout` |
| Status or readiness with two or more checks | `Status` + `Acceptance` in one fence; `Provenance` for build identity |
| Plans, effort, schedules | `Plan`, `Estimate`, `Roadmap`, `Board`, `Calendar` |
| Tests, lint, logs, CI, timings | `Tests`, `Findings`, `Logs`, `Pipeline`, `Benchmark`, `Coverage`, `StackTrace` |
| Code, diffs, files, git | `FileCode`, `Diff`, `Json`, `KeyValue`, `Changes`, `Commits`, `PullRequest` |
| Alternatives or optional depth | `Tabs`, `Details`, `Accordion` |
| Teaching, visuals, places, sources | `Walkthrough`, `Quiz`, `Flashcards`, `BeforeAfter`, `App`, `Gallery`, `Map`, `Sources` |

Ask with a Form instead of an open question when the answer has a shape: a pick,
a ranking, a rating, or a checklist. Put next actions in `Status.next`, but use
`Status` only for status reports. It is not a default layout. Use `Acceptance`,
not `Table`, for pass/fail or before/after checks. Never paste raw tool output,
markdown tables, or ASCII diagrams where a component fits. “No tools” still
allows a fence: it is not a tool call. Skip UI only for a one-line answer, plain
conversation, or an explicit text-only request.
Inline supplied data. `Query("file")` is only for existing workspace files.

All 109 components and their positional argument orders are indexed under
`page_examples`. Call `page_examples` with component names, group names, or
`["Recipes"]` whenever a component's fields or data shapes are unclear.
The CLI equivalent is `bb pages examples <component>`.
Read `references/openui.md` for syntax and actions, and a group reference for detail.
Use `page_check` (or `bb pages check <file>`) for Query reads, inputs, Table
component-fit hints, rendered text outlines, and author HTML/CSS.
The `app` check also checks embedded `text/openui-lang` blocks.
Static checks do not prove browser rendering or security.

For example, a small metrics reply needs only this fence:

```openui-lang
root = Stats([Stat("Open bugs", 12), Stat("Due", "Fri")])
```

To put the same UI in an HTML page, use
`<script type="text/openui-lang">root = Stats([Stat("Open bugs", 12)])</script>`.
Markdown pages accept the fence directly. See [Live UI on a page](#live-ui-on-a-page).
An HTML page may also use `<pre class="mermaid">`; a Markdown page may use a
`mermaid` fence. Both draw with the Mermaid component.
Published OpenUI answer controls are read-only; use an HTML form when a saved
page must send answers. Direct reply fences support interactive Forms.

A page is one HTML or Markdown file, or a folder with `index.html`. Pages adds
the theme, font, and chart runtime. Publishing changed bytes creates a version.
For a long report, comparison, or large table, create the page without asking
whether the user wants one. Do not offer a page as a closing question.

## Write the file

- **Reports and one-off output**: write to thread storage,
  `$BB_THREAD_STORAGE/reports/<name>.html`. This keeps the workspace clean.
- **Project docs the user wants in the repo**: write inside the workspace.
- `.html`, `.htm`, `.md`, and `.markdown` are accepted. Markdown is rendered
  with raw HTML off. Use HTML when you need charts or custom layout.
- One file is the default. Put CSS and JavaScript inline.
- **Reference local images by path. Do not base64-encode them yourself.**
  Write `<img src="img/chart.png">`, `url("bg.png")` in CSS, or
  `![Chart](img/chart.png)` in Markdown. Publishing reads each image and embeds
  it in the stored page, so it still works when shared.
  - Relative paths start at the page's folder. Absolute paths must be inside the
    workspace or thread storage. A path that leaves both is rejected.
  - PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG. Each image at most 5 MB.
  - `src`, `srcset`, `poster`, SVG `<image href>`, and CSS `url()` in `<style>`
    or `style=""` are read. Paths built in JavaScript are not.
  - A missing or oversized image fails the publish with a list of the bad
    paths. Fix them and publish again.
- Keep the file under 40 MB, including its images.
- Need a stylesheet, fonts, scripts as files, or several linked pages? Publish a
  folder instead. See [Publish a folder](#publish-a-folder).

Start from this skeleton:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Activation after launch</title>
</head>
<body class="auto">
<main class="page">
  <h1>Activation after launch</h1>
  <p class="lede">Verified teams enable on day one or not at all.</p>
  <div class="meta-line"><span>PostHog, through 22 Sep</span><span>v3</span></div>
  <h2>What changed</h2>
  <p>…</p>
</main>
</body>
</html>
```

Do not add a stylesheet link, a font, a reset, or `<script src>`. Pages
injects them.

## Publish

```bash
bb pages publish "$BB_THREAD_STORAGE/reports/activation.html" --label "Adds the funnel"
```

Or call the tool: `page_publish({ file: "reports/activation.html", source: "thread-storage", label: "Adds the funnel" })`.
The tool path is relative to its source (`workspace` is the default).

The result contains a directive of this form:

```text
::page{id="<page id>" version="<version id>"}
```

Copy the returned directive **exactly** onto its own line in your reply. Do not
put it in backticks or a code block. Do not invent ids.

The reader sees the page where the directive is. Do not announce it ("Here is
the report"), describe it, or restate its findings in your reply. Write only
what the page does not say, such as a caveat or a question for the user.

### Inline or card

`display` (CLI: `--display`) picks how the directive shows the page in chat.
The tool bakes it into the returned directive.

- **`inline`**: the page itself, borderless, on the thread background, as part
  of the reply. It is interactive and grows to fit its content. Use it for one
  chart, a small table, a diagram, a stat row, or a form.
- **`card`** (default): a framed preview of the top of the page, with a
  header. A click opens the full page in the panel. Use it for pages with tabs, a contents
  list, several sections, or more than about one screen of content.

Without `display`, a page with a `<form>` is inline and any other page is a
card. A card cannot send forms.

```text
::page{id="<page id>" version="<version id>" display="inline"}
```

An inline page takes the width of the reply: `.page`, `.page.wide`, and
`.page.dashboard` lose their max width and outer padding. Keep the page's
background on `body.auto` (or the matching `body.dark`) so it blends with the
thread. An inline page shows at its full height, however long, as part of the
reply.

An inline page reads as part of the reply, at chat text size. Start with the
content: no `h1`, lede, or meta line, since the reply already says what it is.
Use `h2` or `h3` only to split it into parts.

Use `folder` (CLI: `--folder`) for a logical subfolder such as `Reports/Weekly`.
The Pages library groups pages by project and folder. When shared, Here.now files
the Site under `Project / Reports/Weekly` (Here.now folders are flat).

### Find prior pages

In a fresh thread, call `page_browse` first when the user refers to an earlier
report or artifact without an id. It defaults to the current project and can
filter by exact `folder` or by a title `query`. Then use `page_lookup` with the
returned page id to inspect its complete version history.

### Versions

A new publish adds a version to an existing page when it matches one of these:

- **The same file path** in the same workspace or thread storage. This is the default.
- **`--key <name>`** (tool: `key`): a stable name such as `boost-daily`. Use it
  for automations and for runs that write the file somewhere new each time.
- **`--page <id>`** (tool: `pageId`): an explicit page id. Use it when the file
  moved or you are in another thread.

A different path with no key or page id makes a **new** page. If you meant to
update a page, pass `--page`. Unchanged bytes add no version.

- Panel feedback arrives as a message that starts with `Feedback on the page`.
  It carries the page ID. Make the change, then republish with that `pageId` so
  the page gets a new version instead of a second page.
- `--label` is the version note. Say what changed, for example "Adds Sep 22", not "update".
- `--title` overrides the title. By default the title comes from `<title>`, then the first `<h1>`, then the file name.
- `page_lookup` or `bb pages get` finds a page by id, key, or producer key.

### Publish a folder

A folder page is `index.html` plus the files it uses: images, CSS, fonts,
scripts, and other `.html` pages. Reference them with relative paths, such as
`img/before.png`, `css/site.css`, or `docs/details.html`.

```bash
bb pages publish "$BB_THREAD_STORAGE/reports/launch"
```

Or call the tool: `page_publish({ dir: "reports/launch", source: "thread-storage" })`.
A CLI path that does not end in `.html`, `.htm`, `.md`, or `.markdown` is a folder.

- `index.html` must be at the top of the folder. It is the page, its title, and its charts.
- Dotfiles, dot-folders, and `node_modules` are skipped.
- Limits: 200 files, 64 MB in total, and 40 MB for `index.html`.
- Paths must be plain relative names. Do not use a top-level `_page/` folder; Pages reserves it.
- The folder path is the page's identity, like a file path. Publishing it again
  replaces the whole file set in a new version. Unchanged files are stored once.
- Links between the folder's pages (`<a href="docs/details.html">`) open inside
  the BB preview. On a shared Here.now link they are normal site links.
- `bb pages pull <id> --out <dir>` writes a folder page back to disk. Without
  `--out`, `pull` prints a single-file page's HTML and refuses a folder page.
- Live `::inline-vis` previews show single files only. Publish a folder to see it.

In the BB preview, Pages rewrites relative references in HTML and CSS: `src`,
`href` on `<link>`, `<a>`, and `<area>`, `srcset`, `poster`, `url()`, and
`@import`. **Paths that scripts build at runtime are not rewritten**, and scripts
have no network, so `fetch("data.json")` fails. Put data the script needs inline
in a `<script type="application/json">` block.

## Live UI on a page

A page draws the same components as an `openui-lang` fence in chat. Read
`references/openui.md` for the language and the components.

- In Markdown, write an `openui-lang` fence.
- In HTML, put the program in a script tag:

  ```html
  <script type="text/openui-lang">
  root = Stack([Stats([Stat("Signups", 1240, "+12%", "up"), Stat("Churn", "2.1%")])])
  </script>
  ```

  The block draws where the tag is. Write `<\/script>` for a literal
  `</script>` inside a string.
- Pages adds the runtime only to pages that have a block.
- A page cannot send to the thread. Buttons, Forms, and other answer
  components show, but read-only. Use an HTML `<form>` (see Forms) when the
  reader must answer.
- Publishing runs each block's lookups once and saves the answers in the page:
  `Query("file")` inside the root the page came from (`changes` and the other
  git tools only for workspace pages), place names, photo searches, and the
  map tiles of each map's opening view. A Query the publish cannot read shows
  an error on the page. Publish again to refresh the data.
- Map tiles are saved as images. A reader who pans, zooms, or uses another
  width may see blank tiles. With Web lookups off in the Pages settings,
  maps and photos are not saved.

## Sandbox and CSP

Pages run in a sandboxed iframe with a strict Content Security Policy. A page
that breaks these rules looks fine on disk and blank in BB.

- **Inline scripts and styles work.** Tabs, filters, sorting, and toggles are fine.
- **No network from scripts.** `fetch`, XHR, WebSockets, and EventSource are blocked. Put the data in the file.
- **No `eval` and no `new Function`.** Libraries that compile code at runtime fail.
- **No remote scripts, stylesheets, or fonts.** Never load a library from a CDN.
- **Images and media** may be `https:`, `data:`, `blob:`, or files of a folder page. Local image paths in a single file are turned into `data:` at publish (see above).
- **Forms send to the thread** (see Forms below), from inline views and the panel. They never navigate. No access to the BB window, and no storage you can rely on.
- **Links** to `http:` and `https:` URLs open through BB, in the browser or
  a new tab. `#` links stay in the page.

## Forms

A `<form>` on a page sends its answers to the thread as your next message. Use
one when you need several answers at once: a choice between options, a
checklist to confirm, or a few fields to fill in. Do not use a form for one
yes-or-no question. Ask it in chat.

Publish a page with a form inline. `page_publish` does this by default when
the page has a `<form>`. A card preview cannot send; it only opens the panel.

```html
<form id="launch" data-title="Launch plan">
  <div class="field-row">
    <div class="field">
      <label for="owner">Owner</label>
      <input id="owner" name="owner" placeholder="Name">
    </div>
    <div class="field">
      <label for="date">Ship date</label>
      <input id="date" name="date" type="date">
    </div>
  </div>
  <fieldset>
    <legend>Rollout</legend>
    <div class="choices">
      <label><input type="radio" name="rollout" value="staged" checked> Staged <small>10%, then everyone</small></label>
      <label><input type="radio" name="rollout" value="all"> All at once</label>
    </div>
  </fieldset>
  <div class="field">
    <label for="notes">Anything else?</label>
    <textarea id="notes" name="notes"></textarea>
    <small>Optional.</small>
  </div>
  <div class="actions">
    <button name="decision" value="approve">Approve</button>
    <button name="decision" value="revise">Ask for changes</button>
  </div>
</form>
```

**Form classes.** The theme styles every input type: text, email, number,
date, time, `select`, `select multiple`, `textarea` (it grows with its text),
checkbox, radio, and range. Use these classes for layout:

- `.field` stacks a label, a control, and an optional `<small>` hint.
- `.field-row` puts fields side by side. It wraps on narrow pages.
- `.choices` turns radio or checkbox labels into tiles. `.choices.row` puts
  them in a row. A `<small>` in a tile is its description.
- `.actions` is the button row. The first submit button is solid. Later
  buttons, and `button.secondary`, are quiet. `button.danger` is red.
- Buttons outside a form, like Play buttons in a table row, get the same
  look. They are quiet; `button.primary` is solid. Do not style buttons
  yourself.
- `aria-invalid="true"` marks a field red. `required` fields turn red only
  after the user has touched them.

**Pickers.** A single `select`, a `date`, and a `time` field open a themed
picker instead of the browser's: a list, a month calendar, or a list of
times. The time list uses the field's `step` when it is 5 minutes or more,
else 15 minutes. `min` and `max` limit both. A `number` field gets − and +
buttons; hold one to repeat. The field stays the real input, so typing,
`value`, and the sent answer do not change. `select multiple`,
`datetime-local`, `month`, and `week` stay native. Put
`data-bb-pages-native` on a field, or on an element around it, to keep the
browser's control.

**How the form sends:**

- **Every named field is sent**, blank ones included: `input`, `select`, and
  `textarea`. Fields without a `name`, disabled fields, and file inputs are
  skipped.
- **Labels.** Each answer is sent under the label the user saw: `data-label`,
  then `aria-label`, then its `<label>`, then the `<legend>`, then the
  placeholder, then the name. Radio and checkbox groups use `data-label` or the
  `<legend>`.
- **Values.** A radio group sends the checked value. A single checkbox sends
  Yes or No. A checkbox group or a multi-select sends a list. Give choices a
  `value`; without one, the label text is sent.
- **Action.** Give buttons a `name` and `value` when they mean different
  things, like Approve and Ask for changes. The clicked button is sent as the
  action.
- **Title.** `data-title` names the form in the message. Without it, the
  form's `aria-label` or first heading is used.
- **Name.** Give each form an `id`. It is how a sent form is found again
  after a reload. Without one, the form's place on the page is used.
- **States.** The form gets `data-bb-pages-state`: `sending`, then `sent` or
  `error`. While sending, it is locked. Once sent, it stays locked with the
  user's answers, the clicked button stays marked, and the status line says
  "Sent to the thread." with an **Edit answers** button. Edit answers unlocks
  it so the user can send again. On error it unlocks and says why. Put an
  element with `data-bb-pages-status` in the form to choose where the status
  line goes; otherwise it goes in `.actions`, or at the end of the form.
- **Sent stays sent.** A sent form shows as sent after a reload, per thread.
  For a page this lasts for the page version. For a live file it lasts until
  the file changes.
- **Your own handling.** A form whose submit your script cancels
  (`event.preventDefault()`), or a form marked `data-bb-pages-manual`, is left
  to your script and sends nothing.

The answers go to the thread the page is shown in, as a queued message with
the page id, or the file name for a live `::inline-vis` file. Forms send from
inline pages, inline live files, and the page panel. A shared site does not
send; it tells the reader to open the page in BB. One thread takes at most ten
forms a minute.

When you republish a page after its form was answered, show the result and
drop the form, so the user does not answer twice.

## The theme

The theme is hem.so: Inter, quiet colour, weight 500 instead of bold, hairlines
instead of boxes. Use the theme for reports. Zero specificity is an implementation
detail, not permission to restyle it. Keep inherited typography and page widths.

**Light and dark.** Put `class="auto"` on `<body>`. The page then follows the
BB theme in the preview, with BB's own colours, fonts, and smaller type, and
the reader's system with the full theme when shared. `class="dark"`
forces dark. With no class the page is light. If you set a colour, use a token
so both themes keep working.

**Tokens** (use the existing values; do not reset root tokens for ordinary reports):

| Token | Use |
| --- | --- |
| `--bb-bg`, `--bb-surface` | page background, inset blocks |
| `--bb-text`, `--bb-strong`, `--bb-muted` | body text, headings, secondary text |
| `--bb-rule`, `--bb-line` | section hairline, table rows |
| `--bb-accent` | indigo; selection and chart series 1 only |
| `--bb-positive`, `--bb-negative`, `--bb-warning` | status colours |
| `--bb-chart-1` … `--bb-chart-6` | series colours |
| `--bb-measure`, `--bb-wide`, `--bb-dashboard` | 46rem, 62rem, and 80rem page widths |
| `--bb-space-tight`, `-group`, `-block`, `-section` | 0.5, 1, 1.5, 3 rem |
| `--bb-font-sans`, `--bb-font-mono` | font stacks |

### Author style checks

`page_check` and `bb pages check` fail for base-element resets, custom font families
and shorthand fonts, page-frame width resets, raw hex/rgb/hsl colours, numeric
weights at least 600 or bold, left accent rails, gradients and uppercase tracked
eyebrows. Findings include locations and theme replacements.
File publication still succeeds, with style warnings even for unchanged bytes.
Warnings do not create versions or change the public RPC/storage schema.
JSON publication results cap `styleIssues` at 50 and report `styleIssuesTotal`
and `styleIssuesOmitted`. Inherited font-family values and the two theme font
tokens (`var(--bb-font-sans)` / `var(--bb-font-mono)`) are allowed.
For a quiet separator, use `border-left:1px solid var(--bb-rule)` or
`border-inline-start:thin solid var(--bb-rule)`.

For art/mockups only, use `data-pages-style="custom"` on each custom `<style>`
block or inline-styled element. Scope CSS selectors to the mockup root.
The marker is exact and not inherited. A marker on `body` does not waive its
descendants. It waives only style lint, not script/resource/sandbox checks,
theme injection or rendering.

```html
<style data-pages-style="custom">
  .icon-mockup .tile { background:#1c1c1e; color:#fff }
</style>
<figure class="icon-mockup">
  <div class="tile" data-pages-style="custom" style="background:#1c1c1e">Icon study</div>
</figure>
```

Checks read original author `<style>` blocks and `style` attributes, including
folder HTML. They do not follow linked CSS, CSS loaded by JavaScript, or compute
the cascade. Markdown raw HTML stays escaped. No code is executed by style lint.

**Optional classes**:

- **Page width.** Every page is one of three widths. Pick by content:
  - `main.page`: narrow, 46rem. Articles, reports, plans, notes. The default.
  - `main.page.wide`: wide, 62rem. Wide tables and side-by-side comparisons.
  - `main.page.dashboard`: 80rem. Many charts in a grid.
  A page without `main.page` gets the narrow frame. Do not set your own page width.
- `nav.toc` is the table of contents. Put an empty `<nav class="toc"></nav>`
  right after the header. Pages fills it from the `h2`s (`data-depth="3"` adds
  `h3`s) and marks the section in view. Use it on long pages with four or more
  sections. Add `data-toc="skip"` to a block whose headings should stay out.
- `div.tabs` splits a page into views. Put one `<section data-tab="Name">` per
  tab inside it. Pages adds the tab row. `data-selected` on a section opens it
  first. Use tabs for parallel views of one subject (Overview / Funnel / Raw
  data), not to hide the main finding.
- `div.scroll` scrolls a wide table sideways with a quiet scrollbar.
- `div.data-table` is the sortable, virtualized table for large datasets. It
  accepts JSON columns and rows and renders only the visible rows. It works
  anywhere in a page, including as the only child of a tab section.
- `dl.stats` is a row of headline numbers, right under the header. One
  `<div>` per stat: `<dt>` label, `<dd>` value, optional `<dd class="delta positive">`.
  Colour the delta by what is good (`positive`/`negative`), not by direction.
  Three to five stats.
- `div.grid` lays charts side by side; columns fit the width. `.cols-2` or
  `.cols-3` fixes the count. Use it with `main.page.dashboard`.
- `div.compare` shows before/after or option A/B side by side. Each column opens
  with `<p class="compare-label">Before</p>`; add `positive`, `negative`, or
  `warning` for a dot. A materially downscaled image in a compare block becomes
  keyboard-accessible and opens in a full-screen lightbox.
- `p.lede` is the muted line under the `h1`.
- `div.meta-line` is the quiet metadata row: `<span>` items with a hairline above.
- `dl.list` is a label/content list (`dt` label, `dd` content).
- `div.note` is an inset note. Add `warning`, `danger`, `success`, or `info`, and
  start it with `<span class="tone">Watch</span>`, one tone word.
- `span.badge` is a small status word. Use it rarely.
- `td.num`, `th.num` right-align numbers.
- `ol.findings` lists findings: `<li><span class="sev important"></span><strong>Title</strong><span class="loc">path:12</span><p>…</p></li>`.

### Icons

Pages has its own icon set, MingCute: about 1,650 glyphs, each in a line
and a filled style. Write an empty `<i data-icon="name"></i>`. Pages swaps it
for an inline SVG in every view: inline, card, panel, and shared sites. Do not
paste SVG icons or load another icon set.

```html
<button class="primary"><i data-icon="send"></i>Send</button>
<li><i data-icon="check-circle" style="color: var(--bb-positive)"></i> Tests pass</li>
<h2><i data-icon="star-fill"></i> Highlights</h2>
```

- The icon is one em square on the text's line, in the text's colour. Size
  it with `font-size` and colour it with `color`.
- Familiar names work: `x`, `trash`, `edit`, `home`, `warning`, `external`,
  `more`, `settings`. Add `-fill` for the filled style. An unknown name shows
  nothing. Read `references/icons.md` for every name.
- An icon only decorates, so screen readers skip it. Give it `aria-label`
  when it stands alone and carries meaning, as in an icon-only button.
- Use icons to help scanning: a status, an action, a list of kinds. One per
  item at most. Do not decorate every heading.
- Markdown pages cannot use icons; they turn off raw HTML. Use an HTML page.

## Design rules

Write semantic HTML first: `h1`, `h2`, `p`, `ul`, `table`, `figure`,
`details`. Most pages need no `<style>` at all.

- One `h1`. It is the finding or the subject, not a slogan.
- Left-aligned text at the page measure. Group with whitespace and hairlines.
- Put the most important fact first. Put details in `<details>`.
- Wrap wide tables in `<div class="scroll">` so the page never scrolls sideways.
- Table cells show one line, like a spreadsheet. A long cell ends in an
  ellipsis; a tap or Enter shows all of it. Keep cells short. Add
  `class="wrap"` to a table only when every cell is prose to read in full.
  The `Table` component takes the same choice as its `wrap` argument.

### Image zoom

Large before/after screenshots inside `div.compare` automatically become
clickable when their intrinsic dimensions exceed their rendered size. The image
opens in a full-screen lightbox and can be closed with Escape, the close button,
or the backdrop.

Use `data-zoom` to opt another image into the same behavior when fine detail
matters. Do not add it to icons, logos, or small decorative images. Always write
useful `alt` text.

The image must be a file the page can load: in a folder page, put the
screenshots next to `index.html` (here in `img/`). In a single-file page, use a
`data:` URI or an `https:` URL.

```html
<div class="compare">
  <div>
    <p class="compare-label negative">Before</p>
    <img data-zoom src="img/before.png" alt="Settings page before the navigation cleanup">
  </div>
  <div>
    <p class="compare-label positive">After</p>
    <img data-zoom src="img/after.png" alt="Settings page after the navigation cleanup">
  </div>
</div>
```

### Data tables

Use a data table for interactive datasets, especially hundreds or thousands of
rows. Use a normal semantic `<table>` for small, static comparisons. Data
tables support 10,000 rows without putting 10,000 elements in the DOM.

```html
<div class="data-table" data-height="520" aria-label="Prospects">
  <script type="application/json">{
    "columns": [
      { "key": "name", "label": "Name", "type": "text", "width": 220 },
      { "key": "email", "label": "Email", "type": "email" },
      { "key": "status", "label": "Status", "type": "pill" },
      { "key": "arr", "label": "ARR", "type": "currency", "currency": "USD", "digits": 0 },
      { "key": "conversion", "label": "Conversion", "type": "percent", "digits": 1 }
    ],
    "rows": [
      {
        "name": "Acme",
        "email": "owner@example.com",
        "status": { "label": "Doing", "tone": "warning", "href": "https://www.linkedin.com/company/acme" },
        "arr": 125000,
        "conversion": 0.184
      },
      { "name": "Northstar", "email": "team@example.com", "status": { "label": "Done", "tone": "success" }, "arr": 98000, "conversion": 0.21 }
    ]
  }</script>
</div>
```

Every column is sortable. Types are `text`, `email`, `pill`, `currency`, and
`percent`. Currency and percent values are numbers; percent uses fractions
(`0.184` displays as `18.4%`). A pill is either a string or an object with
`label`, optional `tone` (`neutral`, `info`, `success`, `warning`, `danger`),
and optional HTTP(S) `href`. Linked pills open in a new tab. Column `width` is
pixels, clamped from 80 to 600. `data-height` is optional and clamped from 240
to 800 pixels.

The footer shows the visible row count and a filter button. Text and email
columns support partial, exact, and regular-expression matches. Pills use a
select built from their values. Currency and percent columns support greater
than and less than; percent filter input uses the displayed value (`20` means
`20%`). Active filters mark their column heading and update query parameters,
so the URL can be copied to reopen the same view. Give each table a stable
`id` when its filtered URLs will be shared.

To make the table a complete tab, place it directly inside a tab section:

```html
<div class="tabs">
  <section data-tab="Overview">…</section>
  <section data-tab="Data"><div class="data-table" id="all-data">…</div></section>
</div>
```

When a data table is the tab section's only child and has no `data-height`, it
automatically fills the remaining viewport height. Set `data-height` to keep a
fixed-height table instead.

Do not use these. They make a page look generated:

- coloured left rails or `border-left` accents;
- gradients;
- pills or rounded chips on every label;
- emoji as icons or section markers;
- centred layouts or centred text blocks;
- bold (`font-weight: 600+`); headings and `strong` are already weight 500;
- a border or box around every block;
- uppercase, letter-spaced eyebrows above headings;
- hero-size titles.

## Charts

Charts are HTML figures with Highcharts options as JSON. Pages loads its own
Highcharts (styled mode) only on pages that contain a chart. Colours and fonts
come from the theme, so charts follow light and dark. **Never load a chart
library from a CDN**, and never draw charts with another library.

```html
<figure class="chart">
  <div class="chart-title">CTA rate fell from 14.7% to zero in four days</div>
  <div class="chart-subtitle">Unique visitors who clicked the CTA, %</div>
  <script type="application/json">{
    "xAxis": { "categories": ["Sep 15", "Sep 16", "Sep 17", "Sep 18", "Sep 19", "Sep 20"] },
    "yAxis": { "title": { "text": "CTA rate" }, "labels": { "format": "{value}%" } },
    "tooltip": { "valueSuffix": "%" },
    "legend": { "enabled": false },
    "series": [{ "type": "line", "name": "CTA rate", "data": [9.1, 14.7, 2.9, 2.3, 0, 0] }]
  }</script>
  <figcaption>Sep 20 is partial.</figcaption>
</figure>
```

A stacked column chart:

```html
<figure class="chart" data-aspect="4/3">
  <div class="chart-title">Paid traffic carried the launch week</div>
  <div class="chart-subtitle">Visitors by source, thousands</div>
  <script type="application/json">{
    "chart": { "type": "column" },
    "xAxis": { "categories": ["Mon", "Tue", "Wed", "Thu", "Fri"] },
    "yAxis": { "title": { "text": "Visitors (k)" } },
    "plotOptions": { "series": { "stacking": "normal" } },
    "series": [
      { "name": "Paid", "data": [12, 14, 18, 22, 25] },
      { "name": "Organic", "data": [8, 9, 9, 10, 12] }
    ]
  }</script>
</figure>
```

Rules:

- The title states the finding, not the metric. The subtitle gives the measure, population, window, and units.
- The title, subtitle, and caption are HTML. Do not set Highcharts `title`, `subtitle`, or `caption`.
- Do not set colours or fonts. They are removed. To pick a colour, use
  `"colorIndex": 0`–`9` on a series or point.
- Formatters are strings only: `"format": "{value}%"`. Functions are rejected.
- No `url`, `href`, or `src` that points to `http`, `//`, or `javascript:`.
- At most 5,000 data points per chart and 20 charts per page. Aggregate first.
- Write `<\/` instead of `</` inside the JSON.
- `data-variant="simple"` hides numbers, ticks, and gridlines for illustrative
  shapes. `data-aspect="16/9"` (the default) sets the canvas shape.
- Any Highcharts series type works: line, area, column, bar, scatter, pie,
  heatmap, sankey, treemap, and more.

**Data table.** Every chart needs a readable data table for people and tools
that cannot see the chart. If the figure has no `<table>`, the runtime adds one.
To control it, add your own after the figcaption:

```html
<details><summary>Data table</summary><table>…</table></details>
```

If the same data already sits in a table right after the chart, add
`data-table="none"` to the `figure` so the runtime does not add a second one.

## Sharing

Sharing makes a public or restricted link. Ask the user first. Then call
`page_share`; BB asks the user to confirm. Never share a page without that confirmation.
