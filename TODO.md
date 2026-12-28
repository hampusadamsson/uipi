# uipi — TODO

Web UI harness over the pi coding agent SDK. Local, single-user, no auth.
Personal daily driver. One config, two frontends: uipi never defines what pi
already defines.

## Shipped (v1)

Protocol / client / server / web split — `@uipi/protocol` (wire types only) →
`@uipi/client` (transport, session store, reducer, transcript projection) →
`@uipi/web` (Svelte adapter) + `@uipi/server` (Node, in-process pi SDK).

- Multi-session sidebar, one flat list newest-use-first (no project grouping),
  attach/re-attach, sessions live while browser is closed
- Per-session URLs (`/s/<hash8>`), durable deep links, refresh/back-button rehydration
- Streaming chat, tool-call cards with streamed bash output and diffs
- Model + thinking-level pickers, `/compact`, `@file` passthrough
- 127.0.0.1 only, pi-native JSONL persistence, pi's own auth
- pi 1.6.0 (`@earendil-works/pi-coding-agent` + `pi-ai`), so `models.json`
  providers — including a hand-written one like Bifrost — are first-class rows in
  the model picker with no uipi-side registration
- 650+ tests across 67 files, CI (typecheck/lint/format/test/build)

## Decided — pages in the web UI (skills)

**Invariant:** the skills page lists pi's skills. Discovery is pi's
`loadSkills`, invocation is pi's `/skill:<name>` expansion. uipi reads and
triggers — it never parses SKILL.md, never installs, never maps a skill to a
model.

- **Tabs, not a nav.** The header carries `Tabs` (Sessions | Skills) driven by a
  `pages` registry array in `App.svelte`; adding the second page is a data
  change plus one branch, not a layout rewrite.
- **The URL owns the page.** `/skills` is a real route (`SKILLS_PAGE`,
  `isPagePath` in `@uipi/client`'s route module), so the active tab is _derived_
  from `location.pathname` — no tab state variable to drift from the URL.
  `goToPage` / `goToSessionsPage` push history; `syncUrl` refuses to rewrite a
  page URL, so starting or attaching a session cannot silently kick you off the
  page.
- **Scope is a cwd, not a session.** The page lists what pi discovers for the
  **active session's cwd**: user skills from the agent dir plus project skills
  from `<cwd>/.pi/skills`, via pi's own `loadSkills` (`includeDefaults: true`).
  Fetched at startup (and on attach/reconnect) and re-fetched only when that cwd
  changes; a Refresh button re-runs discovery for the cwd on screen.
- **Cards.** Alphabetical by name, name plus description clamped to 3 lines, a
  muted `project` badge on project-scope cards only. Every discovered skill is
  shown, `disable-model-invocation` ones included — the page is a catalog, not a
  model-facing menu.
- **One click starts work.** A click creates a session in that cwd and
  immediately sends `/skill:<name>` as an ordinary prompt; pi expands it into the
  skill block server-side. So there is no draft/prefill step, no second config
  file, and no per-skill model mapping.
- **States.** No cwd → cards render disabled with a hint; empty list → "no skills
  found for `<cwd>`"; failures toast and leave the last good list in place.

### Protocol

```ts
// C2S — new. Same discriminant as the reply; only the reply carries `skills`.
| { type: "proto.skills"; cwd: string; agentDir?: string }

// S2C — new
| { type: "proto.skills"; skills: SkillInfo[] }

export interface SkillInfo {
  name: string;
  description: string;
  scope: "user" | "project";
}
```

### Shipped with skills (v1.2)

- Protocol: `proto.skills` request and reply, `SkillInfo`
- Server: `discoverSkills` answers from pi's `loadSkills` (agent dir +
  `<cwd>/.pi/skills`), collapses scope to `user` / `project`, sorted, display-only
  so a broken scan yields `[]` instead of an error
- Client: `refreshSkills`, `skillsCwd` tracking, re-fetch on cwd change at
  attach/reconnect, `proto.skills` reply folded into store state
- Web: `SkillsPage` (cards, project badge, count, Refresh, busy spinner), header
  `Tabs` with a `pages` registry, `SKILLS_PAGE` / `isPagePath` routing with the
  tab derived from the URL, `startSkill` = new session + `/skill:<name>` prompt
- Also in this pass: emoji swapped for lucide icons throughout the chrome, and
  model output in the transcript rendered as sanitized markdown (raw HTML
  escaped, link/image URLs vetted, GFM + `breaks: true`)
- Tests: `skills.test.ts` (discovery and scope collapse), `skills.svelte.test.ts`
  (adapter), `skills-page.svelte.test.ts` (cards, badge, click, no-cwd hint),
  markdown renderer + `Message` rendering

