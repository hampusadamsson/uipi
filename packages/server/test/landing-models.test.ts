// The landing's model picker asks for the catalog *before* any session exists.
//
// The bug this pins: `proto.listModels` only ever answered from "the first live
// session", so a freshly loaded tab with no session open got an empty list and
// a landing model picker that could not pick anything. The cached answer fixes
// closing the last session, but a brand-new process had no cache either — the
// catalog has to be composed from the agent dir itself, offline.
import { describe, it, expect } from "vitest";
import { SessionService } from "../src/sessions.js";
import type { S2C } from "@uipi/protocol";

type ModelsFrame = { type: "proto.models"; models: { provider: string; modelId: string }[] };

describe("proto.listModels with no live session", () => {
  it("answers from the server's own config, offline, so the landing can pick a model", async () => {
    // no runtime factory: a request that tried to materialize a session here
    // would blow up, which is exactly what must not happen on the landing
    const svc = new SessionService(undefined as never);
    const sent: S2C[] = [];

    await svc.handle({ type: "proto.listModels" }, (m) => sent.push(m), {
      send: (m) => sent.push(m),
    });

    const frame = sent.find((m): m is S2C & ModelsFrame => m.type === "proto.models");
    expect(frame, "no proto.models answer").toBeDefined();
    // an empty catalog is a valid answer for an agent dir with no providers,
    // but the reply must still be the model frame — never an error
    expect(sent.some((m) => m.type === "proto.error")).toBe(false);
    expect(Array.isArray(frame!.models)).toBe(true);
  });
});
