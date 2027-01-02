// A new session must refresh its provider model catalogs over the network —
// without making the session wait for it.
//
// The bug this pins: `createAgentSessionServices` builds the runtime with
// `refresh({ allowNetwork: false })`, so a session inherits whatever catalog was
// last written to disk by *some other* pi process. uipi never refreshed over the
// network, so a Bifrost list written days earlier was served forever — including
// a bare `qwen/qwen3.5-9b` id whose upstream had since been renamed, which
// Bifrost cannot route. Picking it failed the turn with
// "could not auto resolve a provider for the request".
//
// The other bug: awaiting that network pass in the create path. `/v1/models`
// answers slower than the per-provider timeout, so every session create paid the
// full abort and the first message on the landing took ~9 s to appear. So the
// awaited helper is offline-only (`refreshModelCatalog`), the online pass is
// fired and forgotten (`refreshModelCatalogInBackground`, throttled per process),
// and the awaited online pass (`refreshModelCatalogOnce`) exists for the
// integration tests that need to drive it deterministically.
//
// A failed refresh still degrades to the cache instead of failing the session.
import { describe, it, expect, vi } from "vitest";
import {
  refreshModelCatalog,
  refreshModelCatalogInBackground,
  refreshModelCatalogOnce,
} from "../src/sessions.js";

describe("refreshModelCatalog (the awaited, offline-safe create path)", () => {
  it("stays offline so session create never waits on the endpoint", async () => {
    const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: {} });

    await refreshModelCatalog({ refresh });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: false });
  });

  it("swallows a refresh failure so the session still opens", async () => {
    const refresh = vi.fn().mockRejectedValue(new Error("offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(refreshModelCatalog({ refresh })).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("model catalog refresh failed"));
    warn.mockRestore();
  });

  it("is a no-op when the runtime has no refresh (a minimal or fake session)", async () => {
    await expect(refreshModelCatalog(undefined)).resolves.toBeUndefined();
    await expect(
      refreshModelCatalog({} as unknown as { refresh: () => Promise<unknown> }),
    ).resolves.toBeUndefined();
  });
});

describe("refreshModelCatalogOnce (the awaited online pass, for tests)", () => {
  it("asks for a network refresh", async () => {
    const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: {} });

    await refreshModelCatalogOnce({ refresh });

    expect(refresh).toHaveBeenCalledTimes(1);
    // without allowNetwork the provider answers from its on-disk cache, which is
    // exactly the stale list this exists to replace
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: true });
  });

  it("swallows a refresh failure", async () => {
    const refresh = vi.fn().mockRejectedValue(new Error("offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(refreshModelCatalogOnce({ refresh })).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("model catalog refresh failed"));
    warn.mockRestore();
  });
});

describe("refreshModelCatalogInBackground", () => {
  it("does not delay the caller and skips a second refresh inside the throttle window", async () => {
    // A deferred that only resolves once the test says so: if the helper ever
    // became awaitable, the return below would never run.
    let resolveRefresh: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveRefresh = resolve;
    });
    const refresh = vi.fn().mockReturnValue(pending);

    const runtime = { refresh };
    const returned = refreshModelCatalogInBackground(runtime);

    // returns synchronously, while the fake refresh is still hanging
    expect(returned).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({ allowNetwork: true });

    // a second create within the 60 s window starts nothing — even with a fresh
    // runtime, which is what session create builds every time
    refreshModelCatalogInBackground({ refresh });
    expect(refresh).toHaveBeenCalledTimes(1);

    resolveRefresh({ aborted: false, errors: {} });
    await pending;
    // and the throttle still holds after the first pass settles
    refreshModelCatalogInBackground(runtime);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when the runtime has no refresh", () => {
    expect(() => refreshModelCatalogInBackground(undefined)).not.toThrow();
    expect(() =>
      refreshModelCatalogInBackground({} as unknown as { refresh: () => Promise<unknown> }),
    ).not.toThrow();
  });
});
