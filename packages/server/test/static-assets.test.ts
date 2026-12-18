// The web bundle is served by @uipi/server with a hand-written file handler, so
// the PWA install surface (manifest, icons) depends on this MIME table plus the
// SPA fallback not answering missing assets with 200 text/html.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/transport.js";
import { SessionService } from "../src/sessions.js";

let httpServer: import("node:http").Server;
let base = "";

beforeAll(async () => {
  const staticDir = mkdtempSync(join(tmpdir(), "uipi-static-"));
  mkdirSync(join(staticDir, "icons"));
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>uipi</title>");
  writeFileSync(join(staticDir, "manifest.webmanifest"), "{}");
  writeFileSync(join(staticDir, "icons", "icon-192.png"), "png");

  const svc = new SessionService(undefined as never);
  const created = createServer({ port: 0, staticDir }, svc);
  httpServer = created.httpServer;
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  httpServer.close();
});

describe("static asset serving", () => {
  it("serves the manifest as application/manifest+json, revalidated", async () => {
    const res = await fetch(`${base}/manifest.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/manifest+json");
    expect(res.headers.get("cache-control")).toBe("must-revalidate");
  });

  it("serves icons as image/png", async () => {
    const res = await fetch(`${base}/icons/icon-192.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  it("falls back to index.html for extensionless routes (SPA)", async () => {
    const res = await fetch(`${base}/settings`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html");
    expect(await res.text()).toContain("<title>uipi</title>");
  });

  it("404s a missing file instead of the SPA fallback", async () => {
    const res = await fetch(`${base}/nope.js`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).not.toBe("text/html");
  });

  it("404s a missing icon", async () => {
    const res = await fetch(`${base}/icons/nope.png`);
    expect(res.status).toBe(404);
  });

  it("refuses path traversal", async () => {
    const res = await fetch(`${base}/../package.json`);
    expect([403, 404]).toContain(res.status);
  });
});
