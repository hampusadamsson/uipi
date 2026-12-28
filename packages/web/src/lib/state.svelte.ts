import { SvelteMap } from "svelte/reactivity";
import {
  Conn,
  UipiClient,
  pathFor,
  hash8,
  hashFromPath,
  isPagePath,
  pageIdFromPath,
  SKILLS_PAGE,
  SCHEDULES_PAGE,
  SETTINGS_PAGE,
  type AttachedSession,
  type ConfigConflictView,
  type PageId,
  type RunState,
  type TranscriptEntry,
  type WebSocketLike,
  deriveTranscript,
} from "@uipi/client";
import { renderMarkdown } from "./markdown.js";
import type {
  AgentConfigSource,
  C2S,
  ConfigDoc,
  ConfigId,
  ModelInfo,
  ReloadWhat,
  Schedule,
  ScheduleId,
  ScheduleInput,
  ScheduleRun,
  SessionSummary,
  SkillInfo,
  UiEvent,
  UiNotification,
} from "@uipi/protocol";

export type { RunState, TranscriptEntry, AttachedSession, ConfigId, ConfigDoc };

/**
 * Ids of the top-level pages the app can route to (besides the session view).
 * Re-exported from the client's route module so the tab registry, the URL and
 * the adapter cannot disagree about which pages exist.
 */
export type { PageId };

/** The route each page id owns — the inverse of {@link pageIdFromPath}. */
const PAGE_PATHS: Record<PageId, string> = {
  skills: SKILLS_PAGE,
  schedules: SCHEDULES_PAGE,
  settings: SETTINGS_PAGE,
};

/**
 * True when the adapter's mirror already reflects `events`.
 *
 * Compared by length *and* ids: a bare length check misses a same-length change
 * (one notification consumed while another arrived in the same sync), and the
 * stale copy then re-presents an event the client already drained.
 */
