// Discover a provider's live model list instead of trusting a hand-written copy.
//
// pi resolves a `models.json` provider's catalog from `models.json` alone: the
// composition layer (`composeModelProvider`) has no `fetchModels` for a custom
// provider, so `runtime.refresh({ allowNetwork: true })` walks an empty list of
// refreshable providers and is a no-op. The consequence was measured on this
// deployment: `models.json` declared 2 local models while Bifrost was routing 5,
// so three models were invisible in the picker, and every newly served model
// needed a hand edit of a JSON file plus a redeploy to appear at all.
//
// This module supplies the missing hook. It asks the provider's own
// `GET {baseUrl}/models` — the same endpoint and the same credential that
// `models.json` already uses for chat — and returns those ids so pi can merge
// them into the picker.
//
// Two properties are load-bearing:
//
// 1. It never shrinks the catalog. `/v1/models` answers with what the upstream
//    serves *right now*; a local MLX server reports only its currently loaded
//    checkpoint, and a gateway can hide a provider it is failing to reach.
//    Publishing that list as the whole catalog would delete every model the
//    endpoint omits and then persist the loss. So the result is always a union
//    with what is already known: discovery *adds* models, and pruning stays a
//    deliberate act (remove the entry from `models.json`).
//
// 2. A model `models.json` already describes keeps its description. The
//    endpoint answers a local upstream with a bare `{id}` — no context window,
//    no token cap, no reasoning flag — so a discovered id that overwrote a
//    curated entry would silently reset `maxTokens` and `contextWindow` to
//    defaults. Curated entries win; only genuinely new ids are synthesized.
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** The shortest `/v1/models` response worth supporting: `{ data: [{ id }] }`. */
const MODELS_PATH = "/models";
const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Per-model overrides for a discovered id, keyed by the id the endpoint returns.
 *
 * Needed because `{baseUrl}/models` says nothing about a model's limits, and pi
 * treats a missing `contextWindow`/`maxTokens` as zero. A discovered model with
 * no entry here still appears, using the fallback below.
 */
export interface DiscoveryModelOptions {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  /** `openai-completions` unless the provider serves something else. */
  api?: string;
}

export interface ProviderDiscoveryConfig {
  /** The provider id as it appears in `models.json` (the key under `providers`). */
  provider: string;
  /**
   * `GET` target. Defaults to the provider's configured `baseUrl` so a model in
   * `models.json` and its discovery agree on where the provider lives.
   */
  baseUrl?: string;
  /** Credential. A `$NAME` value resolves the same way `apiKey` does. */
  apiKey?: string;
  /** Send `Authorization: Bearer <key>`. Default true. */
  authHeader?: boolean;
  /** Extra request headers (e.g. a gateway's own virtual-key header). */
  headers?: Record<string, string>;
  /** Models to drop even if the endpoint lists them. */
  exclude?: string[];
  /** Only accept these ids. Empty/undefined means "accept all". */
  include?: string[];
  /** Applied to a discovered model that has no `models` entry and no per-id override. */
  defaults?: DiscoveryModelOptions;
  /** Per-id metadata overrides. */
  models?: Record<string, DiscoveryModelOptions>;
}

/** A model id as the endpoint reports it, before any curation is applied. */
export interface DiscoveredModel {
  id: string;
}

/**
 * The ids in a `/v1/models` payload.
 *
 * Tolerant on purpose: Bifrost answers OpenAI-shaped (`{data:[{id}]}`) while
 * some gateways answer a bare array or `{models:[{id}]}`. Anything else is an
 * error rather than an empty list — an empty list would look like "the provider
 * serves nothing" and, under a union merge, be silently indistinguishable from a
 * failed request.
 */
export function parseModelIds(payload: unknown): DiscoveredModel[] {
  const entries = Array.isArray(payload)
    ? payload
    : typeof payload === "object" && payload !== null
      ? ((payload as { data?: unknown }).data ?? (payload as { models?: unknown }).models)
      : undefined;
  if (!Array.isArray(entries)) {
    throw new Error("model list is not an array (expected {data:[{id}]} or [{id}])");
  }
  const seen = new Set<string>();
  const out: DiscoveredModel[] = [];
  for (const entry of entries) {
    const id =
      typeof entry === "string"
        ? entry
        : typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { id?: unknown }).id === "string"
          ? (entry as { id: string }).id
          : undefined;
    // A duplicate id would produce two picker rows keyed identically, so the
    // modelRefKey() `provider/modelId` key would collide.
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id });
  }
  return out;
}

/** Resolve `$NAME` credential values the way `models.json` does. */
function resolveCredential(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (value.startsWith("$")) {
    const resolved = process.env[value.slice(1)];
    return resolved && resolved.trim() ? resolved : undefined;
  }
  if (value.startsWith("!")) {
    // Executing a command here would mean running it on every catalog refresh,
    // which is not worth the surprise. Documented as unsupported.
    return undefined;
  }
  return value;
}

/** Normalize a base URL so `/v1` + `/models` cannot produce `//` or `/v1/v1/models`. */
function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? `${trimmed}${MODELS_PATH}` : `${trimmed}/v1${MODELS_PATH}`;
}

/**
 * Fetch one provider's live model ids.
 *
 * Throws on a non-2xx or an unreadable payload: a provider whose discovery fails
 * must keep the catalog it already had, so the caller backs off and the previous
 * list survives.
 */
