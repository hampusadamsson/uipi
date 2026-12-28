// The landing picks a role, model and thinking level before any session exists.
//
// Those picks ride along with `proto.newSession` and the server applies them to
// the fresh session *before* the `proto.attached` snapshot is sent, so the
// first prompt already runs under them and the header chips show the truth.
// Pinned here:
//
//  1. A role pick runs the extension's own `/role` command (with the quiet
//     origin tag, so the confirmation does not toast over the chip).
//  2. Model and thinking are applied after the role — a role is a preset that
//     sets both, so an explicit pick has to win.
//  3. A pick that cannot be applied (unknown model, bad level) is reported but
//     never refuses the session or swallows the prompt.
//  4. An absent setup leaves the session exactly as pi created it: no extra
//     prompt, no model or thinking call.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { SessionService, type CreateRuntimeFn } from "../src/sessions.js";
import type { Subscriber } from "../src/types.js";
import type { S2C } from "@uipi/protocol";

/** A fake AgentSession recording what the setup path calls, in order. */
type Call = { what: "prompt" | "setModel" | "thinking"; value: string };

function fakeRuntime(
  opts: { model?: { provider: string; modelId: string }; roleCommand?: boolean } = {},
) {
  const calls: Call[] = [];
  const session = {
    isIdle: true,
    thinkingLevel: "medium",
    messages: [] as unknown[],
    model: { provider: "p", id: "m" },
    sessionFile: undefined,
    sessionManager: { getBranch: () => [] },
    getActiveToolNames: () => ["read"],
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    // the roles extension registers `/role`: without it the server must not
    // feed the literal text to the model
    extensionRunner: {
      getRegisteredCommands: () =>
        opts.roleCommand === false ? [] : [{ name: "role", invocationName: "role" }],
    },
    prompt: (text: string) => {
      calls.push({ what: "prompt", value: text });
      return Promise.resolve();
    },
    setModel: (model: { provider: string; id: string }) => {
      calls.push({ what: "setModel", value: `${model.provider}/${model.id}` });
      return Promise.resolve(true);
    },
    setThinkingLevel: (level: string) => {
      calls.push({ what: "thinking", value: level });
    },
    modelRuntime: {
      getModel: (provider: string, modelId: string) =>
        opts.model && opts.model.provider === provider && opts.model.modelId === modelId
          ? { provider, id: modelId }
          : undefined,
    },
    bindExtensions: () => Promise.resolve(),
    subscribe: () => () => {},
  };
  return {
    calls,
    createRuntime: (() => Promise.resolve({ session, services: {} })) as unknown as CreateRuntimeFn,
  };
}

/** Materialize one session through the real `proto.newSession` path. */
async function create(
  msg: Record<string, unknown>,
  opts?: { model?: { provider: string; modelId: string }; roleCommand?: boolean },
): Promise<{ frames: S2C[]; calls: Call[]; sessionId: string }> {
  const agentDir = mkdtempSync(join(tmpdir(), "uipi-setup-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "uipi-setup-cwd-"));
  const pi = fakeRuntime(opts);
  const svc = new SessionService(pi.createRuntime);
  const frames: S2C[] = [];
  const sub: Subscriber = { send: (m) => frames.push(m) };
  await svc.handle(
    { type: "proto.newSession", cwd, agentDir, ...msg } as never,
    (m) => frames.push(m as S2C),
    sub,
  );
  const attached = frames.find((m) => m.type === "proto.attached") as
    { sessionId: string } | undefined;
  expect(attached, "no attach frame: the create was refused").toBeDefined();
  return { frames, calls: pi.calls, sessionId: attached!.sessionId };
}

describe("proto.newSession initial setup", () => {
  it("applies role, then model, then thinking level — before the attach snapshot", async () => {
    const { frames, calls } = await create(
      {
        role: "architect",
        model: { provider: "bifrost", modelId: "opencode-go/glm-5.3" },
        thinkingLevel: "high",
      },
      { model: { provider: "bifrost", modelId: "opencode-go/glm-5.3" } },
    );

    // the role is a preset that sets model and thinking, so the explicit picks
    // must come after it to win
    expect(calls).toEqual([
      { what: "prompt", value: "/role architect" },
      { what: "setModel", value: "bifrost/opencode-go/glm-5.3" },
      { what: "thinking", value: "high" },
    ]);
    // the client got one snapshot, and the picks were not reported as errors
    expect(frames.filter((m) => m.type === "proto.attached")).toHaveLength(1);
    expect(frames.filter((m) => m.type === "proto.error")).toEqual([]);
  });

  it("an explicit roleless pick runs /role none", async () => {
    const { calls } = await create({ role: null });
    expect(calls).toEqual([{ what: "prompt", value: "/role none" }]);
  });

  it("never feeds a literal /role prompt to the model when the roles extension is absent", async () => {
    const { calls, frames } = await create({ role: "architect" }, { roleCommand: false });
    // the prompt would otherwise become the session's first user message
    expect(calls).toEqual([]);
    // and the session is still created, not refused
    expect(frames.some((m) => m.type === "proto.attached")).toBe(true);
  });

  it("leaves the session untouched when the landing picked nothing", async () => {
    const { calls } = await create({});
    expect(calls).toEqual([]);
  });

  it("reports a bad model pick without refusing the session", async () => {
    const { frames } = await create({
      model: { provider: "nope", modelId: "missing" },
    });
    const errors = frames.filter((m) => m.type === "proto.error") as { message: string }[];
    expect(errors.some((e) => e.message.includes("unknown model nope/missing"))).toBe(true);
  });

  it("reports a bad thinking level without refusing the session", async () => {
    const { frames, calls } = await create({ thinkingLevel: "turbo" });
    const errors = frames.filter((m) => m.type === "proto.error") as { message: string }[];
    expect(errors.some((e) => e.message.includes("unknown thinking level"))).toBe(true);
    expect(calls).toEqual([]);
  });
});
