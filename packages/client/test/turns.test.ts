// Turning a flat transcript into turns: one prompt, the work it caused folded
// away, and the reply that answers it.
//
// Two layers are pinned here:
//   1. `groupTurns` on hand-built entries — the split rules (reply detection,
//      steps vs trailing rows, counting) in isolation.
//   2. through `deriveTranscript` with real pi event shapes — that the two
//      projections compose, which is what the UI actually consumes.
import { describe, it, expect } from "vitest";
import { deriveTranscript, groupTurns } from "../src/transcript.js";
import type { TranscriptEntry, TranscriptTurnBody } from "../src/transcript.js";

function e(over: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return {
    kind: "message",
    role: "assistant",
    text: "",
    thinking: "",
    thinkingActive: false,
    toolCalls: [],
    raw: null,
    id: "e1",
    ...over,
  };
}

const prompt = (text: string, id: string): TranscriptEntry =>
  e({ role: "user", text, id, kind: "message" });

const tc = (id: string, over: { isError?: boolean } = {}) => ({
  id,
  name: "bash",
  argsPreview: "{}",
  output: "",
  done: true,
  isError: over.isError ?? false,
});

/** Every turn, with the lead rows dropped (most cases have none). */
function turns(entries: TranscriptEntry[]): TranscriptTurnBody[] {
  return groupTurns(entries).filter((t): t is TranscriptTurnBody => t.kind === "turn");
}