function sameUiEvents(a: readonly UiEvent[], b: readonly UiEvent[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((e, i) => e === b[i] || e.id === b[i].id);
}

/**
 * Notifications the web UI drops instead of toasting.
 *
 * Suppression keys off the server-assigned `origin` tag, not the message text:
 * the extension owns the wording (and appends warning suffixes), and the server
 * is the only place that knows a notification was caused by a uipi command. A
 * status slot can't stand in for it — statuses mirror *state* (the active role)
 * and are
 * broadcast on their own schedule, so they say nothing about which notification
 * frames belong to the confirmation. The header chip already shows the role, so
 * `setRole` confirmations are pure noise here; anything an extension raises on
 * its own initiative (refusals, `/role keys`, config diagnostics) keeps toasting.
 */
export function isQuietNotification(e: UiEvent): boolean {
  // Errors and warnings always survive: they carry facts the chip cannot show
  // ("agent busy", "no API key for the role's model"). Only the clean
  // confirmation of a switch we initiated is noise.
  return e.kind === "notification" && e.origin === "setRole" && e.level === "info";
}

/**
 * Sidebar badge text for a session: the role name, or null when roleless.
 * Reads `SessionSummary.role`, so it works for sessions the server has never
 * materialized (archived rows) as well as live ones.
 */
export function sessionRoleText(s: SessionSummary): string | null {
  const role = s.role;
  return typeof role === "string" && role.trim() !== "" ? role : null;
}

/**
 * One row of the role picker: a role name, or one of the two affordances the
 * picker owns (`(none)` to clear, reload to re-read roles.json).
 *
 * `current` marks the row that matches the session's active role so the picker
 * can show where you are; it is display-only (no drift indicator, and no lock:
 * model/thinking overrides leave it alone).
 */
export type RolePickerItem =
  | { kind: "role"; label: string; role: string; current: boolean }
  | { kind: "none"; label: string; role: null; current: boolean }
  | { kind: "reload"; label: string; role: string | null; current: false };

/**
 * Picker rows for a freshly fetched name list plus the active role.
 *
 * Names come from `/role`'s own argument completions, so they already include
 * hidden roles (completions can't tell them apart). The server filtered the
 * extension's reserved words, so anything here is a real role name. Duplicates
 * are dropped defensively; order is the extension's (roles.json order), which is
 * the order the TUI shows them in.
 *
 * `current` is tri-state: a name, `null` for "roleless", or `undefined` for
 * "nothing chosen yet" — the landing before a pick, where pi's own default is
 * what will apply. `undefined` ticks no row, because none of them is the truth.
 *
 * `reload` adds the "re-read roles.json" row. A draft (the landing) has no
 * session to reload into, so it passes `false` and gets only the roles plus
 * `(none)`.
 */
export function rolePickerItems(
  names: string[],
  current: string | null | undefined,
  reload = true,
): RolePickerItem[] {
  const items: RolePickerItem[] = [];
  const seen: string[] = [];
  for (const name of names) {
    if (typeof name !== "string" || name.length === 0 || seen.includes(name)) continue;
    seen.push(name);
    items.push({ kind: "role", label: name, role: name, current: name === current });
  }
  items.push({ kind: "none", label: "(none)", role: null, current: current === null });
  if (reload) {
    items.push({
      kind: "reload",
      label: `reload roles.json, keep “${current ?? "none"}”`,
      role: current ?? null,
      current: false,
    });
  }
  return items;
}

/**
 * Svelte adapter over the UI-agnostic {@link UipiClient}.
 *
 * All protocol, reducer and command logic lives in `@uipi/client`; this class
 * only mirrors client state into Svelte reactivity (runes + SvelteMap) so
 * components re-render on change. A TUI would adapt the same client to its own
 * render loop instead — no protocol or reducer logic is duplicated there.
 */
export class UiState {
  readonly client: UipiClient;

  connected = $state(false);
  sessions = $state<SessionSummary[]>([]);
  recentDirs = $state<string[]>([]);
  /** the server's defaults for a new session ({@link UipiClient.defaults}) */
  defaults = $state<{ cwd: string; agentDir: string } | null>(null);
  models = $state<ModelInfo[]>([]);
  /** pi's skills for {@link skillsCwd} (user skills + `<cwd>/.pi/skills`) */
  skills = $state<SkillInfo[]>([]);
  /** the cwd the mirrored {@link skills} were discovered for */
  skillsCwd = $state<string | null>(null);
  /** every schedule the server knows, server-owned fields included */
  schedules = $state<Schedule[]>([]);
  /** cwd the skills page is scoped to: discovered cwd, else the newest recent dir */
  currentSkillsCwd(): string | null {
    return this.skillsCwd ?? this.recentDirs[0] ?? null;
  }
  activeId = $state<string | null>(null);
  /** which top-level view the URL names: a session view or one of the pages */
  page = $state<"sessions" | PageId>("sessions");
  /** config documents mirrored from the client, by id (reactive view) */
  configDocs = new SvelteMap<ConfigId, ConfigDoc>();
  /** documents whose last save lost an mtime race, by id */
  configConflicts = new SvelteMap<ConfigId, ConfigConflictView>();
  uiEvents = $state<UiEvent[]>([]);
  error = $state<string | null>(null);
  /**
   * The cwd the coming session will start in, or null for the server's default.
   *
   * Held here rather than in the composer because the sidebar's New and `/new`
   * both lead to the same landing and must agree about where it points; it is
   * cleared as soon as the session is created, so the next landing is back on
   * the default.
   */
  draftCwd = $state<string | null>(null);
  /**
   * What the landing picked before any session existed: the role, model and
   * thinking level the coming session will be created with.
   *
   * Held here, beside {@link draftCwd}, for the same reason: the pickers and
   * `startDraft` must agree about what the first prompt will run under, and
   * nothing may appear in a session list before the session exists. `role` is
   * tri-state — `undefined` leaves pi's own default (roles.json `active`) alone,
   * `null` asks for roleless, a string names a role. All three are cleared once
   * the session is created, so the next landing starts from the defaults again.
   */
  draftRole = $state<string | null | undefined>(undefined);
  draftModel = $state<{ provider: string; modelId: string } | null>(null);
  draftThinking = $state<string | null>(null);
  attached = new SvelteMap<string, AttachedSession>();
  runState = new SvelteMap<string, RunState>();
  liveEvents = new SvelteMap<string, unknown[]>();
  sentMessages = new SvelteMap<string, string[]>();
  contextTokens = new SvelteMap<string, number>();
  pendingModel = new SvelteMap<string, { provider: string; modelId: string }>();
  /**
   * Optimistic thinking-level echo, mirroring the client's. Cleared when the
   * server's `proto.sessionState` lands (see {@link sync}), since pi clamps the
   * request to the model's capabilities.
   */
  pendingThinking = new SvelteMap<string, string>();
  /**
   * Sessions whose last request failed and is being retried, with the attempt
   * counter pi reports. Without it a retrying run only says "thinking…" for up
   * to a minute, which is indistinguishable from a hang.
   */
  retry = new SvelteMap<string, { attempt: number; maxAttempts: number; message: string }>();
  /**
   * Each session's own display name, mirrored from the client. Kept beside
   * `attached`/`contextTokens` rather than read off `sessions`, because a rename
   * (a `/name` prompt, an extension) arrives as a `proto.sessionName` push and
   * must show up immediately — the summary list only catches up on a refresh.
   */
  sessionNames = new SvelteMap<string, string>();

  constructor() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    this.client = new UipiClient(
      new Conn({
        url: `${proto}://${location.host}/ws`,
        createSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
      }),
    );
    this.client.onChange(() => this.sync());
    // restore the session named by the URL on first connect and every reconnect
    this.client.onReady = async () => {
      await this.hydrateFromUrl();
      this.syncUrl();
    };
  }

  init() {
    this.syncPage();
    window.addEventListener("popstate", () => {
      this.syncPage();
      void this.hydrateFromUrl();
    });
    this.client.attach();
  }

  // ------------------------------------------------------- reads over client
  // NOTE: these must read the reactive mirrors below (SvelteMap / $state), not
  // `this.client` — the client is a plain object, so anything derived from it
  // would never invalidate. `sync()` is what pushes client state into these.

  stateOf(id: string | null): RunState {
    if (!id) return "idle";
    return this.runState.get(id) ?? "idle";
  }

  /** Optimistic model echo, else the attached model. */
  modelOf(sessionId: string | null): { provider: string; modelId: string } | null | undefined {
    // the draft has no session yet: its picker reads the landing's choice
    if (!sessionId) return this.draftModel ?? undefined;
    return (
      this.pendingModel.get(sessionId) ??
      (this.attached.get(sessionId)?.model as { provider: string; modelId: string } | null) ??
      undefined
    );
  }

  /**
   * Thinking level in effect: the optimistic echo, else the attached value.
   *
   * The echo exists so a click feels instant; it is cleared as soon as the
   * server's `proto.sessionState` arrives, because pi clamps a request to what
   * the model supports and the echoed value can be wrong.
   */
  thinkingLevelOf(sessionId: string | null): string | null | undefined {
    // the draft's picker reads the landing's choice, never a session's level
    if (!sessionId) return this.draftThinking ?? undefined;
    return this.pendingThinking.get(sessionId) ?? this.attached.get(sessionId)?.thinkingLevel;
  }

  /** Active role of an attached session, or null when roleless. */
  roleOf(sessionId: string | null): string | null {
    // the draft has no active role yet: `null` means "pi's default", which is
    // what the picker shows as (none) until the landing names one
    if (!sessionId) return this.draftRole ?? null;
    const role = this.attached.get(sessionId)?.role;
    return typeof role === "string" && role.trim() !== "" ? role : null;
  }

  /**
   * The role a picker should mark and show — the trap `roleOf` cannot answer.
   *
   * `undefined` means "nothing chosen": the landing before a pick, where pi's
   * own default (roles.json `active`) is what applies, so no row may be ticked
   * and the chip must say the choice is still open. A session has an active
   * answer by the time it is attached, so it never lands here as `undefined`.
   */
  roleChoiceOf(sessionId: string | null): string | null | undefined {
    if (!sessionId) return this.draftRole;
    return this.roleOf(sessionId);
  }

  /** The session's own name, or null when unnamed. */
  sessionNameOf(sessionId: string | null): string | null {
    if (!sessionId) return null;
    return this.sessionNames.get(sessionId) ?? null;
  }

  /** Discoverable slash commands (extension, prompt templates, skills) of a session. */
  commandsOf(sessionId: string | null): { name: string; description?: string }[] {
    if (!sessionId) return [];
    return this.attached.get(sessionId)?.commands ?? [];
  }

  /**
   * Slash-command autocomplete items: every discovered command with a leading
   * "/", plus the two the web UI itself implements (`/new`, `/compact`). Skill
   * and prompt-template entries pass through untouched — no role filtering.
   */
  slashItems(sessionId: string | null): string[] {
    const discovered = this.commandsOf(sessionId).map((c) => `/${c.name}`);
    // `/new` is intercepted client-side, `/compact` maps to pi.compact: neither
    // is a registered extension command, so the server cannot advertise them.
    const all = [...discovered, "/compact", "/new"];
    return all.filter((name, i) => all.indexOf(name) === i).sort();
  }

  transcript(sessionId: string): TranscriptEntry[] {
    const attach = this.attached.get(sessionId);
    if (!attach) return [];
    return deriveTranscript({
      messages: attach.messages ?? [],
      events: this.liveEvents.get(sessionId) ?? [],
      sentMessages: this.sentMessages.get(sessionId) ?? [],
    });
  }

  /**
   * HTML body for a transcript entry, or null when it should render as plain
   * text. Only what the *agent* wrote is markdown: the user's own message is
   * echoed back verbatim so it always looks exactly as typed, and system rows
   * (role switches, compaction) are single generated lines, not prose.
   */
  entryHtml(entry: TranscriptEntry): string | null {
    // Whitespace-only text is not prose: pi emits a `"\n\n"` text part beside a
    // tool call, and rendering it put an empty paragraph (and the leading glyph)
    // above every tool card.
    if (entry.kind !== "message" || entry.role !== "assistant" || entry.text.trim().length === 0) {
      return null;
    }
    return renderMarkdown(entry.text);
  }

  // ------------------------------------------------------------- commands

  async refreshSessions() {
    await this.client.refreshSessions();
  }

  async refreshModels() {
    await this.client.refreshModels();
  }

  /**
   * Re-run pi's skill discovery for the cwd the skills page is scoped to.
   *
   * `skillsCwd` is the cwd the mirrored list belongs to, so it wins; the
   * attached session's cwd and the most recent dir cover the case where nothing
   * has been discovered yet. No cwd at all means nothing to ask pi about.
   */
  async refreshSkills(cwd?: string): Promise<void> {
    const target = cwd ?? this.currentSkillsCwd() ?? this.attached.get(this.activeId ?? "")?.cwd;
    if (!target) return;
    await this.client.refreshSkills(target);
  }

  /**
   * Create, update or delete one of pi's skill files, then refresh the list.
   * The client's own refresh is skipped when nothing is attached, so the list is
   * re-read here explicitly — the Settings editor must not show a stale skill.
   */
  async writeSkill(
    op: "create" | "update" | "delete",
    name: string,
    frontmatter?: string,
    body?: string,
  ): Promise<void> {
    await this.client.writeSkill(op, name, frontmatter, body);
    await this.refreshSkills();
  }

  /**
   * Read one skill's real file so the editor can show its values instead of
   * guessing at them. Undefined means the read failed (missing skill, bad name).
   */
  async readSkill(name: string): Promise<{ frontmatter: string; body: string } | undefined> {
    return this.client.readSkill(name);
  }

  // ----------------------------------------------------------- schedules
  // Reads go through the {@link schedules} mirror (see the note above); these
  // wrappers only forward the commands, so the page owns no protocol logic.

  /** Re-read every schedule, server-owned fields (`nextRunAt`, history) included. */
  async refreshSchedules(): Promise<void> {
    await this.client.refreshSchedules();
  }

  /**
   * Create or overwrite one schedule. The server owns `id`, `nextRunAt`,
   * `lastRunAt` and `history`, so the returned schedule is its version.
   */
  async saveSchedule(input: ScheduleInput): Promise<Schedule> {
    const saved = await this.client.saveSchedule(input);
    this.sync();
    return saved;
  }

  async deleteSchedule(id: ScheduleId): Promise<void> {
    await this.client.deleteSchedule(id);
    this.sync();
  }

  /** Run one schedule now; the client re-fetches the list so history is current. */
  async runScheduleNow(id: ScheduleId): Promise<ScheduleRun> {
    const run = await this.client.runScheduleNow(id);
    this.sync();
    return run;
  }

  async newSession(
    cwd: string,
    agentDir?: string,
    setup?: {
      role?: string | null;
      model?: { provider: string; modelId: string };
      thinkingLevel?: string;
    },
  ) {
    await this.client.newSession(
      cwd,
      agentDir,
      ...(setup && Object.keys(setup).length > 0 ? [setup] : []),
    );
    this.syncUrl();
  }

  /**
   * The landing's send: create the session *and* prompt it, in that order.
   *
   * The landing shows no session until someone interacts with it, so the first
   * prompt is what makes one: a session is only recorded once something is sent.
   * The config dir is the server's own default — the landing carries no fields
   * for it, and nothing else in the UI creates a session with a caller-chosen
   * one. The cwd is the server's default too, unless the reader arrived from a
   * session's `/new` (see {@link draftCwd}).
   *
   * The role/model/thinking picked on the landing ride along with the create
   * (see {@link draftRole} / {@link draftModel} / {@link draftThinking}), so the
   * first prompt already runs under them rather than needing a second command
   * after the session exists.
   *
   * Rejects when the create is refused, so the composer can keep the prompt.
   */
  async startDraft(prompt: string): Promise<void> {
    const cwd = this.draftCwd ?? this.defaults?.cwd ?? "";
    const setup = {
      ...(this.draftRole !== undefined ? { role: this.draftRole } : {}),
      ...(this.draftModel ? { model: this.draftModel } : {}),
      ...(this.draftThinking ? { thinkingLevel: this.draftThinking } : {}),
    };
    // an untouched landing creates the session exactly as the server defaults
    // would: no setup argument, so nothing changes for the common case
    if (Object.keys(setup).length > 0) {
      await this.newSession(cwd, this.defaults?.agentDir || undefined, setup);
    } else {
      await this.newSession(cwd, this.defaults?.agentDir || undefined);
    }
    // one landing, one session: the next one starts from the default again
    this.draftCwd = null;
    this.draftRole = undefined;
    this.draftModel = null;
    this.draftThinking = null;
    // the client's own id, not the mirror: the create just answered with it and
    // the mirror catches up on the next sync — reading the mirror here would
    // call a successful create "no session" for one tick
    const id = this.client.activeId;
    // a create that reported no session has nowhere to send: the prompt would
    // vanish, so treat it as a failed send and let the composer keep it
    if (!id) throw new Error("the server created no session");
    // The create already rewrote the URL from the landing. Only a page route
    // (`/skills`, `/schedules`, `/settings`) is left alone by `syncUrl`, so
    // that is the one case that has to navigate explicitly.
    if (isPagePath(location.pathname)) this.goToSessionsPage();
    this.sendPrompt(id, prompt);
  }

  /**
   * Start a session for one skill: attach a fresh session in the cwd the user is
   * working in, then send the skill as an ordinary prompt.
   *
   * pi expands `/skill:<name>` into the skill block server-side, so nothing
   * skill-specific happens here — it is a plain prompt against a new session.
   */
  async startSkill(skill: { name: string }): Promise<void> {
    const cwd = this.attached.get(this.activeId ?? "")?.cwd ?? this.recentDirs[0];
    if (!cwd) return;
    await this.newSession(cwd);
    const id = this.activeId;
    if (!id) return;
    // syncUrl() leaves page routes alone, so navigate explicitly: the user must
    // land on the new session's chat with the run already streaming.
    this.goToSessionsPage();
    this.sendPrompt(id, `/skill:${skill.name}`);
  }

  async openSession(sessionFile: string) {
    await this.client.openSession(sessionFile);
    this.syncUrl();
  }

  async attach(sessionId: string) {
    await this.client.attachTo(sessionId);
    this.syncUrl();
  }

  detach(id: string) {
    this.client.detach(id);
    this.syncUrl();
  }

  /**
   * Return to the landing: the first screen, where no session exists yet.
   *
   * The attached sessions stay live in the server process (pi keeps them while
   * the browser is closed), so this only leaves their view — nothing is closed,
   * nothing is recorded, and the sidebar still lists them. The URL follows,
   * because the landing *is* `/` with nothing attached.
   *
   * `cwd` is the directory the coming session should start in, for the one case
   * that knows better than the server's default: `/new` typed inside a session,
   * where "a new one" means "another one here". Omitted means the default.
   */
  goToDraft(cwd?: string): void {
    this.client.detachAll();
    this.draftCwd = cwd?.trim() ? cwd.trim() : null;
    // the landing is `/` with nothing attached, so a page route has to be left
    if (location.pathname !== "/") history.pushState(null, "", "/");
    this.page = "sessions";
  }

  cmd(m: C2S): void {
    this.client.cmd(m);
  }

  /**
   * Role names for the picker, read fresh from the live session's `/role`
   * argument completions. Deliberately not mirrored into reactive state: names
   * can change under a hand-edited roles.json, so every picker open asks again.
   */
  roleNames(sessionId?: string): Promise<string[]> {
    return this.client.roleNames(sessionId);
  }

  sendPrompt(sessionId: string, text: string): void {
    this.client.sendPrompt(sessionId, text);
  }

  /**
   * Set (or clear, with an empty name) one session's display name. pi owns and
   * persists the name; this only forwards the command. The name itself reaches
   * the mirrors through `sync()` (the correlated reply and the broadcast).
   */
  async setSessionName(sessionId: string, name: string): Promise<void> {
    await this.client.setSessionName(sessionId, name);
    this.sync();
  }

  /** Ask pi to stop the run, settling an optimistic run pi never picked up. */
  abort(sessionId: string): void {
    this.client.abort(sessionId);
  }

  /** Optimistically show a manual compaction as busy until its events settle. */
  beginLocalCompaction(sessionId: string): void {
    this.client.beginLocalCompaction(sessionId);
  }

  /** Present and clear a UI event (extension dialog/select/notification). */
  consumeUiEvent(event: UiEvent): void {
    this.client.consumeUiEvent(event);
  }

  /**
   * Present and drain the oldest queued notification.
   *
   * Returns false when the queue holds none. The caller supplies `present` so the
   * adapter stays UI-agnostic (the web app toasts, a TUI would paint a line), and
   * lives here rather than in the component so the drain contract — exactly once, and
   * quiet ones silently — is testable without mounting Svelte.
   */
  drainNotification(present: (e: UiNotification) => void): boolean {
    const notif = this.uiEvents.find((e) => e.kind === "notification");
    if (!notif || notif.kind !== "notification") return false;
    if (isQuietNotification(notif)) {
      this.consumeUiEvent(notif);
      return true;
    }
    present(notif);
    this.consumeUiEvent(notif);
    return true;
  }

  respondUi(
    req:
      | { kind: "select"; sessionId: string; selectId: string }
      | { kind: "dialog"; sessionId: string; dialogId: string },
    value: unknown,
  ): void {
    this.client.respondUi(req, value);
  }

  clearError(): void {
    this.client.clearError();
  }

  // ------------------------------------------------------------- url sync

  private syncUrl(): void {
    // a page route owns the URL: only a session view may rewrite it
    if (isPagePath(location.pathname)) return;
    const url = this.client.activePath();
    if (location.pathname !== url) history.pushState(null, "", url);
  }

  /** Follow the browser URL: `/skills` and `/settings` are pages of their own. */
  private syncPage(): void {
    this.page = pageIdFromPath(location.pathname) ?? "sessions";
  }

  /** Navigate to a top-level page (the non-session views in App's `pages`). */
  goToPage(page: PageId): void {
    history.pushState(null, "", PAGE_PATHS[page]);
    this.page = page;
  }

  // ------------------------------------------------------------- config docs

  /**
   * Read one config document into the reactive mirror.
   *
   * The client keeps the doc and its mtime; this only forces the mirror to
   * refresh, so a component reading {@link configDocs} re-renders on the reply.
   */
  async loadConfig(id: ConfigId): Promise<void> {
    await this.client.loadConfig(id);
    this.sync();
  }

  /**
   * Write one document back. Conflicts and failures are the client's business
   * (`configConflicts` / `error` → toast), so nothing is thrown to the caller.
   */
  async saveConfig(id: ConfigId, text: string): Promise<void> {
    await this.client.saveConfig(id, text);
    this.sync();
  }

  /**
   * Re-read one config document on every live session, returning the ids that
   * were reloaded (empty when nothing was live, null when the reload failed and
   * the client already raised {@link error}). A save deliberately does not do
   * this on its own: pi reads config at session start, so reloading changes a
   * running agent mid-conversation and has to be asked for.
   */
  async reloadConfig(what: ReloadWhat): Promise<string[] | null> {
    const sessions = await this.client.reloadConfig(what);
    this.sync();
    return sessions;
  }

  /**
   * The agent config checkout, as last checked or applied.
   *
   * Held in the adapter rather than the client because it describes one server's
   * deployment, not conversation state: only the Settings card renders it.
   */
  agentSource = $state<AgentConfigSource | null>(null);

  /** Ask the server about the config repo; `fetch` consults the remote. */
  async checkAgentUpdate(fetch = true): Promise<AgentConfigSource | undefined> {
    const source = await this.client.checkAgentUpdate(fetch);
    if (source) this.agentSource = source;
    return source;
  }

  /**
   * Pull the config and reload live sessions. Returns the outcome, or undefined
   * when the server refused outright (already surfaced as {@link error}).
   */
  async applyAgentUpdate(): Promise<
    { applied: boolean; reloaded: string[]; source: AgentConfigSource } | undefined
  > {
    const res = await this.client.applyAgentUpdate();
    if (!res) return undefined;
    this.agentSource = res.source;
    this.sync();
    return res;
  }

  /**
   * Leave a page for the active session (or the default view).
   *
   * `replace` swaps the current history entry instead of pushing a new one: the
   * mobile page sheets close by *navigating*, and closing a sheet must not leave
   * a second entry for the back gesture to land on (which would reopen the page
   * the user just dismissed).
   */
  goToSessionsPage(replace = false): void {
    if (replace) history.replaceState(null, "", this.client.activePath());
    else history.pushState(null, "", this.client.activePath());
    this.page = "sessions";
  }

  /**
   * Restore the session named by the current URL, if any.
   *
   * Page routes (`/skills`) are not sessions: `openPath`/`hashFromPath` both
   * decline them, so this leaves their URL untouched.
   */
  async hydrateFromUrl(): Promise<void> {
    const opened = await this.client.openPath(location.pathname);
    if (opened) {
      this.syncUrl();
      return;
    }
    if (hashFromPath(location.pathname)) {
      // stale or not-yet-persisted session — land on the default view
      history.replaceState(null, "", "/");
    }
  }

  /** Exposed for tests / deep links: `/s/<hash>` for a session file. */
  static pathFor(sessionFile: string | null | undefined): string {
    return pathFor(sessionFile);
  }

  static hash8(path: string): string {
    return hash8(path);
  }

  // ------------------------------------------------ client → svelte mirror

  /** Mirror the framework-agnostic client state into Svelte reactivity. */
  private sync(): void {
    const c = this.client;
    this.connected = c.connected;
    this.sessions = c.sessions;
    this.recentDirs = c.recentDirs;
    this.defaults = c.defaults;
    this.models = c.models;
    this.skills = c.skills;
    this.skillsCwd = c.skillsCwd ?? c.active?.cwd ?? null;
    this.schedules = c.schedules;
    this.activeId = c.activeId;
    this.syncPage();
    for (const [id, doc] of c.configDocs) {
      if (this.configDocs.get(id) !== doc) this.configDocs.set(id, doc);
    }
    for (const id of [...this.configDocs.keys()]) {
      if (!c.configDocs.has(id)) this.configDocs.delete(id);
    }
    for (const [id, conflict] of c.configConflicts) {
      if (this.configConflicts.get(id) !== conflict) this.configConflicts.set(id, conflict);
    }
    for (const id of [...this.configConflicts.keys()]) {
      if (!c.configConflicts.has(id)) this.configConflicts.delete(id);
    }
    const events = c.getUiEvents();
    // keep the existing array when nothing changed so consumers' $effects don't
    // re-run on every unrelated sync (notifications are drained by id)
    if (!sameUiEvents(events, this.uiEvents)) this.uiEvents = [...events];
    this.error = c.error;

    for (const s of c.attachedSessionsList) this.attached.set(s.sessionId, s);
    for (const id of [...this.attached.keys()]) {
      if (!c.getAttached(id)) this.attached.delete(id);
    }
    for (const id of [...this.attached.keys()]) {
      this.runState.set(id, c.stateOf(id));
      // only replace when the reference actually changed, so a sync caused by
      // one session doesn't invalidate every other session's transcript
      const live = c.liveEvents(id);
      if (this.liveEvents.get(id) !== live) this.liveEvents.set(id, live);
      const sent = c.sentMessages(id);
      if (this.sentMessages.get(id) !== sent) this.sentMessages.set(id, sent);
      const ctx = c.contextTokens(id);
      if (ctx !== undefined) this.contextTokens.set(id, ctx);
      const pm = c.pendingModel(id);
      if (pm) this.pendingModel.set(id, pm);
      else this.pendingModel.delete(id);
      // the client drops its echo when the authoritative sessionState arrives,
      // so mirroring that drop is what lets a clamped level surface in the UI
      const pt = c.pendingThinkingLevel(id);
      if (pt) this.pendingThinking.set(id, pt);
      else this.pendingThinking.delete(id);
      const retry = c.retryOf(id);
      if (retry) this.retry.set(id, retry);
      else this.retry.delete(id);
      const name = c.sessionName(id);
      if (name) this.sessionNames.set(id, name);
      else this.sessionNames.delete(id);
    }
    // a detached session takes its name with it (the client drops it too), so a
    // later row cannot show a label that no longer belongs to anything
    for (const id of [...this.sessionNames.keys()]) {
      if (!this.attached.has(id)) this.sessionNames.delete(id);
    }
  }
}

export const ui = new UiState();