export async function fetchProviderModels(
  config: ProviderDiscoveryConfig,
  baseUrl: string | undefined,
  signal: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<DiscoveredModel[]> {
  const url = config.baseUrl ?? baseUrl;
  if (!url) throw new Error(`provider "${config.provider}" has no baseUrl to discover models from`);

  const headers: Record<string, string> = { Accept: "application/json", ...config.headers };
  const key = resolveCredential(config.apiKey);
  // `authHeader` defaults to true: every provider this deployment discovers uses
  // a bearer token, and a gateway rejects an unauthenticated list with 401.
  if (key && config.authHeader !== false) headers.Authorization = `Bearer ${key}`;

  // Two signals: the caller's (a refresh generation being superseded) and a
  // per-request deadline, so a wedged provider cannot hold a session open.
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, timeout]);

  const response = await fetch(modelsUrl(url), { headers, signal: combined });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`.trim());
  }
  return parseModelIds(await response.json());
}

/**
 * Decide whether a discovered id should be surfaced.
 *
 * `exclude` wins over `include`: an explicitly excluded id is a deliberate "do
 * not offer this", and a broad `include` must not resurrect it.
 */
export function accepts(config: ProviderDiscoveryConfig, id: string): boolean {
  if (config.exclude?.includes(id)) return false;
  const include = config.include;
  return !include || include.length === 0 || include.includes(id);
}

/** The metadata a discovered model is offered with, given curation. */
export function metadataFor(config: ProviderDiscoveryConfig, id: string): DiscoveryModelOptions {
  return { ...config.defaults, ...config.models?.[id] };
}

/**
 * The union of a curated list and a discovered list.
 *
 * Curated entries are emitted first and unchanged (property 2 above); a
 * discovered id that is already curated is dropped, and a genuinely new id is
 * emitted with its curated metadata or the provider defaults. Order is stable so
 * a refresh that changes nothing produces an identical list.
 */
export function mergeDiscovered<T extends { id: string }>(
  curated: readonly T[],
  discovered: readonly DiscoveredModel[],
  build: (model: DiscoveredModel, index: number) => T,
): T[] {
  const known = new Set(curated.map((model) => model.id));
  const added: T[] = [];
  const seen = new Set<string>();
  discovered.forEach((model, index) => {
    if (known.has(model.id) || seen.has(model.id)) return;
    seen.add(model.id);
    added.push(build(model, index));
  });
  return [...curated, ...added];
}

/**
 * Turn discovered ids into the `ProviderModelConfig[]` pi expects from an
 * extension `refreshModels` hook.
 *
 * `curated` is what `models.json` already declares for this provider, so those
 * entries are passed through verbatim and keep their `maxTokens`,
 * `contextWindow`, pricing and sampling params.
 */
export function toProviderModels(
  config: ProviderDiscoveryConfig,
  curated: readonly ProviderModelConfig[],
  discovered: readonly DiscoveredModel[],
): ProviderModelConfig[] {
  return mergeDiscovered(curated, discovered, (model) => {
    const meta = metadataFor(config, model.id);
    return {
      id: model.id,
      name: model.id,
      // pi cannot stream a model with no `api`, so a discovered model is always
      // offered as an OpenAI-compatible chat model unless curated otherwise.
      api: meta.api ?? "openai-completions",
      input: ["text"],
      reasoning: meta.reasoning ?? false,
      contextWindow: meta.contextWindow ?? 0,
      maxTokens: meta.maxTokens ?? 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  });
}

/**
 * Read discovery config from a JSON file (`<agentDir>/discovery.json`).
 *
 * A file rather than env vars: the shape is per-provider and nested, and this
 * config is deployment data that arrives with the agent dir — the same way
 * `models.json` does — so the image stays generic and a new provider needs no
 * rebuild. A malformed file warns and disables discovery instead of failing
 * startup: a typo in an optional accelerator must not keep the UI from opening.
 *
 * Accepted shape (all keys optional):
 *
 *   { "providers": {
 *       "bifrost": {
 *         "baseUrl": "http://host:8081/v1",
 *         "apiKey": "$BIFROST_API_KEY",
 *         "authHeader": true,
 *         "exclude": ["lmstudio/mlx-community/Qwen3.8-27B-MTP-4bit"],
 *         "defaults": { "contextWindow": 32768, "maxTokens": 4096 },
 *         "models": { "lmstudio/mlx-community/Qwen3.5-9B-MLX-4bit": { "maxTokens": 8192 } }
 *       }
 *   } }
 */
export function parseDiscoveryConfig(
  raw: unknown,
  warn: (message: string) => void = (m) => console.warn(m),
): ProviderDiscoveryConfig[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warn("model discovery: discovery.json must be an object");
    return [];
  }
  const providers = (raw as { providers?: unknown }).providers;
  if (providers === undefined) return [];
  if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
    warn("model discovery: discovery.json `providers` must be an object keyed by provider id");
    return [];
  }
  const out: ProviderDiscoveryConfig[] = [];
  for (const [provider, value] of Object.entries(providers)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      warn(`model discovery: provider "${provider}" must be an object, skipping`);
      continue;
    }
    const entry = value as Partial<ProviderDiscoveryConfig> & { enabled?: boolean };
    // An explicit opt-out is useful for keeping the entry documented while it is
    // being debugged.
    if (entry.enabled === false) continue;
    if (!provider.trim()) {
      warn("model discovery: an empty provider id is not usable, skipping");
      continue;
    }
    out.push({ ...(entry as ProviderDiscoveryConfig), provider });
  }
  return out;
}