describe("groupTurns", () => {
  it("groups each prompt with everything up to the next prompt", () => {
    const out = turns([
      prompt("first", "u1"),
      e({ id: "a1", text: "one" }),
      prompt("second", "u2"),
      e({ id: "a2", text: "two" }),
    ]);

    expect(out).toHaveLength(2);
    expect(out[0].prompt!.text).toBe("first");
    expect(out[0].reply!.text).toBe("one");
    expect(out[1].prompt!.text).toBe("second");
    expect(out[1].reply!.text).toBe("two");
  });

  it("folds earlier steps, keeps the last speaking step as the reply", () => {
    const out = turns([
      prompt("do it", "u1"),
      e({ id: "s1", toolCalls: [tc("t1")] }),
      e({ id: "s2", text: "halfway", toolCalls: [tc("t2")] }),
      e({ id: "s3", text: "done" }),
    ]);

    expect(out[0].steps.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(out[0].reply!.id).toBe("s3");
  });

  it("counts steps, tool calls, failed calls, thoughts and duration", () => {
    const out = turns([
      prompt("do it", "u1"),
      e({
        id: "s1",
        thinking: "let me look",
        toolCalls: [tc("t1"), tc("t2", { isError: true })],
        meta: { durationMs: 1000, outputTokens: 40 },
      }),
      e({ id: "s2", toolCalls: [tc("t3")], meta: { durationMs: 500, outputTokens: 10 } }),
      e({ id: "s3", text: "done", meta: { durationMs: 9000, outputTokens: 900 } }),
    ]);

    expect(out[0].stats).toEqual({
      steps: 2,
      toolCalls: 3,
      toolErrors: 1,
      thoughts: 1,
      compactions: 0,
      durationMs: 1500,
      outputTokens: 50,
    });
  });

  it("leaves the reply's own numbers out of the group's totals", () => {
    // The reply is on screen with its own meta row; counting it in the header
    // would make the two disagree about how long the turn took.
    const out = turns([
      prompt("q", "u1"),
      e({ id: "s1", toolCalls: [tc("t1")], meta: { durationMs: 100 } }),
      e({ id: "a1", text: "answer", meta: { durationMs: 10_000 } }),
    ]);

    expect(out[0].stats.durationMs).toBe(100);
  });

  it("has no reply while the last step is still a bare tool call", () => {
    const out = turns([
      prompt("q", "u1"),
      e({ id: "s1", toolCalls: [tc("t1")], done: false } as Partial<TranscriptEntry>),
    ]);

    expect(out[0].reply).toBeUndefined();
    // the in-flight step is not folded away: the run must stay watchable
    expect(out[0].steps.map((s) => s.id)).toEqual(["s1"]);
  });

  it("treats a failed step with no prose as the reply", () => {
    const out = turns([prompt("q", "u1"), e({ id: "s1", error: "rate limited" })]);

    expect(out[0].reply!.error).toBe("rate limited");
    expect(out[0].steps).toEqual([]);
  });

  it("keeps a compaction in the steps and counts it in the header", () => {
    const out = turns([
      prompt("q", "u1"),
      {
        kind: "compaction",
        text: "compacted",
        thinking: "",
        thinkingActive: false,
        toolCalls: [],
        raw: null,
        id: "c1",
      },
      e({ id: "a1", text: "answer" }),
    ]);

    expect(out[0].steps.map((s) => s.id)).toEqual(["c1"]);
    expect(out[0].stats.compactions).toBe(1);
    // a compaction is not an assistant step
    expect(out[0].stats.steps).toBe(0);
  });

  it("keeps rows after the reply visible in `trailing`", () => {
    const out = turns([
      prompt("q", "u1"),
      e({ id: "a1", text: "answer" }),
      {
        kind: "system",
        text: "role → architect",
        thinking: "",
        thinkingActive: false,
        toolCalls: [],
        raw: null,
        id: "r1",
      },
    ]);

    expect(out[0].reply!.id).toBe("a1");
    expect(out[0].trailing.map((s) => s.id)).toEqual(["r1"]);
  });

  it("returns pre-prompt rows as one lead, never as a turn", () => {
    const rows = groupTurns([
      { ...e({ id: "sys1" }), kind: "system", text: "startup" } as TranscriptEntry,
      prompt("q", "u1"),
      e({ id: "a1", text: "answer" }),
    ]);

    expect(rows[0]).toMatchObject({ kind: "lead", id: "lead" });
    expect(rows[0].kind === "lead" && rows[0].entries.map((x) => x.id)).toEqual(["sys1"]);
    expect(rows.filter((r) => r.kind === "turn")).toHaveLength(1);
  });

  it("omits the lead entirely when the transcript opens with a prompt", () => {
    const rows = groupTurns([prompt("q", "u1"), e({ id: "a1", text: "answer" })]);
    expect(rows.map((r) => r.kind)).toEqual(["turn"]);
  });

  it("gives every turn a stable id derived from its prompt", () => {
    const rows = groupTurns([prompt("q", "u1"), prompt("q2", "u2")]);
    expect(rows.map((r) => r.id)).toEqual(["turn-u1", "turn-u2"]);
  });
});

describe("groupTurns over a live pi run", () => {
  const userMsg = { role: "user", id: "u1", content: [{ type: "text", text: "fix the build" }] };

  it("folds a reasoning + tool step and shows the final answer", () => {
    const entries = deriveTranscript({
      messages: [userMsg],
      events: [
        {
          type: "message_start",
          message: { role: "assistant", id: "a1", content: [] },
        },
        {
          type: "message_update",
          message: { role: "assistant", id: "a1", content: [] },
          assistantMessageEvent: { type: "thinking_delta", delta: "the build is red" },
        },
        { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { cmd: "make" } },
        { type: "tool_execution_end", toolCallId: "t1", result: { content: ["ok"] } },
        {
          type: "message_end",
          message: { role: "assistant", id: "a1", content: [], stopReason: "toolUse" },
        },
        {
          type: "message_start",
          message: { role: "assistant", id: "a2", content: [] },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            id: "a2",
            stopReason: "stop",
            content: [{ type: "text", text: "fixed it" }],
            usage: { output: 12 },
            durationMs: 2000,
          },
        },
      ],
    });

    const out = turns(entries);
    expect(out).toHaveLength(1);
    // the step that only reasoned and called a tool is folded away
    expect(out[0].steps.map((s) => s.id)).toEqual(["a1"]);
    expect(out[0].steps[0].thinking).toBe("the build is red");
    expect(out[0].steps[0].toolCalls.map((t) => t.id)).toEqual(["t1"]);
    // and the answer is what is shown
    expect(out[0].reply!.text).toBe("fixed it");
    expect(out[0].stats.toolCalls).toBe(1);
    expect(out[0].stats.thoughts).toBe(1);
  });
});
