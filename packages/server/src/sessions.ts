import { randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { C2S, ModelInfo, ReloadWhat, S2C, SessionSummary, SkillInfo } from "@uipi/protocol";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createAgentSessionRuntime,
  getAgentDir,
  loadSkills,
  SessionManager,
  type AgentSession,
  type AgentSessionRuntime,
} from "@earendil-works/pi-coding-agent";
import type { Model as PiModel } from "@earendil-works/pi-ai";
import {
  accepts,
  fetchProviderModels,
  toProviderModels,
  type DiscoveredModel,
  type ProviderDiscoveryConfig,
} from "./model-discovery.js";
import { ConfigConflictError, listConfigs, readConfig, writeConfig } from "./config.js";
import { describeSource, pullSource, resolveUpdate, type UpdateConfig } from "./agent-update.js";
import { ScheduleService } from "./schedules.js";
import { readSkill, writeSkill } from "./skills-write.js";
import { UiHost } from "./uihost.js";
import type { Send, Subscriber } from "./types.js";

/** The slice of pi's ModelRuntime this module touches for a catalog refresh. */
export type CatalogRefresher = {
  refresh: (opts: { allowNetwork?: boolean }) => Promise<unknown>;
};

/**
 * The slice of pi's ModelRuntime needed to register a discovery hook on a
 * provider, plus the read that hook needs to merge against what is curated.
 */
export type DiscoveryRuntime = CatalogRefresher & {
  getModels?: (providerId?: string) => readonly { id: string }[];
  registerProvider?: (providerId: string, config: unknown) => void;
};

/** How long a background network refresh suppresses the next one, per process. */
const REFRESH_THROTTLE_MS = 60_000;

/**
 * When this process last *started* a background network refresh (see
 * {@link refreshModelCatalogInBackground}). One timestamp for the whole process,
 * not per runtime: `materialize` builds a fresh runtime on every session create,
 * so anything keyed on the runtime is a new key every time and would never
 * throttle the `/v1/models` calls the window exists to suppress.
 */
let lastBackgroundRefreshAt = 0;

/**
 * The catalog this session can see right now, without waiting for the network.
 *
 * `createAgentSessionServices` builds the runtime with
 * `refresh({ allowNetwork: false })`, so a session inherits whatever catalog was
 * last written to disk by some other pi process. Re-reading it here (still
 * offline) means a session always sees at least what `models-store.json` knows,
 * even when the online pass below has not landed yet or fails.
 *
 * Failure is not fatal, which is why the catch only warns: pi collects
 * per-provider errors in the result instead of throwing.
 */
export async function refreshModelCatalog(runtime: CatalogRefresher | undefined): Promise<void> {
  await refreshCatalog(runtime, { allowNetwork: false });
}

/**
 * The online pass, awaited. Only tests (and {@link refreshModelCatalogInBackground})
 * call this: session create must never wait on it, because the `/v1/models`
 * endpoint takes longer than the per-provider timeout, so every awaited call
 * pays the full abort — ~9 s before the first message appeared on the landing.
 */
export async function refreshModelCatalogOnce(
  runtime: CatalogRefresher | undefined,
): Promise<void> {
  await refreshCatalog(runtime, { allowNetwork: true });
}

/**
 * Kick off the online refresh without waiting for it, at most once per
 * {@link REFRESH_THROTTLE_MS} per server process — regardless of how many
 * runtimes are created, since a fresh one is built on every session create.
 *
 * Without the network pass a provider's list can be days old: Bifrost once
 * served a bare `qwen/qwen3.5-9b` id whose upstream had since been renamed,
 * which it could no longer route, and every request for it failed with "could
 * not auto resolve a provider for the request". Firing it here (rather than
 * awaiting it in the create path) keeps that fix while letting the attach reply
 * go out immediately; the create reply carries the on-disk catalog and the live
 * one lands for the next refresh of the picker. The throttle keeps a burst of
 * creates — a drawer full of sessions, scheduled runs — from piling onto an
 * endpoint that already answers slowly.
 */
export function refreshModelCatalogInBackground(runtime: CatalogRefresher | undefined): void {
  if (!runtime || typeof runtime.refresh !== "function") return;
  const now = Date.now();
  if (lastBackgroundRefreshAt !== 0 && now - lastBackgroundRefreshAt < REFRESH_THROTTLE_MS) return;
  // Stamped before the call so two creates in the same tick cannot both fire.
  lastBackgroundRefreshAt = now;
  void refreshModelCatalogOnce(runtime);
}

