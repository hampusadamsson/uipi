// End-to-end: the discovery hook, registered on a real pi runtime, puts a model
// the provider serves but `models.json` never declared into the picker's list.
//
// This is the actual defect being fixed. Unit tests cover the merge rules; this
// one covers the wiring — that `installModelDiscovery` + pi's own
// `refresh({ allowNetwork: true })` produces a `getAvailableSnapshot()` row that
// `pi.setModel` can then resolve, which is exactly what the picker sends.
//
// Session create no longer awaits that online pass (see refreshModelCatalog in
// src/sessions.ts), so these tests drive it explicitly through
// `refreshModelCatalogOnce`, which is the awaited call the background refresh makes.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installModelDiscovery, refreshModelCatalogOnce } from "../src/sessions.js";
import type { DiscoveryRuntime } from "../src/sessions.js";

function agentDir(providers: Record<string, unknown>): { agentDir: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "uipi-disc-"));
  const cwd = mkdtempSync(join(tmpdir(), "uipi-disc-cwd-"));
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({ $schema: "https://pi.dev/schemas/models.schema.json", providers }),
  );
  // a models.json provider is only "available" once a credential exists
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({ disc: { type: "api_key", key: "sk-test" } }),
  );
  return { agentDir: dir, cwd };
}

const curatedProvider = {
  disc: {
    name: "Discovery Test",
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    apiKey: "$DISC_KEY",
    authHeader: true,
    models: [
      {
        id: "curated/kept",
        reasoning: true,
        contextWindow: 32768,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("discovery reaches the picker", () => {
  it("adds an id the endpoint serves but models.json never declared", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: "curated/kept" }, { id: "live/new" }] }), {
            status: 200,
          }),
      ),
    );
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    installModelDiscovery(runtime, [{ provider: "disc", apiKey: "literal" }], () => {});
    await refreshModelCatalogOnce(runtime);

    const ids = (runtime.getModels?.("disc") ?? []).map((m) => String(m.id));
    expect(ids).toContain("live/new");
    // and the curated model survived the publish
    expect(ids).toContain("curated/kept");
  });

  it("keeps curated metadata rather than the bare id the endpoint returns", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: "curated/kept" }] }), { status: 200 }),
      ),
    );
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    installModelDiscovery(runtime, [{ provider: "disc", apiKey: "literal" }], () => {});
    await refreshModelCatalogOnce(runtime);

    const model = services.modelRuntime.getModel("disc", "curated/kept") as unknown as {
      maxTokens?: number;
      contextWindow?: number;
    };
    expect(model.maxTokens).toBe(4096);
    expect(model.contextWindow).toBe(32768);
  });

  it("resolves the discovered model by provider+id, as pi.setModel asks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ data: [{ id: "live/new" }] }), { status: 200 }),
      ),
    );
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    installModelDiscovery(runtime, [{ provider: "disc", apiKey: "literal" }], () => {});
    await refreshModelCatalogOnce(runtime);

    expect(services.modelRuntime.getModel("disc", "live/new")).toBeDefined();
  });

  it("keeps the curated catalog when the provider is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    const log = vi.fn();
    installModelDiscovery(runtime, [{ provider: "disc", apiKey: "literal" }], log);
    await refreshModelCatalogOnce(runtime);

    // a provider that is down must not take its known models with it
    expect((runtime.getModels?.("disc") ?? []).map((m) => String(m.id))).toContain("curated/kept");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("disc"));
  });

  it("does not shrink the catalog when the endpoint omits a curated model", async () => {
    // The MLX case: /v1/models reports only the loaded checkpoint.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ data: [{ id: "live/new" }] }), { status: 200 }),
      ),
    );
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    installModelDiscovery(runtime, [{ provider: "disc", apiKey: "literal" }], () => {});
    await refreshModelCatalogOnce(runtime);

    const ids = (runtime.getModels?.("disc") ?? []).map((m) => String(m.id));
    expect(ids).toEqual(expect.arrayContaining(["curated/kept", "live/new"]));
  });

  it("does not shrink when a late offline refresh lands after the online one", async () => {
    // `registerProvider` fires an unawaited refresh({allowNetwork:false}) right
    // after registering. If that pass answered with only the curated list it
    // would replace the discovered union with a smaller catalog — this was a
    // real, intermittent failure (~1 in 3 runs) before the hook remembered what
    // it had discovered.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ data: [{ id: "live/new" }] }), { status: 200 }),
      ),
    );
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    installModelDiscovery(runtime, [{ provider: "disc", apiKey: "literal" }], () => {});
    await refreshModelCatalogOnce(runtime);
    // a second, offline pass stands in for the racing background refresh
    await runtime.refresh({ allowNetwork: false });

    const ids = (runtime.getModels?.("disc") ?? []).map((m) => String(m.id));
    expect(ids).toEqual(expect.arrayContaining(["curated/kept", "live/new"]));
  });

  it("is a no-op for a provider that is not in models.json", async () => {
    const { agentDir: dir, cwd } = agentDir(curatedProvider);
    const services = await createAgentSessionServices({ cwd, agentDir: dir });
    const runtime = services.modelRuntime as unknown as DiscoveryRuntime;

    const log = vi.fn();
    installModelDiscovery(runtime, [{ provider: "absent", apiKey: "x" }], log);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("not configured"));
  });
});
