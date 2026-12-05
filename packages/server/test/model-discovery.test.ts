// Discovery augments `models.json` with a provider's live /v1/models list.
//
// The bug this pins, measured on the deployment: `models.json` declared 2 local
// models while Bifrost was routing 5. pi's own refresh is a no-op for a
// `models.json` provider (there is no `fetchModels` in the composition layer),
// so three models were invisible in the picker and every newly served model
// needed a hand edit of a JSON file plus a redeploy.
//
// Two properties matter and are tested directly, because getting either wrong is
// worse than not discovering at all:
//   - discovery never SHRINKS the catalog (a local MLX server reports only its
//     loaded checkpoint; publishing that verbatim would delete the rest, and pi
//     persists what it publishes)
//   - discovery never OVERWRITES a curated entry's metadata (the endpoint answers
//     a bare `{id}`, so replacing a curated model would reset its maxTokens)
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  accepts,
  fetchProviderModels,
  metadataFor,
  mergeDiscovered,
  parseDiscoveryConfig,
  parseModelIds,
  toProviderModels,
  type ProviderDiscoveryConfig,
} from "../src/model-discovery.js";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const cfg: ProviderDiscoveryConfig = { provider: "bifrost", baseUrl: "http://gw:8081/v1" };

function curated(id: string, maxTokens = 4096): ProviderModelConfig {
  return {
    id,
    name: `Curated ${id}`,
    api: "openai-completions",
    input: ["text"],
    reasoning: true,
    contextWindow: 32768,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseModelIds", () => {
  it("reads Bifrost's OpenAI-shaped payload", () => {
    expect(parseModelIds({ data: [{ id: "a/one" }, { id: "a/two" }] })).toEqual([
      { id: "a/one" },
      { id: "a/two" },
    ]);
  });

  it("also reads a bare array and {models:[...]}", () => {
    expect(parseModelIds([{ id: "x" }])).toEqual([{ id: "x" }]);
    expect(parseModelIds({ models: [{ id: "y" }] })).toEqual([{ id: "y" }]);
    expect(parseModelIds(["z"])).toEqual([{ id: "z" }]);
  });

  it("drops duplicates, since the picker keys on provider/modelId", () => {
    expect(parseModelIds({ data: [{ id: "dup" }, { id: "dup" }] })).toEqual([{ id: "dup" }]);
  });

  it("throws on a shape it cannot read rather than reporting an empty catalog", () => {
    // An empty list is indistinguishable from "serves nothing", which under a
    // union merge would silently look like success.
    expect(() => parseModelIds({ nope: true })).toThrow(/not an array/);
    expect(() => parseModelIds(null)).toThrow();
  });
});

describe("mergeDiscovered", () => {
  it("keeps every curated model even when the endpoint omits it", () => {
    // The regression this prevents: a local server reports only its loaded
    // checkpoint, so a verbatim publish would drop the other curated models.
    const merged = mergeDiscovered([curated("keep/me")], [{ id: "new/one" }], (m) => curated(m.id));
    expect(merged.map((m) => m.id)).toEqual(["keep/me", "new/one"]);
  });

  it("does not duplicate an id that is both curated and discovered", () => {
    const merged = mergeDiscovered([curated("both")], [{ id: "both" }], (m) => curated(m.id));
    expect(merged.map((m) => m.id)).toEqual(["both"]);
  });

  it("is stable: a refresh that discovers nothing new returns the same order", () => {
    const each = (): ProviderModelConfig[] =>
      toProviderModels(cfg, [curated("a"), curated("b")], [{ id: "a" }, { id: "b" }]);
    expect(each().map((m) => m.id)).toEqual(each().map((m) => m.id));
  });
});

describe("toProviderModels", () => {
  it("leaves a curated entry's metadata untouched", () => {
    const out = toProviderModels(cfg, [curated("same", 8192)], [{ id: "same" }]);
    expect(out).toHaveLength(1);
    // the endpoint knows nothing about limits; if it won, this would be 0
    expect(out[0].maxTokens).toBe(8192);
    expect(out[0].contextWindow).toBe(32768);
    expect(out[0].name).toBe("Curated same");
  });

  it("synthesizes a discovered-only model with defaults + per-id overrides", () => {
    const withOverrides: ProviderDiscoveryConfig = {
      ...cfg,
      defaults: { contextWindow: 32768, maxTokens: 4096 },
      models: { "special/one": { maxTokens: 8192, reasoning: true } },
    };
    const out = toProviderModels(withOverrides, [], [{ id: "plain/one" }, { id: "special/one" }]);
    expect(out.map((m) => m.id)).toEqual(["plain/one", "special/one"]);
    expect(out[0]).toMatchObject({ maxTokens: 4096, contextWindow: 32768, reasoning: false });
    expect(out[1]).toMatchObject({ maxTokens: 8192, contextWindow: 32768, reasoning: true });
    // pi cannot stream a model without an api
    expect(out.every((m) => m.api === "openai-completions")).toBe(true);
  });

  it("offers a discovered model with no metadata at all rather than dropping it", () => {
    const out = toProviderModels(cfg, [], [{ id: "bare" }]);
    expect(out.map((m) => m.id)).toEqual(["bare"]);
    expect(out[0].contextWindow).toBe(0);
  });
});