async function refreshCatalog(
  runtime: CatalogRefresher | undefined,
  opts: { allowNetwork: boolean },
): Promise<void> {
  if (!runtime || typeof runtime.refresh !== "function") return;
  try {
    await runtime.refresh(opts);
  } catch (e) {
    console.warn(`model catalog refresh failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export type CreateRuntimeFn = typeof createAgentSessionRuntime;
interface LiveSession {
  id: string;
  cwd: string;
  /** agent dir pi resolved for this session (see resolveAgentDir) */
  agentDir: string;
  sessionFile: string | undefined;
  runtime: AgentSessionRuntime;
  session: AgentSession;
  uiHost: UiHost;
  subscribers: Map<Subscriber, true>;
  unsubscribe: () => void;
  createdAt: number;
}

/**
 * Owns live pi sessions and maps protocol ids to them.
 * Sessions persist via pi's own SessionManager JSONL files.
 */
export class SessionService {
  private live = new Map<string, LiveSession>();
  private byFile = new Map<string, string>();
  /** recent project dirs, `null` until first access (see {@link recentDirs}) */
  private recentDirsCache: string[] | null = null;
  /**
   * The agent dir the recents file was resolved to on first access. Pinned so a
   * list read from one `recent-dirs.json` is never written back into another when
   * a later live session changes what {@link agentDir} answers.
   */
  private recentDirsAgentDir: string | null = null;
  /** one scheduler per resolved agent dir: two on one file would both fire a run */
  private schedulers = new Map<string, ScheduleService>();
  private createRuntime: CreateRuntimeFn;
  /**
   * Startup defaults from `resolveDefaults` (already absolute), used as the
   * fallback wherever a request leaves the cwd or agent dir out. `undefined`
   * (tests, embedded use) means "fall back to process.cwd() / getAgentDir()".
   */
  private defaults:
    | {
        cwd: string;
        agentDir: string;
        /** providers whose live `/v1/models` should augment `models.json` */
        discovery?: ProviderDiscoveryConfig[];
      }
    | undefined;
  /** set by transport: broadcast to all clients; the initiative's own subscribers are skipped via identity */
  broadcast: (msg: S2C, initiator?: unknown) => void = () => {};
  /**
   * Where the agent config repo lives, when the deployment declares it.
   *
   * Deliberately not a request field: the browser asks to check or update, and
   * the server uses this — so a request can never point git at a URL of its
   * choosing (see agent-update.ts).
   */
  private updateConfig: UpdateConfig;
  /**
   * The most recent model catalog, cached so `proto.listModels` can answer with
   * no live session. Empty until a session has materialized once.
   */
  private knownModels: ModelInfo[] = [];

  constructor(
    createRuntime: CreateRuntimeFn = createAgentSessionRuntime,
    defaults?: {
      cwd: string;
      agentDir: string;
      discovery?: ProviderDiscoveryConfig[];
    },
    updateConfig: UpdateConfig = {},
  ) {
    this.createRuntime = createRuntime;
    this.defaults = defaults;
    this.updateConfig = updateConfig;
  }

  async handle(msg: C2S, reply: Send, _sub: Subscriber): Promise<void> {
    switch (msg.type) {
      case "proto.defaults": {
        // what main() booted with, so a client can show the dirs a session will use
        reply({ type: "proto.defaults", cwd: this.defaultCwd(), agentDir: this.defaultAgentDir() });
        break;
      }
      case "ui.dialogResponse":
      case "ui.selectResponse": {
        const kind = msg.type === "ui.dialogResponse" ? "dialog" : "select";
        const id =
          msg.type === "ui.dialogResponse"
            ? (msg as { dialogId: string }).dialogId
            : (msg as { selectId: string }).selectId;
        const value =
          msg.type === "ui.dialogResponse"
            ? (msg as { value: unknown }).value
            : (msg as { index: number | null }).index;
        this.live.get(msg.sessionId)?.uiHost.response(kind, id, value);
        break;
      }
      case "proto.listSessions": {
        await this.replySessions(reply);
        break;
      }
      case "proto/recentDirs": {
        reply({ type: "proto.recentDirs", dirs: this.recentDirs().map((d) => ({ path: d })) });
        break;
      }
      case "proto.skills": {
        // same resolution as proto.skillGet/skillWrite/config*: the live session's
        // agent dir wins, `agentDir` is only the no-live-session fallback, so the
        // list and the editor can never address different directories
        reply({
          type: "proto.skills",
          skills: discoverSkills(msg.cwd, this.agentDir(msg.agentDir)),
        });
        break;
      }
      case "proto.reloadConfig": {
        await this.reloadConfig(msg.what, reply);
        break;
      }
      case "proto.skillWrite": {
        await this.replyWithAgentDir(reply, async (agentDir) => {
          await writeSkill(agentDir, msg.op, msg.name, msg.frontmatter, msg.body);
          return { type: "proto.skillWrite", name: msg.name };
        });
        break;
      }
      case "proto.skillGet": {
        await this.replyWithAgentDir(reply, async (agentDir) => {
          const { frontmatter, body } = await readSkill(agentDir, msg.name);
          return { type: "proto.skillGet", name: msg.name, frontmatter, body };
        });
        break;
      }
      case "proto.configList": {
        await this.replyWithAgentDir(reply, async (agentDir) => ({
          type: "proto.configList",
          docs: await listConfigs(agentDir),
        }));
        break;
      }
      case "proto.configGet": {
        await this.replyWithAgentDir(reply, async (agentDir) => ({
          type: "proto.configGet",
          doc: await readConfig(agentDir, msg.docId),
        }));
        break;
      }
      case "proto.configUpdate": {
        await this.replyWithAgentDir(reply, async (agentDir) => ({
          type: "proto.configUpdate",
          doc: await writeConfig(agentDir, msg.docId, msg.mtimeMs, msg.text),
        }));
        break;
      }
      case "proto.scheduleList": {
        try {
          reply({ type: "proto.scheduleList", schedules: this.scheduleService().list() });
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "proto.scheduleSave": {
        try {
          reply({
            type: "proto.scheduleSave",
            schedule: this.scheduleService().save(msg.schedule),
          });
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "proto.scheduleDelete": {
        try {
          this.scheduleService().remove(msg.scheduleId);
          reply({ type: "proto.scheduleDelete", scheduleId: msg.scheduleId });
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "proto.scheduleRunNow": {
        try {
          const run = await this.scheduleService().runNow(msg.scheduleId);
          reply({ type: "proto.scheduleRun", scheduleId: msg.scheduleId, run });
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "proto.newSession": {
        await this.newSession(msg, reply, _sub);
        break;
      }
      case "proto.openSession": {
        await this.openSessionFile(msg.sessionFilePath, reply, _sub);
        break;
      }
      case "proto.attach": {
        await this.attach(msg.sessionId, reply, _sub);
        break;
      }
      case "proto.detach": {
        this.detach(msg.sessionId, _sub, reply);
        break;
      }
      case "proto.setRole":
      case "proto.roleNames":
      case "proto.setSessionName": {
        // session commands that happen to live in the proto.* namespace.
        // `proto.roleNames` is the one that also answers without a session (the
        // schedules form has no live agent to ask), so it is not gated on one.
        if (msg.type === "proto.roleNames" && !msg.sessionId) {
          reply({
            type: "proto.roleNames",
            sessionId: null,
            names: await roleNamesFromConfig(this.agentDir()),
          });
          break;
        }
        await this.handleSessionCmd(msg as C2S & { sessionId: string }, reply);
        break;
      }
      case "proto.agentUpdateCheck": {
        try {
          const resolved = await resolveUpdate(this.agentDir(), this.updateConfig);
          const source = await describeSource(resolved, { fetch: msg.fetch !== false });
          reply({ type: "proto.agentUpdate", source, applied: false, reloaded: [] });
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "proto.agentUpdateApply": {
        try {
          const resolved = await resolveUpdate(this.agentDir(), this.updateConfig);
          const { source, moved } = await pullSource(resolved);
          // A failed pull carries its reason in `source.error`; report it as the
          // answer rather than a protocol error so the UI can show what git said
          // (diverged history, no network) next to the version it is still on.
          if (source.error) {
            reply({ type: "proto.agentUpdate", source, applied: false, reloaded: [] });
            break;
          }
          // Only a real change is worth disturbing running agents for.
          const reloaded = moved ? await this.reloadEverything() : [];
          reply({ type: "proto.agentUpdate", source, applied: moved, reloaded });
          // Push the new state to every connected client, not just the one that
          // asked: the role list, skills and commands may all have changed.
          void this.replySessions(reply);
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "proto.listModels": {
        // The catalog is a property of the agent config, not of one session, but
        // the only handle on it used to be "the first live session" — so a
        // freshly loaded tab with no session open got an empty picker and no
        // explanation. Cache the last answer and serve it, so the list survives
        // closing the last session.
        const first = [...this.live.values()][0];
        if (first) {
          this.knownModels = listSessionModels(first.session);
        } else if (this.knownModels.length === 0) {
          // No session has ever materialized in this process, but the landing's
          // model picker is shown *before* any session exists: build the catalog
          // from the agent dir itself, on the same `models.json` +
          // `models-store.json` pi would read, so the first prompt can pick a
          // model rather than face an empty list.
          this.knownModels = await this.listConfiguredModels();
        }
        reply({ type: "proto.models", models: this.knownModels });
        break;
      }
      default:
        reply({
          type: "proto.error",
          message: `unknown message ${(msg as { type?: string }).type}`,
        });
    }
  }

  /**
   * The usable model catalog with no live session to ask.
   *
   * Only reached before the first session of this process (see
   * `proto.listModels`): builds cwd-bound services for the default agent dir —
   * the same `models.json` + `models-store.json` + extension providers a
   * session would compose — and reads their available snapshot. Offline
   * (`allowNetwork: false`), because a landing that blocks on a provider's
   * network refresh is worse than a list of what the cache already knows.
   *
   * Any failure yields `[]`: the picker stays usable and a session's own attach
   * refresh will fill it.
   */
  private async listConfiguredModels(): Promise<ModelInfo[]> {
    try {
      const services = await createAgentSessionServices({
        cwd: this.defaultCwd(),
        agentDir: this.defaultAgentDir(),
      });
      installModelDiscovery(
        services.modelRuntime as unknown as DiscoveryRuntime,
        this.defaults?.discovery,
      );
      await services.modelRuntime.refresh({ allowNetwork: false });
      return listModelInfos(services.modelRuntime);
    } catch {
      return [];
    }
  }

  /**
   * Make every live session pick up whatever is on disk now.
   *
   * A config pull replaces files wholesale (roles.json, skills/, extensions/,
   * prompts/), so this is the broad form of {@link reloadConfig}: pi's own
   * resource loader re-reads extensions/skills/prompts, the settings manager
   * re-reads settings.json, and the roles extension re-reads roles.json and
   * re-applies the active role. Each target's own reload is used rather than a
   * bespoke re-read, because those are the paths pi itself trusts.
   *
   * One failing session must not abort the rest — a single live agent wedged on
   * a bad file should not stop the others from updating. Returns the ids that
   * took the new config, so the caller can say how many actually moved.
   */
  private async reloadEverything(): Promise<string[]> {
    const reloaded: string[] = [];
    for (const s of [...this.live.values()]) {
      try {
        await s.session.settingsManager.reload();
        await s.session.resourceLoader.reload();
        await s.session.prompt("/role reload");
        this.broadcastSessionState(s);
        reloaded.push(s.id);
      } catch (e) {
        console.warn(
          `could not reload config for session ${s.id}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    return reloaded;
  }

  /**
   * Re-read one config document on every live session.
   *
   * Explicit by design: pi reads its config at session start, so reloading is
   * never implicit on save — a silent reload would change a running agent
   * mid-conversation. One failing session must not abort the rest: the others
   * still get reloaded and are reported, and only a request where *every* target
   * failed answers `proto.error`.
   */
  private async reloadConfig(what: ReloadWhat, reply: Send): Promise<void> {
    const targets = [...this.live.values()];
    const reloaded: string[] = [];
    let lastError: unknown;
    for (const s of targets) {
      try {
        await this.reloadOne(s, what);
        reloaded.push(s.id);
      } catch (e) {
        lastError = e;
      }
    }
    if (targets.length > 0 && reloaded.length === 0) {
      reply({ type: "proto.error", message: String(lastError) });
      return;
    }
    reply({ type: "proto.reloadConfig", what, sessions: reloaded });
  }

  private async reloadOne(s: LiveSession, what: ReloadWhat): Promise<void> {
    switch (what) {
      case "settings":
        await s.session.settingsManager.reload();
        break;
      case "roles":
        // the roles extension owns roles.json: its own `/role reload` re-reads
        // the file and re-applies the active role, so uipi only asks.
        await s.session.prompt("/role reload");
        // the role (and the model/tools a role presets) may have moved: restate
        // the whole runtime state from history, exactly like a switch does
        this.broadcastSessionState(s);
        break;
      case "skills":
        await s.session.resourceLoader.reload();
        break;
    }
  }

  /** Full runtime state of one session, as `proto.sessionState` carries it. */
  private sessionStateMsg(s: LiveSession): S2C {
    return {
      type: "proto.sessionState",
      sessionId: s.id,
      role: mirrorActiveRole(s.session, s.agentDir),
      name: s.session.sessionName ?? null,
      model: sessionModelRef(s.session),
      thinkingLevel: String(s.session.thinkingLevel ?? ""),
      tools: [...s.session.getActiveToolNames()],
      commands: discoverCommands(s.session),
    };
  }

  /** Restate one session's runtime state to its subscribers. */
  private broadcastSessionState(s: LiveSession): void {
    const msg = this.sessionStateMsg(s);
    for (const sub of s.subscribers.keys()) {
      try {
        sub.send(msg);
      } catch {
        /* dead subscriber */
      }
    }
  }

  /**
   * Tell this session's subscribers that its display name changed.
   *
   * A dedicated frame, not a whole `proto.sessionState`: the name is the only
   * thing a rename touches, and the sidebar (`proto.sessions`) is refreshed
   * separately by `replySessions`.
   */
  private broadcastSessionName(s: LiveSession, name: string | null): void {
    const msg = { type: "proto.sessionName" as const, sessionId: s.id, name };
    for (const sub of s.subscribers.keys()) {
      try {
        sub.send(msg);
      } catch {
        /* dead subscriber */
      }
    }
  }

  /**
   * The agent dir the agent-dir routes work on.
   *
   * One resolution for `proto.skills`, `proto.skillGet`, `proto.skillWrite` and
   * `proto.config*`: the first live session's agent dir, falling back to the
   * request's optional `agentDir` and then to the configured default (see
   * {@link defaultAgentDir}). Those routes carry no
   * sessionId, so `[...live.values()][0]` is the same "first live session" choice
   * `proto.listModels` makes. Returning one value here is what keeps the skills
   * list and the skill editor in agreement — resolving them separately is how
   * they drifted apart before.
   */
  private agentDir(requested?: string): string {
    return (
      [...this.live.values()][0]?.agentDir ??
      (requested && requested.trim() ? resolveAgentDir(requested) : this.defaultAgentDir())
    );
  }

  /**
   * The agent dir for a request that names none: the one the server was started
   * with, else pi's own default. Absolute, because `main()` resolves it.
   */
  private defaultAgentDir(): string {
    return this.defaults?.agentDir ?? getAgentDir();
  }

  /** The cwd for a request that names none (empty/blank counts as none). */
  private defaultCwd(): string {
    return absoluteCwd(this.defaults?.cwd);
  }

  /**
   * Start the scheduler for one agent dir and hand it back to the caller.
   *
   * `main.ts` uses this for pi's default agent dir so cron jobs fire with no
   * client connected; the returned service is the one {@link shutdown} stops.
   */
  startSchedules(agentDir?: string): ScheduleService {
    return this.scheduleService(agentDir);
  }

  /**
   * The schedule store for one agent dir, created and started on first use.
   *
   * Keyed by the resolved dir so one `schedules.json` has exactly one timer loop;
   * resolution is {@link agentDir}'s, like every other agent-dir route.
   */
  private scheduleService(agentDir?: string): ScheduleService {
    const dir = this.agentDir(agentDir);
    const existing = this.schedulers.get(dir);
    if (existing) return existing;
    const svc = new ScheduleService({
      agentDir: dir,
      createRun: async (schedule) => {
        // A triggered run is an ordinary session: nobody is attached (no browser
        // asked for it), so it surfaces through listAllSessions like any other.
        // Errors must propagate: runNow turns a throw into status "error".
        const live = await this.materialize(schedule.cwd, undefined, schedule.agentDir ?? dir);
        if (schedule.role) await live.session.prompt(`/role ${schedule.role}`);
        await live.session.prompt(schedule.prompt);
        return { sessionId: live.id, sessionFile: live.sessionFile };
      },
    });
    svc.start();
    this.schedulers.set(dir, svc);
    return svc;
  }

  /**
   * Run one agent-dir operation against {@link agentDir}.
   *
   * Conflicts answer `proto.configConflict` (the UI can diff/reload) instead of
   * `proto.error`; every other failure is an ordinary error reply, so such a
   * request can never reject this `void`-invoked handler.
   */
  private async replyWithAgentDir(
    reply: Send,
    op: (agentDir: string) => Promise<S2C>,
  ): Promise<void> {
    const agentDir = this.agentDir();
    try {
      reply(await op(agentDir));
    } catch (e) {
      if (e instanceof ConfigConflictError) {
        reply({
          type: "proto.configConflict",
          docId: e.doc.docId,
          mtimeMs: e.doc.mtimeMs,
          text: e.doc.text,
        });
      } else {
        reply({ type: "proto.error", message: String(e) });
      }
    }
  }

  async handleSessionCmd(msg: C2S & { sessionId: string }, reply: Send): Promise<void> {
    const s = this.live.get(msg.sessionId);
    if (!s) {
      reply({ type: "proto.error", message: `no such live session ${msg.sessionId}` });
      return;
    }
    switch (msg.type) {
      case "pi.prompt": {
        // pi runs extension commands *immediately, even during streaming* (see
        // AgentSession.prompt → _tryExecuteExtensionCommand), and that is what the
        // TUI relies on for things like `/role architect` mid-run. followUp()
        // refuses them outright (_throwIfExtensionCommand), so routing a slash
        // command through the queue would fail instead of switching. Bypass the
        // queue for registered extension commands and `/compact`.
        if (msg.text.startsWith("/")) {
          const name = slashCommandName(msg.text);
          if (name === "compact") {
            // uipi implements /compact itself (mapped to pi.compact); never feed
            // the literal text to the model or queue it.
            try {
              await s.session.compact();
            } catch (e) {
              reply({ type: "proto.error", message: String(e) });
            }
            break;
          }
          if (isExtensionCommand(s.session, name)) {
            try {
              await s.session.prompt(msg.text);
            } catch (e) {
              reply({ type: "proto.error", message: String(e) });
            }
            break;
          }
          // `/name` is a pi builtin whose handler lives in InteractiveMode, so
          // prompt() would hand the literal text to the model. Intercept it here
          // and call the session API directly — the name is pi's own (persisted
          // as a session_info entry), never a uipi-side label.
          if (name === "name") {
            try {
              // `/name` with no argument clears the name.
              const rest = msg.text.trim().slice("/name".length).trim();
              await s.session.setSessionName(rest);
              this.broadcastSessionName(s, rest || null);
              // the sidebar shows the name, so every client's list moves too
              await this.replySessions(reply);
            } catch (e) {
              reply({ type: "proto.error", message: String(e) });
            }
            break;
          }
          // TUI-only builtin: it would never run here, so refuse it instead of
          // letting the model answer the literal text as if it had.
          if (isWebUnavailableBuiltin(name)) {
            reply({ type: "proto.error", message: `${name} is not available in the web UI` });
            break;
          }
        }
        // Never reject a prompt just because the agent is busy: queue it instead.
        // A plain prompt submitted mid-run is a follow-up (wait for the current
        // turn), which is what users expect from "just send it".
        if (!s.session.isIdle) {
          s.session.followUp(msg.text);
          this.broadcastQueues(s, { followUp: msg.text });
          break;
        }
        s.session
          .prompt(msg.text)
          .catch((e: unknown) => reply({ type: "proto.error", message: String(e) }));
        break;
      }
      case "pi.steer":
        s.session.steer(msg.text);
        this.broadcastQueues(s, { steering: msg.text });
        break;
      case "pi.followUp":
        s.session.followUp(msg.text);
        this.broadcastQueues(s, { followUp: msg.text });
        break;
      case "pi.abort":
        await s.session.abort();
        break;
      case "proto.setRole": {
        try {
          // The pi roles extension owns switching; translate the request into its
          // own slash command and let the extension be the authority on role names.
          //
          // The extension confirms with a plain `ctx.ui.notify("Role: …")`, which
          // would be a toast on every switch in the web UI even though the header
          // chip already shows the role. pi's notify has no tag parameter, so the
          // server brackets the prompt with an origin tag the web layer can key
          // off — no text matching, and the extension stays untouched.
          const prevOrigin = s.uiHost.setNotificationOrigin("setRole");
          try {
            if (msg.reload) await s.session.prompt("/role reload");
            await s.session.prompt(msg.role === null ? "/role none" : `/role ${msg.role}`);
          } finally {
            s.uiHost.setNotificationOrigin(prevOrigin);
          }
          // Echo the state the session *has*, not the one that was requested: the
          // extension may have refused (unknown role, or busy). Re-read the
          // history after prompt() so a refusal can't show a role that never applied.
          this.broadcastSessionState(s);
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "pi.setModel": {
        try {
          const model = s.session.modelRuntime.getModel(msg.provider, msg.modelId);
          if (!model) {
            reply({ type: "proto.error", message: `unknown model ${msg.provider}/${msg.modelId}` });
            break;
          }
          await s.session.setModel(model);
          // echo the new state to ALL subscribers of this session
          this.broadcastSessionState(s);
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "pi.setThinkingLevel":
        try {
          if (!THINKING_LEVELS.has(msg.level)) {
            reply({ type: "proto.error", message: `unknown thinking level ${msg.level}` });
            break;
          }
          // pi clamps to what the model supports and only persists a real change,
          // so the level the session *has* afterwards is not necessarily the one
          // asked for. Echoing the state (rather than trusting the request) is
          // what makes the picker show the truth when a model cannot reason.
          s.session.setThinkingLevel(msg.level as never);
          this.broadcastSessionState(s);
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      case "pi.compact":
        s.session
          .compact()
          .catch((e: unknown) => reply({ type: "proto.error", message: String(e) }));
        break;
      case "proto.roleNames":
        // The roles extension owns the role list: reuse its own `/role` argument
        // completions instead of re-reading roles.json here. Fails soft — an
        // absent extension, a throwing completion or a missing accessor all mean
        // "no names", and the picker still offers `(none)` + reload.
        reply({
          type: "proto.roleNames",
          sessionId: s.id,
          names: await discoverRoleNames(s.session),
        });
        break;
      case "proto.setSessionName": {
        try {
          // pi trims and persists the name itself; an empty name clears it.
          const name = msg.name.trim();
          await s.session.setSessionName(name);
          this.broadcastSessionName(s, name || null);
          // the sidebar carries the name as its displayName
          await this.replySessions(reply);
          reply({ type: "proto.sessionName", sessionId: s.id, name: name || null });
        } catch (e) {
          reply({ type: "proto.error", message: String(e) });
        }
        break;
      }
      case "pi.cancelQueued": {
        const list =
          msg.kind === "steer"
            ? [...s.session.getSteeringMessages()]
            : [...s.session.getFollowUpMessages()];
        if (!list[msg.index]) {
          reply({ type: "proto.error", message: "no such queued message" });
          break;
        }
        // pi exposes queue-clearing only wholesale; cancel any = clear both queues
        s.session.clearQueue();
        this.broadcastQueues(s);
        break;
      }
      default:
        reply({ type: "proto.error", message: "not a session command" });
    }
  }

  private async newSession(
    msg: Extract<C2S, { type: "proto.newSession" }>,
    reply: Send,
    sub: Subscriber,
  ) {
    try {
      // an empty/blank/absent cwd means "the dir the server was started with"
      const targetCwd = msg.cwd?.trim() ? msg.cwd : this.defaultCwd();
      const live = await this.materialize(targetCwd, undefined, msg.agentDir);
      // The landing picked a role/model/thinking before any session existed:
      // apply them now, before the attach snapshot is sent, so the first prompt
      // runs under them and the header chips show the truth immediately.
      //
      // Failures are reported out-of-band (`sub.send`, no request id) on
      // purpose: the correlated reply slot belongs to `proto.attached`, and a
      // correlated `proto.error` here would read as a refused create to a
      // client that in fact has a session.
      await this.applyInitialSetup(live, msg, (m) => sub.send(m));
      // the manager resolves the cwd (relative input, trailing slashes, symlinks): persist
      // its answer, not the caller's raw value, or recents point at the wrong directory.
      this.pushRecentDir(live.cwd);
      // creator is implicitly attached — receives the live event stream from now on
      live.subscribers.set(sub, true);
      reply(await attachPayload(live));
      await this.replySessions(reply);
    } catch (e) {
      reply({ type: "proto.error", message: String(e) });
    }
  }

  /**
   * Apply the landing's initial role / model / thinking picks to a fresh
   * session.
   *
   * Order is deliberate: a role is a preset that sets both model and thinking
   * level, so it goes first and the explicit picks layer on top. A pick that
   * cannot be applied (unknown role, unknown model id, no API key) is reported
   * as `proto.error` but never refuses the session: the user has already sent
   * a prompt, and losing it would be worse than starting with pi's defaults.
   */
  private async applyInitialSetup(
    live: LiveSession,
    msg: Extract<C2S, { type: "proto.newSession" }>,
    notify: Send,
  ): Promise<void> {
    // Without the roles extension `/role` is not a command: prompt() would hand
    // the literal text to the model as the session's first message. Skip the
    // pick instead — the worst case is pi's own default role, which is what an
    // untouched landing would have had anyway.
    if (msg.role !== undefined && isExtensionCommand(live.session, "role")) {
      const prevOrigin = live.uiHost.setNotificationOrigin("setRole");
      try {
        await live.session.prompt(msg.role === null ? "/role none" : `/role ${msg.role}`);
      } catch (e) {
        notify({ type: "proto.error", message: String(e) });
      } finally {
        live.uiHost.setNotificationOrigin(prevOrigin);
      }
    }
    if (msg.model) {
      try {
        const model = live.session.modelRuntime.getModel(msg.model.provider, msg.model.modelId);
        if (!model) {
          notify({
            type: "proto.error",
            message: `unknown model ${msg.model.provider}/${msg.model.modelId}`,
          });
        } else {
          await live.session.setModel(model);
        }
      } catch (e) {
        notify({ type: "proto.error", message: String(e) });
      }
    }
    if (msg.thinkingLevel) {
      if (!THINKING_LEVELS.has(msg.thinkingLevel)) {
        notify({ type: "proto.error", message: `unknown thinking level ${msg.thinkingLevel}` });
      } else {
        try {
          live.session.setThinkingLevel(msg.thinkingLevel as never);
        } catch (e) {
          notify({ type: "proto.error", message: String(e) });
        }
      }
    }
  }

  private async openSessionFile(file: string, reply: Send, sub: Subscriber) {
    try {
      // already live? attach to the existing runtime instead of duplicating it
      const existingId = this.byFile.get(file);
      const existing = existingId ? this.live.get(existingId) : undefined;
      if (existing) {
        existing.subscribers.set(sub, true);
        reply(await attachPayload(existing));
        await this.replySessions(reply);
        return;
      }
      // No cwd guess from the caller: materialize() takes it from the session itself.
      const live = await this.materialize(undefined, file, undefined);
      // Opening an archived session counts as visiting its project: without this the
      // project would only become "recent" when a session is created in it, so
      // archived sessions stayed invisible after a restart.
      this.pushRecentDir(live.cwd);
      // opener is implicitly attached — same as newSession
      live.subscribers.set(sub, true);
      reply(await attachPayload(live));
      await this.replySessions(reply);
    } catch (e) {
      reply({ type: "proto.error", message: String(e) });
    }
  }

  private async listAllSessions(): Promise<SessionSummary[]> {
    const infos = new Map<string, RawSessionInfo>();
    for (const info of await SessionManager.list(process.cwd())) {
      infos.set(info.path, info);
    }
    // Live sessions' cwds *and* the persisted recents: a project only ever opened
    // (never created inline) has no live session, so without the recents its
    // archived sessions would stay invisible after a restart.
    const extraCwds = new Set([...this.byOfLive(), ...this.recentDirs()]);
    extraCwds.delete(process.cwd());
    await Promise.all(
      [...extraCwds].map(async (cwd) => {
        try {
          for (const info of await SessionManager.list(cwd)) {
            infos.set(info.path, info);
          }
        } catch {
          /* skip inaccessible */
        }
      }),
    );
    // A live session whose file is already on disk but was missed by the index above
    // (e.g. it lives in a session dir that is not the default one for its cwd) is a
    // real, persisted session: list the file's own directory so its real row appears
    // instead of being replaced by a synthetic "new session" ghost.
    const recoveryDirs = new Set<string>();
    for (const live of this.live.values()) {
      const file = live.sessionFile;
      if (!file || infos.has(file) || !existsSync(file)) continue;
      recoveryDirs.add(dirname(file));
    }
    await Promise.all(
      [...recoveryDirs].map(async (dir) => {
        try {
          for (const info of await SessionManager.listAll(dir)) {
            infos.set(info.path, info);
          }
        } catch {
          /* unreadable session dir: nothing to add */
        }
      }),
    );
    const liveByFile = new Map<string, LiveSession>();
    for (const live of this.live.values()) {
      if (live.sessionFile) liveByFile.set(live.sessionFile, live);
    }
    // Roles are backfilled off the request path: every file is read at most once
    // per (path, mtimeMs, size), concurrently, and idle sessions are the common case.
    const entries = [...infos.entries()];
    const roles = await Promise.all(
      entries.map(([path]) => summaryRole(path, liveByFile.get(path))),
    );
    pruneSessionRoleCache(entries.map(([path]) => path));
    const out = entries.map(([, info], i) => summary(info, this, roles[i] ?? null));
    // brand-new live sessions have a session file path but no file on disk yet; a
    // file that exists on disk is a real session and must never be shadowed by a ghost
    for (const live of this.live.values()) {
      const file = live.sessionFile;
      if (!file || infos.has(file) || existsSync(file)) continue;
      // A session file path identifies a row. Two live sessions can share one (a
      // live session whose file was deleted from disk, then a second live session
      // created on the same path), which would emit two rows with one key —
      // unrenderable for a keyed each. The first live owner keeps the row; a later
      // one is dropped rather than crashing the sidebar.
      if (out.some((row) => row.sessionFile === file)) continue;
      out.push({
        sessionId: live.id,
        sessionFile: file,
        displayName: "new session",
        firstMessage: "",
        mtime: live.createdAt,
        live: true,
        cwd: live.cwd,
        role: mirrorActiveRole(live.session, live.agentDir),
      });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  private byOfLive(): string[] {
    return [...this.live.values()].map((l) => l.cwd);
  }

  private async replySessions(reply: Send) {
    const msg = { type: "proto.sessions" as const, sessions: await this.listAllSessions() };
    reply(msg);
    // broadcast to every other connected client so sidebars stay in sync
    this.broadcast?.(msg, reply);
  }

  private async materialize(
    cwd: string | undefined,
    sessionFile: string | undefined,
    agentDir: string | undefined,
  ): Promise<LiveSession> {
    const effectiveAgentDir = agentDir && agentDir.trim() ? resolveAgentDir(agentDir) : undefined;
    if (effectiveAgentDir && !existsSync(effectiveAgentDir)) {
      throw new Error(`agent dir does not exist: ${effectiveAgentDir}`);
    }
    // pi owns the cwd: opening a session file resolves the cwd stored in its header,
    // creating one resolves the requested dir. A caller value is a hint at best (a
    // relative one would break every later SessionManager.list(cwd) lookup), so the
    // manager's own answer is what the runtime is built with.
    const manager = sessionFile
      ? SessionManager.open(sessionFile)
      : SessionManager.create(cwd ?? process.cwd());
    const sessionCwd = absoluteCwd(manager.getCwd());
    const runtime = await this.createRuntime(
      async ({ cwd: _c }) => {
        const services = await createAgentSessionServices({ cwd: _c, agentDir: effectiveAgentDir });
        // see refreshModelCatalog: without this a session runs on a possibly
        // days-old provider catalog, which is how an unroutable model id stayed
        // in the picker.
        const discoveryRuntime = (services as { modelRuntime?: DiscoveryRuntime }).modelRuntime;
        // Install the discovery hook BEFORE the refresh, so the refresh has
        // something to call: pi's refresh is a no-op for a provider with no
        // `refreshModels`, which is every `models.json` provider.
        installModelDiscovery(discoveryRuntime, this.defaults?.discovery);
        // Only the offline read may hold up the reply. Awaiting the network pass
        // here cost the landing ~9 s per session create (the /v1/models timeout),
        // so the online one is fired and forgotten, throttled per runtime.
        await refreshModelCatalog(discoveryRuntime);
        refreshModelCatalogInBackground(discoveryRuntime);
        return {
          ...(await createAgentSessionFromServices({
            services,
            sessionManager: sessionFile
              ? SessionManager.open(sessionFile)
              : SessionManager.create(_c),
          })),
          services,
        } as never;
      },
      { cwd: sessionCwd, sessionManager: manager } as never,
    );
    const session: AgentSession = (runtime as unknown as { session: AgentSession }).session;
    // After opening, the session's own report is authoritative: a caller's guess must
    // never win, and a relative value must never be stored on a LiveSession.
    const liveCwd = absoluteCwd(openedSessionCwd(session) ?? sessionCwd);
    const id = randomUUID();
    const uiHost = new UiHost(() => live.id, "rpc");
    uiHost.attachSend((m) => {
      for (const s of live.subscribers.keys()) {
        try {
          s.send(m);
        } catch {
          /* dead subscriber */
        }
      }
    });
    const live: LiveSession = {
      id,
      cwd: liveCwd,
      // a session opened without an explicit dir uses the configured default, not
      // pi's, so the live session cannot shadow the startup default
      agentDir: effectiveAgentDir ?? this.defaultAgentDir(),
      sessionFile: session.sessionFile,
      runtime: runtime as unknown as AgentSessionRuntime,
      session,
      uiHost,
      subscribers: new Map(),
      unsubscribe: () => {},
      createdAt: Date.now(),
    };
    this.live.set(id, live);
    if (session.sessionFile) this.byFile.set(session.sessionFile, id);
    await session.bindExtensions({
      uiContext: uiHost.ui,
      mode: "rpc",
      // surface extension failures as user-visible errors instead of swallowing
      // them: a broken/unsupported extension call would otherwise look like a
      // command that silently did nothing
      onError: (err) => {
        const detail = err as unknown as { error?: unknown; message?: string };
        const text = String(detail?.error ?? detail?.message ?? err);
        for (const sub of live.subscribers.keys()) {
          try {
            sub.send({ type: "proto.error", message: `extension error: ${text}` });
          } catch {
            /* dead subscriber */
          }
        }
      },
    });
    live.unsubscribe = session.subscribe((event) => {
      // A queued message becomes a real user message when pi delivers it: clear
      // the pending chip at that moment. Without this the UI keeps showing a
      // queued prompt that has already been consumed.
      const e = event as { type?: string; message?: { role?: string } };
      if (e?.type === "message_start" && e.message?.role === "user") {
        this.broadcastQueues(live);
      }
      for (const sub of live.subscribers.keys()) {
        try {
          sub.send({ type: "pi.evt", sessionId: id, event });
        } catch {
          /* dead subscriber */
        }
      }
    });
    return live;
  }

  private async attach(sessionId: string, reply: Send, sub: Subscriber) {
    const live = this.live.get(sessionId);
    if (!live) {
      reply({ type: "proto.error", message: `no such session ${sessionId}` });
      return;
    }
    live.subscribers.set(sub, true);
    reply(await attachPayload(live));
  }

  /**
   * Push queue contents so the UI can show pending chips.
   *
   * pi drains its queues as soon as an item is picked up, so reading them back
   * right after enqueueing usually yields an empty list. `justQueued` therefore
   * carries the text that was accepted to make the chip appear, while the
   * read-back lists describe anything still genuinely waiting.
   */
  private broadcastQueues(
    s: LiveSession,
    justQueued?: { steering?: string; followUp?: string },
  ): void {
    const steering = [...s.session.getSteeringMessages()];
    const followUp = [...s.session.getFollowUpMessages()];
    if (justQueued?.steering && steering.length === 0) steering.push(justQueued.steering);
    if (justQueued?.followUp && followUp.length === 0) followUp.push(justQueued.followUp);
    const msg = {
      type: "proto.queues" as const,
      sessionId: s.id,
      steering,
      followUp,
    };
    for (const sub of s.subscribers.keys()) {
      try {
        sub.send(msg);
      } catch {
        /* dead subscriber */
      }
    }
  }

  private detach(sessionId: string, sub: Subscriber, reply: Send): void {
    const live = this.live.get(sessionId);
    if (live) live.subscribers.delete(sub);
    reply({ type: "proto.detached", sessionId });
  }

  /** socket closed — forget this subscriber everywhere so events stop fanning out to it */
  dropSubscriber(sub: Subscriber): void {
    for (const live of this.live.values()) live.subscribers.delete(sub);
  }

  /**
   * The recent dirs, most recent first.
   *
   * Loaded from `<agentDir>/recent-dirs.json` on first access and kept in memory
   * from then on. Recents are a convenience, so a missing, unreadable or corrupt
   * file is just an empty list — never an error.
   */
  private recentDirs(): string[] {
    if (this.recentDirsCache) return this.recentDirsCache.slice();
    let dirs: string[] = [];
    try {
      const parsed = JSON.parse(readFileSync(this.recentDirsFile(), "utf8")) as {
        dirs?: unknown;
      };
      if (Array.isArray(parsed?.dirs)) {
        dirs = parsed.dirs.filter((d): d is string => typeof d === "string" && d.trim() !== "");
      }
    } catch {
      /* no file yet, or unreadable/corrupt: start empty */
    }
    this.recentDirsCache = dirs.slice(0, RECENT_DIRS_LIMIT);
    return this.recentDirsCache.slice();
  }

  /** The file the recents live in, under the same agent dir every other route uses. */
  private recentDirsFile(): string {
    this.recentDirsAgentDir ??= this.agentDir();
    return join(this.recentDirsAgentDir, "recent-dirs.json");
  }

  /** Write the recents back atomically; a read-only agent dir must not fail a request. */
  private persistRecentDirs(): void {
    const file = this.recentDirsFile();
    try {
      atomicWrite(file, `${JSON.stringify({ dirs: this.recentDirs() }, null, 2)}\n`);
    } catch (e) {
      console.warn(`sessions: could not persist ${file}: ${String(e)}`);
    }
  }

  private pushRecentDir(dir: string): void {
    this.recentDirsCache = [dir, ...this.recentDirs().filter((d) => d !== dir)].slice(
      0,
      RECENT_DIRS_LIMIT,
    );
    this.persistRecentDirs();
  }

  async shutdown(): Promise<void> {
    for (const live of this.live.values()) {
      try {
        if (!live.session.isIdle) await live.session.abort();
      } catch {
        /* keep going */
      }
      live.unsubscribe();
      try {
        live.session.dispose();
      } catch {
        /* ignore */
      }
    }
    this.live.clear();
    for (const svc of this.schedulers.values()) svc.stop();
    this.schedulers.clear();
  }
}

/** How many project dirs the sidebar remembers (and how many we re-list on load). */
const RECENT_DIRS_LIMIT = 20;

/** Distinguishes tmp files written by concurrent saves within this process. */
let tmpCounter = 0;

/**
 * Replace `path` with `text` via a sibling tmp file + rename.
 *
 * Same idiom as `schedules.ts`'s sync write (minus the backup): the sibling tmp name
 * is unique per call so two writes in flight cannot share — and clobber — one file,
 * and the `finally` drops a temp left behind by a failed write or rename.
 */
function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${tmpCounter++}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

type RawSessionInfo = Awaited<ReturnType<typeof SessionManager.list>>[number];

function summary(
  info: {
    path: string;
    id: string;
    name?: string;
    firstMessage: string;
    modified: Date;
    cwd: string;
  },
  service: SessionService,
  role: string | null,
): SessionSummary {
  const liveId = service["byFile"].get(info.path);
  return {
    sessionId: liveId ?? info.id,
    sessionFile: info.path,
    displayName: info.name ?? info.firstMessage.slice(0, 60),
    firstMessage: info.firstMessage,
    mtime: info.modified.getTime(),
    live: Boolean(liveId && service["live"].has(liveId)),
    cwd: info.cwd || process.cwd(),
    role,
  };
}

async function attachPayload(live: LiveSession): Promise<S2C> {
  return {
    type: "proto.attached",
    sessionId: live.id,
    messages: [...live.session.messages],
    model: sessionModelRef(live.session),
    thinkingLevel: String(live.session.thinkingLevel ?? ""),
    tools: [...live.session.getActiveToolNames()],
    role: mirrorActiveRole(live.session, live.agentDir),
    name: live.session.sessionName ?? null,
    commands: discoverCommands(live.session),
    statuses: live.uiHost.statuses(),
    cwd: live.cwd,
    isStreaming: live.session.isIdle === false,
    steering: [...live.session.getSteeringMessages()],
    followUp: [...live.session.getFollowUpMessages()],
    sessionFile: live.sessionFile ?? null,
  } satisfies S2C;
}

/** One discoverable slash command, as the protocol carries it. */
type CommandInfo = { name: string; description?: string };

/**
 * The slice of AgentSession command discovery touches. All three accessors are
 * optional so a fake (or an older pi) can omit any of them without a throw.
 */
type CommandDiscoverySource = {
  extensionRunner?: {
    getRegisteredCommands?: () => { name: string; invocationName?: string; description?: string }[];
  };
  promptTemplates?: ReadonlyArray<{ name: string; description?: string }>;
  resourceLoader?: {
    getSkills?: () => { skills?: { name: string; description?: string }[] };
  };
};

/**
 * Naming convention — ONE rule for every source: the name is what the user types
 * *without* the leading "/", because the client owns the slash (displays it,
 * inserts it). Sources:
 *
 *  - extension → `invocationName`, i.e. `/foo` or `/foo:2` when two extensions
 *    register the same command (pi resolves commands by invocationName),
 *  - prompt template → the template name, `/review`,
 *  - skill → `skill:<name>`, pi's own skill addressing, `/skill:<name>`.
 *
 * Deduped by name (first wins: extension → prompt → skill, pi's own precedence)
 * and sorted by name so the picker order is stable between attaches.
 *
 * pi's TUI builtins are not among them: `BUILTIN_SLASH_COMMANDS` are handled by
 * InteractiveMode, never registered as an extension command, template or skill,
 * so the picker only ever advertises commands that actually run in the web UI.
 *
 * Display-only: any failure yields `[]` — an empty picker beats a broken attach.
 */
export function discoverCommands(session: AgentSession): CommandInfo[] {
  try {
    const src = session as unknown as CommandDiscoverySource;
    const found: CommandInfo[] = [];
    const add = (name: unknown, description: unknown) => {
      if (typeof name !== "string" || name.length === 0) return;
      found.push(
        typeof description === "string" && description.length > 0
          ? { name, description }
          : { name },
      );
    };
    for (const command of src.extensionRunner?.getRegisteredCommands?.() ?? []) {
      add(command.invocationName ?? command.name, command.description);
    }
    for (const template of src.promptTemplates ?? []) add(template.name, template.description);
    for (const skill of src.resourceLoader?.getSkills?.().skills ?? []) {
      add(`skill:${skill.name}`, skill.description);
    }
    const seen = new Set<string>();
    return found
      .filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true)))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    // display-only: a broken discovery source must never break attach or a broadcast
    return [];
  }
}

/** One skill pi discovers for a cwd, as the protocol carries it. */
type SkillScope = SkillInfo["scope"];

/**
 * pi's own skills for one cwd, read through pi's loader so the web list matches
 * what the terminal would show: user skills from the agent dir plus project
 * skills from `<cwd>/.pi/skills` (`includeDefaults: true`).
 *
 * Scope collapses to the protocol's two buckets: only a genuine project skill is
 * "project"; `temporary` (explicit `--skill` paths) and anything else read as
 * "user", because the UI has no third chip for them.
 *
 * Sorted by name so the list order is stable between requests.
 *
 * `agentDir` is the resolved agent dir (a caller that already picked one — the
 * `proto.skills` handler does, via the same live-session-first resolution the
 * skill editor uses — passes it through untouched); omitted, it falls back to
 * pi's default, which is what the tests exercise directly.
 *
 * Display-only: any failure yields `[]` — an empty list beats a broken request.
 */
export function discoverSkills(cwd: string, agentDir?: string): SkillInfo[] {
  try {
    const { skills } = loadSkills({
      cwd,
      agentDir: agentDir && agentDir.trim() ? resolveAgentDir(agentDir) : getAgentDir(),
      skillPaths: [],
      includeDefaults: true,
    });
    return skills
      .map((skill) => ({
        name: skill.name,
        description: skill.description,
        scope: (skill.sourceInfo.scope === "project" ? "project" : "user") as SkillScope,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    // display-only: a broken skills scan must never break the request
    return [];
  }
}

/** Slash command name parsed exactly as pi does: text after "/" up to the first space. */
function slashCommandName(text: string): string {
  const spaceIndex = text.indexOf(" ");
  return spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
}

/**
 * pi builtin slash commands that only the TUI implements.
 *
 * Source: `BUILTIN_SLASH_COMMANDS` in
 * @earendil-works/pi-coding-agent/dist/core/slash-commands.js (pi 1.4.0, 24
 * names). That module is *not* reachable from the package entry point:
 * dist/index.d.ts exports nothing from core/slash-commands, and package.json
 * "exports" declares only "." and "./rpc-entry", so importing the deep path
 * fails with ERR_PACKAGE_PATH_NOT_EXPORTED. Hence this explicit copy — re-diff
 * it against the file above when bumping pi.
 */
const PI_BUILTIN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "settings",
  "model",
  "tree",
  "thinking",
  "scoped-models",
  "export",
  "import",
  "share",
  "bug",
  "copy",
  "name",
  "session",
  "changelog",
  "hotkeys",
  "fork",
  "clone",
  "trust",
  "login",
  "logout",
  "new",
  "compact",
  "resume",
  "reload",
  "quit",
]);

/**
 * Commands the web UI *does* implement, so they must never be refused.
 * `/new` is handled client-side (proto.newSession) and never reaches the
 * server; `/compact` and `/role` are dispatched above; `/name` is intercepted
 * in the `pi.prompt` handler before this refusal and is never reached by the
 * model.
 */
const WEB_IMPLEMENTED_COMMANDS: ReadonlySet<string> = new Set(["new", "compact", "role", "name"]);

/**
 * Whether `name` is a pi builtin with no web implementation.
 *
 * pi's builtins are TUI-only: their handlers live in InteractiveMode, not in
 * AgentSession.prompt(). `prompt()` finds no extension command for `/model opus`
 * and forwards the literal text to the model, which then confidently answers
 * about a command that never ran. Refuse these instead of prompting.
 */
function isWebUnavailableBuiltin(name: string): boolean {
  return PI_BUILTIN_SLASH_COMMANDS.has(name) && !WEB_IMPLEMENTED_COMMANDS.has(name);
}

/** The subset of ExtensionRunner we need, so fakes/tests can omit it. */
type CommandListProvider = {
  getRegisteredCommands?: () => { name: string; invocationName?: string }[];
};

/**
 * Whether `name` is a command registered by a loaded pi extension.
 * pi itself resolves commands by `invocationName` (ExtensionRunner.getCommand),
 * which falls back to the plain `name` for a single registration.
 */
function isExtensionCommand(session: AgentSession, name: string): boolean {
  try {
    const runner = session.extensionRunner as unknown as CommandListProvider | undefined;
    const commands = runner?.getRegisteredCommands?.() ?? [];
    return commands.some((command) => (command.invocationName ?? command.name) === name);
  } catch {
    // a broken extension runner must not break ordinary prompting
    return false;
  }
}

/**
 * Reserved argument words the roles extension defines on its own `/role`
 * command (`~/.pi/agent/extensions/roles/index.ts`, `RESERVED`): `none` also as
 * `off`, plus `reload` and `keys`. They are command affordances, never roles, so
 * the picker must not list them as role names — `(none)` and reload are its own.
 */
const RESERVED_ROLE_ARGS: ReadonlySet<string> = new Set(["none", "off", "reload", "keys"]);

/** The slice of a registered extension command this discovery touches. */
type CompletionProvider = {
  name?: string;
  invocationName?: string;
  getArgumentCompletions?: (
    argumentPrefix: string,
  ) => { value?: unknown }[] | null | Promise<{ value?: unknown }[] | null>;
};

/**
 * Every thinking level pi accepts (`ThinkingLevel` in pi-agent-core).
 *
 * Kept here as a runtime check because the wire carries a plain string: an
 * unknown value would otherwise reach `setThinkingLevel` and be persisted into
 * the session transcript as-is.
 */
const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Role names as pi's own `/role` command would complete them.
 *
 * The single source of truth is the roles extension: its `getArgumentCompletions`
 * returns `{ value, label, description }` for every configured role plus the
 * reserved words (`none`, `reload`, `keys`). uipi only asks for them and strips
 * the reserved ones, so the wire list is role names and nothing else.
 *
 * Display-only: no `role` command (extension not installed), a throwing or
 * non-completing command, or a failing completion all yield `[]`. Hidden roles
 * cannot be told apart here — completions don't distinguish them — so they are
 * included, which is accepted.
 */
export async function discoverRoleNames(session: AgentSession): Promise<string[]> {
  try {
    const runner = session.extensionRunner as unknown as CommandListProvider | undefined;
    const commands = (runner?.getRegisteredCommands?.() ?? []) as CompletionProvider[];
    const roleCommand = commands.find(
      (command) => (command.invocationName ?? command.name) === "role",
    );
    if (typeof roleCommand?.getArgumentCompletions !== "function") return [];
    const items = await roleCommand.getArgumentCompletions("");
    const names: string[] = [];
    for (const item of items ?? []) {
      const name = item?.value;
      if (typeof name !== "string" || name.length === 0) continue;
      if (RESERVED_ROLE_ARGS.has(name)) continue;
      if (!names.includes(name)) names.push(name);
    }
    return names;
  } catch {
    // display-only: a broken extension must never break the picker request
    return [];
  }
}

/**
 * Role names straight from `roles.json`, for a request with no live session.
 *
 * `discoverRoleNames` needs an `AgentSession` because the roles extension owns
 * the list. A page with no session (the schedules form) has none, and spinning
 * one up just to read a JSON file would be absurd — `roles.json` is the same
 * file the extension reads, so reading it here yields the same names.
 *
 * Same contract as the session path: reserved words are not roles, order is the
 * file's own (`roles.json` insertion order, which is what the extension
 * completes in), and any failure — missing file, bad JSON, no `roles` object —
 * is an empty list rather than an error. Display-only either way.
 */
export async function roleNamesFromConfig(agentDir: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(readFileSync(join(agentDir, "roles.json"), "utf8")) as {
      roles?: unknown;
    };
    const roles = parsed?.roles;
    if (!roles || typeof roles !== "object" || Array.isArray(roles)) return [];
    return Object.keys(roles as Record<string, unknown>).filter(
      (name) => name.length > 0 && !RESERVED_ROLE_ARGS.has(name),
    );
  } catch {
    return [];
  }
}

/** Custom entry type the roles extension appends on every switch. */
const ROLE_ENTRY_TYPE = "role-switch";

/**
 * The last `role-switch` custom entry on the current branch, or `null`.
 *
 * `found` matters: an entry with `{ role: null }` (a `/role none`) is a real
 * answer — it must not fall back to the config default. Same replay rule as the
 * roles extension's own `restoreRoleFromSession`: last entry wins.
 */
function roleFromEntries(session: AgentSession): { found: boolean; role: string | null } {
  try {
    let found = false;
    let role: string | null = null;
    for (const entry of session.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ROLE_ENTRY_TYPE) continue;
      const data = entry.data as { role?: unknown } | undefined;
      role = typeof data?.role === "string" ? data.role : null;
      found = true;
    }
    return { found, role };
  } catch {
    // display-only: never let a broken/absent session manager break a payload
    return { found: false, role: null };
  }
}

/**
 * Unpatched-install fallback: with no `role-switch` entry in history the only
 * truth is `roles.json → active`, the fresh-session default the roles extension
 * would have applied. Read defensively — a missing file, bad JSON or a bad
 * `active` value all mean "roleless" (blank beats guessed).
 */
function activeFromConfig(agentDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(agentDir, "roles.json"), "utf8")) as {
      active?: unknown;
    };
    const active = parsed?.active;
    return typeof active === "string" && active.length > 0 ? active : null;
  } catch {
    return null;
  }
}

/**
 * Active role of a live session, display-only: history first, config default
 * second. uipi never interprets the name — it just echoes pi's answer.
 */
export function mirrorActiveRole(session: AgentSession, agentDir: string): string | null {
  const fromHistory = roleFromEntries(session);
  return fromHistory.found ? fromHistory.role : activeFromConfig(agentDir);
}

/**
 * The last `role-switch` role in a session JSONL file, or `null`.
 *
 * Streams the file line by line (`readline` over a `createReadStream`): a session
 * can be several MB of message lines, but only a handful of lines in the whole
 * corpus are role switches. Malformed lines are skipped, and any read error means
 * "roleless" — the sidebar badge is display-only and must never throw a listing.
 * No config fallback: an entry with `{ role: null }` is a real answer.
 */
export async function roleFromSessionFile(file: string): Promise<string | null> {
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    rl = createInterface({
      input: createReadStream(file, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    let found = false;
    let role: string | null = null;
    for await (const line of rl) {
      // Cheap prefilter: JSON.parse on every message line of a 7 MB file is the
      // one cost worth avoiding, and a role entry always carries its own marker.
      if (!line.includes(ROLE_ENTRY_TYPE)) continue;
      let entry: { type?: unknown; customType?: unknown; data?: { role?: unknown } };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue; // truncated/hand-edited line: skip it, keep scanning
      }
      if (entry?.type !== "custom" || entry.customType !== ROLE_ENTRY_TYPE) continue;
      role = typeof entry.data?.role === "string" ? entry.data.role : null;
      found = true;
    }
    return found ? role : null;
  } catch {
    return null;
  } finally {
    rl?.close();
  }
}

/**
 * One cached file answer. Keyed by the stat triple: same path *and* same mtimeMs
 * *and* same size means the bytes cannot have changed, so the replay is reused and
 * a repeat `proto.sessions` broadcast opens nothing. `exists` is kept so a
 * brand-new live session (path known, file not written yet) can be told apart from
 * a roleless session and fall back to the live mirror instead.
 */
type SessionRoleEntry = { mtimeMs: number; size: number; exists: boolean; role: string | null };
const sessionRoleCache = new Map<string, SessionRoleEntry>();

export async function cachedSessionRole(
  file: string,
): Promise<{ exists: boolean; role: string | null }> {
  let mtimeMs: number;
  let size: number;
  try {
    const st = await stat(file);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    sessionRoleCache.delete(file);
    return { exists: false, role: null };
  }
  const hit = sessionRoleCache.get(file);
  if (hit && hit.exists && hit.mtimeMs === mtimeMs && hit.size === size) {
    return { exists: true, role: hit.role };
  }
  const role = await roleFromSessionFile(file);
  sessionRoleCache.set(file, { mtimeMs, size, exists: true, role });
  return { exists: true, role };
}

/** Bound the cache: forget every file that was not in the listing we just served. */
export function pruneSessionRoleCache(seen: Iterable<string>): void {
  const keep = new Set(seen);
  for (const path of sessionRoleCache.keys()) {
    if (!keep.has(path)) sessionRoleCache.delete(path);
  }
}

/**
 * Sidebar role for one summary: the JSONL when the file is on disk (the same
 * replay rule as `mirrorActiveRole`, minus the config default), otherwise the live
 * session's own mirror — a brand-new session has no file until its first message.
 */
async function summaryRole(path: string, live: LiveSession | undefined): Promise<string | null> {
  const read = await cachedSessionRole(path);
  if (read.exists) return read.role;
  return live ? mirrorActiveRole(live.session, live.agentDir) : null;
}

/** agentDir as materialize() resolves it: trimmed, `~` expanded, else pi's own default. */
function resolveAgentDir(agentDir: string): string {
  return agentDir.trim().replace(/^~(?=\/)/, `${process.env.HOME ?? "~"}`);
}

function sessionModelRef(session: AgentSession) {
  const m = session.model as { provider?: string; id?: string } | undefined;
  return m?.provider && m?.id ? { provider: m.provider, modelId: m.id } : null;
}

function listSessionModels(session: AgentSession): ModelInfo[] {
  return listModelInfos(session.modelRuntime);
}

/**
 * The available-model snapshot as wire `ModelInfo`s.
 *
 * Takes the runtime rather than a session: the landing's model picker asks
 * before any session exists (`proto.listModels` with no live session), and the
 * snapshot is the runtime's own property either way.
 */
function listModelInfos(modelRuntime: {
  getAvailableSnapshot: () => readonly unknown[];
}): ModelInfo[] {
  // Only models usable per pi config (auth-configured providers + scoped models),
  // mirroring terminal pi's model list — not the full registry.
  const raw = modelRuntime.getAvailableSnapshot() as PiModel<never>[];
  return raw.map((m) => ({
    provider: String(m.provider),
    modelId: String(m.id),
    displayName: String(m.name),
    reasoning: Boolean((m as unknown as { reasoning?: boolean }).reasoning),
    contextWindow: Number((m as unknown as { contextWindow?: number }).contextWindow ?? 0),
  }));
}

/**
 * A `LiveSession.cwd` is always absolute.
 *
 * Everything downstream (`SessionManager.list(cwd)`, recent dirs, attach payloads)
 * resolves this value, so a relative one silently points at an unrelated — usually
 * missing — directory. Anything relative is resolved here instead of being stored.
 */
function absoluteCwd(value: string | undefined): string {
  const raw = value?.trim() ? value : process.cwd();
  return isAbsolute(raw) ? raw : resolve(raw);
}

/** The cwd the opened pi session reports, if its session manager exposes one. */
function openedSessionCwd(session: AgentSession): string | undefined {
  try {
    const manager = (session as unknown as { sessionManager?: { getCwd?: unknown } })
      .sessionManager;
    const cwd = manager?.getCwd;
    const value = typeof cwd === "function" ? (cwd as () => unknown).call(manager) : undefined;
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    // routing/display only: an odd session must not break materialize()
    return undefined;
  }
}

/**
 * Give every discovered provider a live catalog, by registering a
 * `refreshModels` hook pi will call on `runtime.refresh({ allowNetwork: true })`.
 *
 * A `models.json` provider has no `fetchModels`, so pi's own refresh walks an
 * empty list and the catalog stays exactly what was typed into the file. This
 * installs the missing hook via `registerProvider`, which merges onto the
 * existing provider registration rather than replacing it — the provider keeps
 * its `baseUrl`, `apiKey`, `compat` and curated `models`, and gains a way to
 * learn about new ones.
 *
 * The hook returns the UNION of curated and discovered ids (see
 * `toProviderModels`): publishing the endpoint's list verbatim would delete every
 * model it happens to omit — a local MLX server reports only the checkpoint it
 * has loaded — and pi persists a published catalog to `models-store.json`.
 *
 * Registration is idempotent and per provider. A provider that is not
 * configured, or whose discovery is disabled, is skipped without error.
 */
export function installModelDiscovery(
  runtime: DiscoveryRuntime | undefined,
  discovery: readonly ProviderDiscoveryConfig[] | undefined,
  log: (message: string) => void = (m) => console.warn(m),
): void {
  if (!runtime?.registerProvider || !discovery?.length) return;

  for (const config of discovery) {
    // The curated list is whatever pi composes for this provider right now,
    // which for a `models.json` provider is exactly its `models` array. Read it
    // BEFORE registering: the hook replaces the provider's list with whatever it
    // returns, so it must carry the curated entries forward itself.
    //
    // `getRegisteredProviderConfig` cannot answer this — it exposes extension
    // registrations only, so a provider declared purely in `models.json` reads
    // as absent there. The runtime's own model list is the authoritative view,
    // and an empty one means the id is not configured: registering it would
    // invent a provider with no credential, so discovery only augments
    // providers that already exist.
    const curated = (runtime.getModels?.(config.provider) ?? []) as never[];
    if (curated.length === 0) {
      log(`model discovery: provider "${config.provider}" is not configured, skipping`);
      continue;
    }

    // What the last successful online discovery saw, kept per provider.
    //
    // `registerProvider` fires an unawaited `refresh({ allowNetwork: false })`
    // right after registering, so an offline pass can land *after* the online
    // one. If that pass answered with only the curated list it would replace the
    // union with a strictly smaller catalog — so every pass re-publishes what it
    // already knows and the catalog only ever grows.
    let lastDiscovered: DiscoveredModel[] = [];

    try {
      runtime.registerProvider(config.provider, {
        // The callback is the whole point: pi calls this with a network-enabled
        // context once per refresh, and replaces the provider's model list with
        // whatever it returns.
        refreshModels: async (context: {
          signal: AbortSignal;
          baseUrl?: string;
          allowNetwork?: boolean;
        }) => {
          // Offline, or after a failure: re-publish the union of what is
          // curated and what the last successful fetch found. Never a bare
          // curated list — that would shrink the catalog, and this list is both
          // published to the picker and persisted to models-store.json.
          const known = () => toProviderModels(config, curated, lastDiscovered);
          if (!context.allowNetwork) return known();
          try {
            const discovered = await fetchProviderModels(config, context.baseUrl, context.signal);
            if (context.signal.aborted) return known();
            lastDiscovered = discovered.filter((model) => accepts(config, model.id));
            return toProviderModels(config, curated, lastDiscovered);
          } catch (e) {
            // Back off to what is already known: a provider that is down must
            // not take its known models out of the picker with it.
            if (!context.signal.aborted) {
              log(
                `model discovery: ${config.provider}: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
            return known();
          }
        },
      });
    } catch (e) {
      log(
        `model discovery: could not register "${config.provider}": ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