### Known limits (accepted)

- User skills are per-agent-dir, so a large collection floods the grid. No
  filter/search box yet — sorting and the cwd label are the only affordances.
- The one intermediate list ("Pages → Skills") is collapsed to a direct tab until
  a second page exists; the `pages` registry is ready for it.
- The first transcript row after a click is the full expanded SKILL.md body, not
  a chip. Collapsing it into `◆ skill: <name>` is a recorded follow-up.
- No per-skill arguments prompt: a skill that expects arguments opens the session
  and lets you type the follow-up yourself.
- Scope collapses to two buckets. `temporary` skills (`--skill` paths) and
  anything else read as `user`, because the UI has no third chip.

## Decided — settings and config editing

**Invariant:** uipi never defines what pi already defines. pi exports no roles,
sandbox or MCP config API, so this feature bends that rule once, deliberately,
and pays for it with an id allowlist and an mtime check.

- **A page, not a dialog.** `/settings` is a real route (`SETTINGS_PAGE`,
  `pageIdFromPath` in `@uipi/client`'s route module) rendered as a
  `SettingsPage` with a left sub-nav: General, Roles, Skills, Sandbox, MCP,
  Advanced. On mobile the same page renders inside a full-height sheet, opened
  from the views sheet (see _Mobile_ below); the route is still what decides
  it is showing. The tab comes from the same `pages` registry in `App.svelte`
  the skills page uses, so adding a page stays a data row plus one branch.
- **One list, two layouts.** Below `lg` the 144px section rail would be half a
  phone (and below `lg` the whole page is a sheet), so the same six sections
  become a horizontally scrolling chip strip above the pane; the rail stays in
  the DOM (`hidden` until `lg`) because it is the page's only nav landmark and
  the existing tests drive its buttons. Chips rather than a `Select`: a popover
  listbox inside a sheet fights the sheet for the bottom of the screen. This is
  one example of the rule in _Mobile_ below: a narrow screen gets a strip or a
  modal, never a fixed side rail on a form.
- **Deliberate exception to "pi defines it".** pi exports no roles/sandbox/mcp
  API — zero hits for those filenames in pi's `dist`, and `roles.json` is read by
  the user's own extension — so uipi **does** edit those files. But only against
  the documented schema, and a save always preserves unknown keys (the form
  spreads the parsed document, the skill writer merges raw frontmatter lines), so
  an extension that grows a field is not silently deleted from. `settings.json`
  is read and written the same way (opaque text, so pi's own normalisation cannot
  drop a key uipi did not understand), and is re-read through pi's own
  `settingsManager.reload()` where a session exists.
- **Allowlist: an id, never a path.** The browser names a `ConfigId`
  (`settings | roles | sandbox | mcp`). `CONFIG_FILES` is the only id → filename
  map and `configPath` the only producer of a path, `Object.hasOwn` guarded, so
  `auth.json`, `mcp-auth.json` and `sessions/` are unreachable by construction —
  not by a check someone has to remember.
- **Concurrency: echo the mtime.** Every load carries the document's `mtimeMs`;
  a save echoes it, and a file changed underneath answers `proto.configConflict`
  with the on-disk text instead of clobbering a hand edit (the form keeps the
  user's draft and offers a reload). Writes are atomic (tmp + rename) with a
  single `.bak`, taken before the replace.
- **Skills CRUD: user scope, slug only.** Create/update/delete/duplicate on user
  skills; the name is validated as a lowercase slug and the resolved path must
  stay inside `<agentDir>/skills/`. Delete names the exact file in a confirmation
  and removes only a skill dir it emptied. Project-scope skills are listed
  read-only: `proto.skillWrite` is user-scope only, and a same-named user skill
  would otherwise be written over.
- **Reload is explicit, never automatic.** A post-save strip offers "Reload
  sessions": `settingsManager.reload` for settings, the roles extension's own
  `/role reload` plus a `proto.sessionState` re-broadcast for roles,
  `resourceLoader.reload` for skills. `sandbox`/`mcp` get a note that pi reads
  them at session start instead. A save never reloads: that changes a running
  agent mid-conversation.
- **Advanced is read-only.** `zentui.json`, `subagents.json` and
  `web-search.json` are extension-owned; the section says so and edits nothing.

### Protocol

```ts
// C2S — new. Each request shares its reply's discriminant: the request names a
// document, the reply carries it.
| { type: "proto.configList" }
| { type: "proto.configGet"; docId: ConfigId }
| { type: "proto.configUpdate"; docId: ConfigId; mtimeMs: number; text: string }
| { type: "proto.reloadConfig"; what: ReloadWhat }
| {
    type: "proto.skillWrite";
    op: "create" | "update" | "delete";
    name: string;
    frontmatter?: string;
    body?: string;
  }
| { type: "proto.skillGet"; name: string }

// S2C — new
| { type: "proto.configList"; docs: { id: ConfigId; mtimeMs: number }[] }
| { type: "proto.configGet"; doc: ConfigDoc }
| { type: "proto.configUpdate"; doc: ConfigDoc }
| { type: "proto.configConflict"; docId: ConfigId; mtimeMs: number; text: string }
| { type: "proto.reloadConfig"; what: string; sessions: string[] }
| { type: "proto.skillWrite"; name: string }
| { type: "proto.skillGet"; name: string; frontmatter: string; body: string }

type ConfigId = "settings" | "roles" | "sandbox" | "mcp";
type ReloadWhat = "settings" | "roles" | "skills";

// `docId`, not `id`: S2CBase.id is the transport's correlation id and
// Conn.request stamps it onto the outgoing frame.
interface ConfigDoc {
  docId: ConfigId;
  mtimeMs: number;
  text: string;
}
```

### Shipped with settings (v1.3)

- Protocol: `ConfigId`, `ReloadWhat`, `ConfigDoc`, config/skill/reload messages
- Server: `config.ts` (id allowlist, list/read/write, shared
  `atomicWriteWithBackup`), `skills-write.ts` (slug + containment, create /
  update / delete / read, raw-line frontmatter merge), `reloadConfig` per live
  session with `broadcastSessionState` as one source for `proto.sessionState`
- Client: `configDocs` / `configConflicts` maps, `loadConfig` / `saveConfig` /
  `reloadConfig`, `writeSkill` / `readSkill` plus a forced skills re-fetch,
  `SETTINGS_PAGE` / `pageIdFromPath` / `PageId`
- Web: `SettingsPage` with sub-nav and per-section forms over one JSON draft,
  `JsonEditor` raw fallback, `ConfigSection` (load / save / revert / conflict
  banner), `SkillsSection` (list, edit, new, duplicate, delete, project read-only),
  `ReloadStrip`
- Tests: `config.test.ts` (allowlist, validation-before-write, conflict, backup),
  `config-transport.test.ts` (a correlated frame still resolves the named doc),
  `reload-config.test.ts` (per-target reload, one failure does not abort the
  rest), `skills-write.test.ts` (slug rule, preconditions, key preservation),
  client config/skill/reload cases, `settings-nav.svelte.test.ts`,
  `reload-strip.svelte.test.ts`

### Known limits (accepted)

- A skill's **body** is loaded on demand via `proto.skillGet`; the list is still
  pi's discovery output, so the editor shows guessed values until the read lands.
- `sandbox` and `mcp` are raw-JSON only — their nested per-tool maps have no form
  that covers them.
- No project-skill editing: project scope is listed, never written.
- No rename. A rename is delete + create, done by hand.

## Decided — the landing is a draft, not a form

**Invariant:** the first screen records nothing. uipi opens on a draft — a loader
until the socket is up, then a composer — and a session exists only once you
interact with it. Sending the first prompt is what creates one; leaving the page
untouched leaves no row, no file, and no session in the sidebar.

- **One composer, two jobs.** `InputBox` takes `sessionId: string | null`. Null
  is the draft: no run state, no `/compact`, and its Send calls
  `ui.startDraft(prompt)`, which creates the session in the server's defaults and
  then prompts it. A draft therefore cannot drift from a session composer —
  there is one component, so dictation, queued chips and autosizing behave
  identically before and after the first message.
- **The create dialog is gone.** It asked for a cwd and a config dir that the
  server already knows (`--cwd` / `UIPI_AGENT_DIR`, else `process.cwd()` /
  `~/.pi/agent`). Those two fields were the only reason a session could be
  created and then abandoned, which is exactly the row the landing must not
  leave. The defaults are now shown, not asked: the landing names the directory
  its first prompt will run in, and nothing else in the UI picks a cwd.
- **`/new` is the same landing.** Typed inside a session it points the draft at
  that session's cwd (`ui.draftCwd`, cleared once the session is created), so
  "new" keeps meaning "another one here" without the keystroke creating
  anything. In a draft it is a no-op on an empty field.
- **New leaves, it does not close.** `client.detachAll()` ends every
  subscription and keeps the sessions live in the server process — pi holds them
  while the browser is gone, and the sidebar still lists them. The URL becomes
  `/`, because the landing _is_ "nothing attached".
- **The landing picks what the first prompt runs under.** The three session
  pickers (role, thinking, model) sit on the landing itself, in a strip above
  the composer, and read/write the draft's own values — `ui.draftRole` (tri-state:
  unset = pi's `roles.json` default, `null` = roleless, a name), `ui.draftModel`,
  `ui.draftThinking`. Nothing is commanded before a session exists: the picks
  ride along on `proto.newSession` and the server applies them to the fresh
  session _before_ `proto.attached` is written, so the first prompt already runs
  under them and the header chips show the truth from the first frame. Order is
  role → model → thinking, because a role is a preset that sets both. A pick
  that cannot be applied (unknown model, bad level, no roles extension) is
  reported but never refuses the session — the prompt must not be lost. A draft
  has no `reload` row (nothing to run it in), and an unpicked role chip says
  "default" rather than "(none)", because pi's own default is what will apply.
  `proto.listModels` also answers with no live session now (composed from the
  agent dir, offline): otherwise the landing's model picker was empty until a
  session had been created once.
- **A failed create keeps the words.** The composer empties on Send (the prompt
  is on its way, and a second click must not create a second session) and puts
  the text back if the create is refused, so a rejected session never eats what
  was typed.
- **Not recorded until the create lands.** Nothing is optimistically added to
  the sidebar: the row appears with `proto.sessions` after the session exists,
  so a ghost "new session" row is impossible by construction.

## Decided — mobile layout (v2: modal-first)

**Invariant:** a narrow screen is not a squeezed desktop. Below `lg`, chrome is
not rearranged into smaller chrome — it becomes a **modal surface**. Nothing
scrolls sideways, no control is unreachable, no two modals are stacked, and the
URL still owns which page is showing.

- **One sheet primitive, two presentations.** `lib/components/ui/sheet` wraps
  bits-ui's `Dialog`, so every mobile surface gets the focus trap, Escape, a
  blocking backdrop, `aria-modal` and a labelled title for free — the parts a
  hand-rolled overlay forgets. `side="bottom"` is a bottom sheet (pages,
  pickers); `side="left"` is the sessions drawer. The sheet owns no open state:
  callers pass `open` and react to `onOpenChange`, so Esc, the backdrop, the X
  and the Android back gesture all funnel through one place.
- **Every dialog becomes a bottom sheet below `lg`.** `dialog-content.svelte`
  keeps its centred-card form at `lg`+ and slides up from the bottom edge on a
  phone, full width, rounded only at the top, `max-h-[92dvh]` with its own
  scroller. UI events, delete confirmations and the skills
  dialogs therefore match without any per-dialog work.
- **Navigation is a drill-down, not stacked sheets.** The views sheet shows the
  four destinations (Sessions / Skills / Schedules / Settings); picking a page
  replaces the list _in place_ with a back chevron. Stacking a second modal is
  how mobile apps get the "which X closes what" problem; one sheet with a back
  chevron is the pattern a phone user already knows.
- **The URL still owns the page.** Opening a page pushes its route; closing the
  sheet navigates back to the chat with `goToSessionsPage(true)` — a
  **replace**, so the back gesture cannot reopen the page that was just
  dismissed. A deep link to `/settings` lands with the sheet already up.
- **Sessions are a drawer.** The real `Sidebar` renders inside the left sheet
  (filter, groups, pinned active row all intact) — the mobile form of the same
  component, not a copy. New closes the drawer, because the landing it opens
  takes the whole screen.
- **One picker, two presentations.** `components/Picker.svelte` takes a trigger
  snippet and a body snippet: a popover anchored to its chip at `lg`+, a titled
  bottom sheet below it. Role/thinking/model all use it, so the two layouts
  render the same controls and cannot drift. Each list keeps its own bounded
  scroller (`max-lg:max-h-[55dvh]`) — inside a content-sized sheet "fill the
  space" would mean "however tall the list is".
- **Settings sections are a chip strip, not a `<Select>`.** A popover listbox
  inside a sheet fights the sheet for the bottom of the screen; six chips are
  one tap each, always visible, and show where you are without opening
  anything. The desktop rail stays in the DOM (`hidden` below `lg`) and both
  drive the same `section`. Schedules/skills hide their duplicated `<h1>`
  inside a sheet (`max-lg:sr-only`).
- **Save is sticky.** A long Roles form hides Save a screenful above the thumb,
  so the ConfigSection action row is `sticky bottom-0` below `lg` and an
  ordinary row at `lg`.
- **Rotation resets the modal flags.** The mobile tree unmounts at `lg`; an
  `$effect` clears `drawerOpen`/`navOpen` on the swap so widening and narrowing
  cannot pop a sheet open unasked. The _route_ survives a rotation, so a page
  sheet comes back on the page it was on.
- **`viewport.svelte.ts` is the only `lg` the JS knows.** A `resize`-driven
  `innerWidth` reader (not `MediaQuery`, which does not propagate a viewport
  that was already narrow at construction). Kept byte-identical to Tailwind's
  `lg`, so CSS and component tree cannot disagree.
- **No fixed side rail on a form.** The section rail, the roles list and the
  skills list all become a horizontal scroll strip above their form below `lg`,
  and a column at `lg`. The strip scroller declares
  `max-lg:flex-row max-lg:overflow-x-auto` and every row `max-lg:min-h-11`.
- **Touch, not pointer.** `@media (pointer: coarse)` sets a 44px floor on every
  control, on checkbox/radio _labels_ (the label is the hit area, the box grows
  to 22px), and 16px text on every field — the one size iOS will not zoom on.
  The floor is applied to `button` elements rather than `[data-slot="button"]`,
  because a picker's `Button` is a bits-ui trigger carrying `popover-trigger`
  as its slot.
- **Pinch-zoom stays.** `maximum-scale=1.0` was removed from the viewport meta;
  suppressing zoom-on-focus via that tag is not an accessibility trade worth
  making. Safe-area insets pad the title bar, the sheets and the input box.

Shipped with it: `mobile-nav.svelte.test.ts` (drawer, views drill-down, close
semantics, sheet a11y, pickers-as-sheets, rotation), rewritten
`settings-mobile-nav.svelte.test.ts` (six chips drive the same `section`, no
listbox), and `mobile-layout.svelte.test.ts` (no tab strip, Stop outside the
picker scroller, title bar identity, sticky save bar, checkbox touch row).
Verified in Chromium at 320/360/390/414/768/1024/1280/1440px across chat,
drawer, views, settings × 6 sections, skills, schedules and all three pickers:
no document overflow at any width, no control under 40px on a coarse pointer,
every sheet anchored to its edge with its footer in view, and the whole flow
(open page → back → close → browser Back) lands where it should without
stacking a second modal.

## Decided — per-message usage meta (v1.4)

**Invariant:** the numbers are the ones pi recorded on the message. uipi formats
and rounds them; it never estimates, back-fills or extrapolates.

- **A faint line, not a badge.** One row under each assistant message —
  `14:32 · 12.3s · 12.3 t/s · 12k ctx` — at `text-[10px]`,
  `text-muted-foreground/70`, `select-none`, no icon, border or hover. Data you
  can ignore, not a control. It only appears in the assistant branch, so a user
  message never shows one.
- **The message's own timestamp leads.** `AssistantMessage.timestamp` (unix ms,
  request start) is carried as `meta.timestampMs` and rendered by `fmtTime`
  (`packages/web/src/lib/format.ts`): `14:32` for today, `Nov 19 14:32`
  otherwise. It is pi's clock reading, not a session-start offset, and it is
  the one field that survives on its own — a legacy message with no usage still
  gets a time.
- **Duration is pi's, whole.** `durationMs` is `AssistantMessage.durationMs`:
  request start to response end, measured by pi with a monotonic clock, set on
  the stream's final message. It includes time-to-first-token and every pause
  between chunks.
- **tokens/sec is `output / durationMs`, because that is all pi gives.** pi
  exports no TTFT and no decode-time split (`Usage` carries counts, no timing),
  so a true decode rate is not derivable. Accepted consequence: on a long prompt
  the row reads low — it is end-to-end throughput, not generation speed.
- **Context is `input + cacheRead + cacheWrite`.** One helper,
  `contextTokensOf` in `@uipi/client`, sums it for both the transcript's
  `metaOf` and the session-wide counter, so the row and the header cannot
  disagree by construction. Missing fields count as zero; a message with all
  three missing has no context number.
- **Absent stays absent.** No `durationMs` → no duration and no t/s, never
  back-computed from `timestamp`; legacy and deferred messages show only what
  they carry. The row is also suppressed while the message streams, because the
  numbers are not final yet.
- `fmtCtx` (`packages/web/src/lib/format.ts`) keeps counts below 1k exact, so a
  small context cannot render as `0k ctx`.

## Decided — one prompt is one turn (grouped work)

**Invariant:** a transcript row is not the unit a reader thinks in. "I asked X,
this is what it said" is. So the work between a prompt and its answer folds into
one group, and only the answer is always on screen.

- **Positional, not heuristic.** A `user` message opens a turn and everything up
  to the next `user` message belongs to it — that is exactly pi's unit of work,
  since a prompt starts a run and a run cannot outlive its own settle. No model
  reasoning decides what belongs together.
- **The reply is defined, not guessed.** It is the last assistant entry in the
  turn that carries prose or a failure. A turn whose last step is a bare tool call
  has no reply yet, so nothing is shown as one and the group stays open — the run
  is being watched, not summarised.
- **The group is a projection.** `groupTurns(entries)` in `@uipi/client` folds
  the flat `deriveTranscript` output; it never mutates or re-orders it. A TUI
  gets the same grouping by calling the same function, and a frontend that wants
  no grouping simply renders the flat list.
- **Counts, never estimates.** `TurnStats` reports steps, tool calls, failed
  calls, thoughts, compactions, and the summed `durationMs`/`outputTokens` of the
  folded steps that reported them. The reply's own numbers are excluded: it
  renders its own meta row, and counting it twice would make the header and the
  row disagree about how long the turn took.
- **Collapsed is the standard.** The group starts closed — running or settled.
  There is no auto-open: the header is the live view of the work (its counts
  tick up and it pulses while the turn has no reply), so the body does not have
  to be open to be watchable. One rule, one starting state, no exceptions to
  remember.
- **Open state is per group, and per session.** The transcript keys each turn on
  `${sessionId}:${turn.id}` (`Chat.svelte`), so a switch builds fresh groups and
  every one of them starts collapsed. Keying on the prompt id alone let Svelte
  reuse a mounted group across sessions and carry its open state into a
  different conversation. Within one session a group's own toggle latches: what
  the reader opened stays open as the turn settles, and nothing re-opens what
  they closed.
- **No header when nothing was folded.** A prompt answered directly renders the
  prompt and the reply and nothing else — a plain question gains no control it has
  no use for.
- **One collapse boundary.** Steps inside the group render `expanded`, so a long
  intermediate message does not carry a second "show full message" toggle inside
  a group that is itself collapsible. A step's own reasoning row and tool cards
  keep their own behaviour, because those are the group's contents.
- **Rows after the reply stay visible** (`trailing`): a compaction or role
  switch that landed after the answer says something the reader did not ask for
  and should not have to click for.

### Shipped with it

- Client: `groupTurns`, `TranscriptTurn` / `TranscriptTurnBody` / `TranscriptLead`,
  `TurnStats`; exported from the package index
- Web: `TurnGroup.svelte` (header + `Collapsible`), `Chat.svelte` renders turns,
  `fmtTurnStats` / `fmtDuration` in `lib/format.ts`
- Tests: `turns.test.ts` (12 cases: split rules, reply detection, counting,
  trailing rows, lead rows, and a live-run composition through
  `deriveTranscript`), `turn-group.svelte.test.ts` (collapsed by default, the
  latch inside a session, summary text, no header when nothing folded,
  post-reply rows), `chat-last-message.svelte.test.ts` (grouped prompt through
  the real `ui` singleton: header counts, collapsed while running, and a session
  switch landing collapsed — mutation-checked against the key, which fails
  without `sessionId`), `format.test.ts` (`fmtTurnStats` ordering, zero
  omission, singularisation)

### Known limits (accepted)

- A turn is linear: a run that pi splits across several assistant steps is one
  group, but a `followUp` delivered mid-run starts no new turn (no user message is
  appended for it), so its work joins the turn it interrupted. That matches pi's
  own model — one prompt, one run — and a separate group would invent a boundary
  pi did not make.
- The header counts steps by assistant message, not by model iteration: pi emits
  one assistant message per iteration, so the two agree today, but a future pi
  that groups content differently would show a larger step count.
- No per-step filtering inside an open group ("show only failures"). The header
  counts them; reaching one means scrolling the group.

## Decided — dictation in the composer (v1.6)

**Invariant:** dictation is an input method with a visible deadline. It writes
words into whatever the reader is composing, and only sends on its own when the
reader has demonstrably stopped talking — with the countdown on screen and
cancellable. A prompt starts an expensive agent run, so nothing here is silent.

A phone assistant auto-submits after a pause and keeps listening. That shape is
right — hands-free use is the point — but it must not be allowed to surprise
anyone: the reader can always see the send coming and stop it, and any action of
their own (typing, pressing Send) supersedes it.

- **Auto-send is a visible deadline, not a hidden timer.** 2.5s after the last
  speech event (`SILENCE_MS`), the composer sends the transcript. While the
  countdown runs, `sending in Ns · keep editing` sits under the field: an
  offer, not an alarm (`role="status"`, `aria-live="polite"`). "keep editing"
  cancels; so does typing anything, so does pressing Send. The rule lives in
  `SpeechController` (`silenceMs` + `onSilence`/`onArmedChange`), not in the
  component, so it is testable without a DOM and a second frontend gets it free.
- **The clock is on speech, not on the recognizer.** Every result — interim or
  final — resets it, because waiting for a _final_ result would let a long
  unfinalised sentence fire mid-word. Silence before any speech never fires: an
  open microphone is not a prompt, and an idle tab must not send nothing.
- **A trailing interim is included.** The send text is `final + interim`, so the
  last word spoken before the pause is not dropped just because the recognizer
  had not committed it yet.
- **One fire per utterance.** The timer is single-shot; after it fires, dictation
  continues for the next prompt but nothing sends until something is said again.
- **It never outlives the reader's intent.** `stop()` and `dispose()` disarm, and
  a manual Send disarms as well as resetting — a stale "sending in 2s" under an
  empty field would be a lie about what the app is about to do.
- **Where it lives.** `packages/web/src/lib/speech.ts` is a framework-free
  controller over the Web Speech API; `lib/dictation.ts` is the thin browser
  adapter; `InputBox.svelte` owns the button. It is deliberately _not_ in
  `@uipi/client`: that package is DOM-free (the same reason `Conn` declares a
  structural `WebSocketLike`), and node/vitest has no `window.SpeechRecognition`.
- **The transcript is rebuilt, never appended.** Chrome re-finalises one
  utterance several times, each result a longer restatement (“no”, “no I'm
  not”, “no I'm not talking to you”). Appending deltas re-adds every prefix, so
  the whole utterance is rebuilt from `event.results` on every event and
  `mergeParts` collapses the overlapping finals one event can still carry.
- **The controller reports the whole run, not the session.** Chrome ends a
  recogniser after ~60s of silence and the replacement starts with an empty
  `results`; the committed text is therefore folded into a prefix and every
  update carries `{ final, interim }` cumulatively. The composer _replaces_ its
  dictated segment with that, which is what makes a restart invisible and
  unduplicated.
- **Typed text is preserved, and so is where it goes.** The dictated segment is
  a span of the composer's text (`dictatedAt` + `dictated`), so anything typed
  before or after survives. Dictation starts at the caret when the field is
  focused (editing mid-prompt) and appends when it is not — an unfocused
  textarea reports `selectionStart: 0`, and silently dictating over the front of
  an existing prompt is nobody's intent.
- **An utterance ends when its text leaves the composer.** Send (and `/new`) clears
  the field, and so does the reader deleting the dictated words; either way the
  dictated span is forgotten _and_ the recogniser is replaced. The recogniser's
  own `results` array is the only copy of what it heard, so a fresh instance is
  the only way to forget it — without that, the sent sentence came back
  prepended to the next prompt. A silent 60s restart is not an utterance end:
  the committed text is folded in and dictation keeps accumulating, because
  losing those words would be as wrong as duplicating them.
- **One recogniser at a time, released deliberately.** Every restart tears the
  old instance down (a reused one keeps its `results`), and `dispose()` on
  unmount lets the microphone go — a tab that keeps it open leaves the recording
  indicator on and blocks other apps.
- **Two different refusals, two different sentences.** An insecure origin (a LAN
  `http://` address) gets “dictation needs https:// or localhost”; a browser
  without the API gets “try Chrome, Edge or Safari”. One combined “unavailable”
  would send the reader to the wrong fix. Firefox is the common second case
  (no Web Speech API at all).
- **The button is a toggle beside Send, not a menu item.** `aria-pressed`
  reflects listening, the icon pulses while listening, and on an unsupported
  browser it is `disabled` with the reason as its label — a visible control that
  explains itself beats a hidden one that makes the feature look missing.
- **Failures are a note under the field, not a toast.** The reason dictation
  stopped belongs next to where it stopped, and the words already transcribed
  stay in the field: losing them is the one unforgivable outcome. A blocked mic,
  a missing mic, and a speech-service network error each say something
  actionable; `no-speech` and `aborted` are normal and say nothing.

### Shipped with it

- Web: `lib/speech.ts` (`SpeechController`, `mergeParts`, `detectSpeechEnv`,
  `speechBlocker`, the silence countdown), `lib/dictation.ts` (browser env +
  factory), the mic button and countdown in `InputBox.svelte`
- Tests: `speech.test.ts` (38 cases: merge rules, capability detection, rebuild
  not append, cross-restart accumulation, one recogniser per session, release on
  stop/dispose, the three error classes, transcript kept on stop, and 11
  auto-send cases — fires once, resets on every speech event, includes a
  trailing interim, never fires on silence alone, disarmed by the reader, off
  when `silenceMs` is 0),
  `input-box-dictation.svelte.test.ts` (18 cases: writes-then-sends, interim
  replaced, typed text preserved, caret vs append, unmount releases the mic,
  failure keeps the words, re-start does not double, the two utterance-boundary
  cases, and the countdown — shown, cancelled by "keep editing", cancelled by
  typing, cleared by a manual send)

### Known limits (accepted)

- **The silence window is not a setting.** 2.5s is a constant (`SILENCE_MS`). A
  per-user preference would need somewhere to live, and the honest place for a
  different feel is the constant.
- **Auto-send is always on for dictation.** There is no "dictate but do not
  send" mode: stopping the mic (or "keep editing") is that mode. A checkbox
  would be a second state to explain for a case the countdown already covers.
- **A long pause mid-sentence sends.** The clock is a silence window, not a
  thought detector; pausing ~2.5s to consider a clause sends what you have.
  "keep editing" is the recovery.

- **Chrome and Safari send audio to their vendor's speech service.** Transcribing
  offline would mean shipping a model and a WASM runtime; the browser API is the
  only zero-dependency option, and it needs internet.
- **Language is `en-US`.** Not a setting yet — it would be a per-server config the
  browser cannot override, and `LANG` on the composer is the honest place for it
  when someone needs another language.
- **No waveform or level meter.** The API exposes recognition events, not audio,
  so any meter would be a separate `getUserMedia` stream and a second microphone
  permission for decoration.
- **An interim guess is lost if dictation fails mid-sentence.** Only committed
  results are kept, which is the browser's own contract.
- **`@file` and slash autocomplete do not open during dictation.** They are
  keystroke-driven; a spoken `/compact` is sent as text, exactly as typing it
  without the autocomplete would be.

## Audit round (v1.4)

### Audited and fixed

- **Dead fork deleted.** `packages/web/src/lib/conn.ts` was a hand-copied `Conn`
  with no importer (the adapter uses `@uipi/client`), so it is gone and the
  client package's export list is the single surface.
- **One context formatter, three call sites.** `fmtCtx` replaces the inline
  formatters in `Message.svelte`, `Sidebar.svelte` and `App.svelte`. Kept
  because the < 1000 exact-count form is the better behaviour and one helper is
  one place to change — not a bug fix: the two header/sidebar call sites are
  guarded on a nonzero count, so neither ever rendered `0k ctx`.
- **One token sum.** `contextTokensOf` (`packages/client/src/usage.ts`) replaces
  the duplicated `input + cacheRead + cacheWrite` in `metaOf` and in
  `UipiClient`'s context counter.
- **No silent dead clicks.** A sidebar row's rejected `attach` / `openSession`
  now lands on `ui.error` (what `App.svelte` toasts) instead of an unhandled
  promise that looked like a dead row.
- **New tests:** `input-box.svelte.test.ts` (send + clear, Shift+Enter, empty
  box, `/new`, `/compact`, Stop vs Send), `sidebar.svelte.test.ts` (live vs
  archived row, both rejection paths), `config-conflict.svelte.test.ts` (banner,
  draft kept on conflict, reload clears it, another document untouched),
  `format.test.ts`.
- **Two tests that proved less than their names claimed were made real** (both
  mutation-checked: each now fails when its production line is broken):
  - `queued-chips.test.ts` "broadcasts to every subscriber" recorded only the
    first subscriber, so the claim was never tested. Both subscribers now record
    and their `proto.queues` frames must match.
  - the queue-clear case called `broadcastQueues` directly instead of going
    through its trigger. It now drives the production path: `proto.newSession` →
    `materialize()` → pi's `message_start` for the delivered user message.

### Deliberately not changed

- **The unimported `ui/` kit dirs are a kit, not dead code.**
  `alert-dialog`, `dropdown-menu`, `scroll-area`, `select`, `spinner`, `switch`
  and `tooltip` under `packages/web/src/lib/components/ui/` have no importer
  today. They are the vendored shadcn-svelte kit new work starts from; deleting
  them only means re-running the generator.
- **The styling assertions in `message-meta.svelte.test.ts` are regression
  pins.** `text-[10px]`, `text-muted-foreground/70`, `select-none`, and no
  border/hover/shadow _are_ the contract "faint line you can ignore"; loosening
  them lets a later refactor make the row loud.
- **The state-identity assertions in `state-adapter.svelte.test.ts` are pins
  too.** They assert the identity change that makes Svelte's `SvelteMap`
  notify — the original bug was a silent no-update-until-refresh, which equal
  values would not catch.

## Next (v2, not yet designed)

- Extension custom-widget portals (iframe/containers)
- Image/file upload from browser
- Usage cost display (per-message duration / t/s / context shipped in v1.4;
  per-message cost not)
- Browser-side directory tree picker for cwd
- Generic custom-entry rendering (`subagents`, todos, …) via the entry-renderer
  registry
- TUI or alternative client on the shared protocol