describe("accepts", () => {
  it("honours include as an allow-list", () => {
    expect(accepts({ ...cfg, include: ["a"] }, "a")).toBe(true);
    expect(accepts({ ...cfg, include: ["a"] }, "b")).toBe(false);
  });

  it("lets exclude win over a broad include", () => {
    expect(accepts({ ...cfg, include: ["a"], exclude: ["a"] }, "a")).toBe(false);
  });

  it("accepts everything with no filters", () => {
    expect(accepts(cfg, "anything")).toBe(true);
  });
});

describe("metadataFor", () => {
  it("layers a per-id override over the provider defaults", () => {
    const c: ProviderDiscoveryConfig = {
      ...cfg,
      defaults: { contextWindow: 1000, maxTokens: 10 },
      models: { x: { maxTokens: 99 } },
    };
    expect(metadataFor(c, "x")).toEqual({ contextWindow: 1000, maxTokens: 99 });
  });
});

describe("fetchProviderModels", () => {
  it("calls /v1/models on the configured base URL with a bearer token", async () => {
    const calls: { url: string; auth?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        calls.push({ url, auth: init.headers.Authorization });
        return new Response(JSON.stringify({ data: [{ id: "m/one" }] }), { status: 200 });
      }),
    );
    const got = await fetchProviderModels(
      { ...cfg, apiKey: "literal-key" },
      undefined,
      AbortSignal.timeout(1000),
    );
    expect(got).toEqual([{ id: "m/one" }]);
    expect(calls[0].url).toBe("http://gw:8081/v1/models");
    expect(calls[0].auth).toBe("Bearer literal-key");
  });

  it("does not double a /v1 that is already in the base URL", async () => {
    let seen = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seen = url;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }),
    );
    await fetchProviderModels(cfg, undefined, AbortSignal.timeout(1000));
    expect(seen).toBe("http://gw:8081/v1/models");
  });

  it("resolves a $NAME credential from the environment", async () => {
    process.env.UIPI_TEST_KEY = "env-key";
    let auth: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: { headers: Record<string, string> }) => {
        auth = init.headers.Authorization;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }),
    );
    await fetchProviderModels(
      { ...cfg, apiKey: "$UIPI_TEST_KEY" },
      undefined,
      AbortSignal.timeout(1000),
    );
    expect(auth).toBe("Bearer env-key");
    delete process.env.UIPI_TEST_KEY;
  });

  it("throws on a non-2xx so the caller keeps the previous catalog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401, statusText: "Unauthorized" })),
    );
    await expect(fetchProviderModels(cfg, undefined, AbortSignal.timeout(1000))).rejects.toThrow(
      /401/,
    );
  });

  it("falls back to the configured base URL when no override is given", async () => {
    let seen = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seen = url;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }),
    );
    await fetchProviderModels(
      { provider: "p" },
      "http://from-models-json/v1",
      AbortSignal.timeout(1000),
    );
    expect(seen).toBe("http://from-models-json/v1/models");
  });
});

describe("parseDiscoveryConfig", () => {
  it("reads a providers map and stamps the provider id", () => {
    const out = parseDiscoveryConfig({
      providers: { bifrost: { baseUrl: "http://gw/v1", apiKey: "$K" } },
    });
    expect(out).toEqual([{ provider: "bifrost", baseUrl: "http://gw/v1", apiKey: "$K" }]);
  });

  it("skips an entry that opts out", () => {
    expect(parseDiscoveryConfig({ providers: { p: { enabled: false } } })).toEqual([]);
  });

  it("treats a missing file (undefined) as no discovery", () => {
    expect(parseDiscoveryConfig(undefined)).toEqual([]);
  });

  it("warns and disables on a malformed file instead of throwing", () => {
    const warn = vi.fn();
    expect(parseDiscoveryConfig("nope", warn)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("must be an object"));
  });

  it("skips one bad provider without dropping the good ones", () => {
    const warn = vi.fn();
    const out = parseDiscoveryConfig(
      { providers: { bad: "nope", good: { baseUrl: "http://gw/v1" } } },
      warn,
    );
    expect(out.map((p) => p.provider)).toEqual(["good"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"bad"'));
  });
});
