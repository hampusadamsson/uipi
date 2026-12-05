// Context-token formatting shared by the message meta row, the header and the
// session list: small counts stay exact so they cannot render as "0k ctx".
import { describe, it, expect } from "vitest";
import { fmtCtx, fmtDuration, fmtTime, fmtTurnStats } from "../src/lib/format.js";

describe("fmtCtx", () => {
  it("keeps sub-thousand counts exact", () => {
    expect(fmtCtx(850)).toBe("850 ctx");
    expect(fmtCtx(999)).toBe("999 ctx");
  });

  it("rounds thousands and up to Nk", () => {
    expect(fmtCtx(1000)).toBe("1k ctx");
    expect(fmtCtx(12_400)).toBe("12k ctx");
  });
});

describe("fmtTime", () => {
  /** a local-time Date, so the assertions do not depend on the test machine's zone */
  const at = (y: number, mo: number, d: number, h: number, mi: number): number =>
    new Date(y, mo - 1, d, h, mi).getTime();

  it("shows just the wall clock for a message from today", () => {
    const now = new Date();
    expect(fmtTime(at(now.getFullYear(), now.getMonth() + 1, now.getDate(), 9, 5))).toBe("09:05");
  });

  it("adds the date for anything older", () => {
    const now = new Date();
    expect(fmtTime(at(now.getFullYear() - 1, 12, 19, 14, 32))).toBe("Dec 19 14:32");
  });

  it("returns nothing for an unparseable time", () => {
    expect(fmtTime(Number.NaN)).toBe("");
  });
});

describe("fmtDuration", () => {
  it("keeps sub-second durations in ms", () => {
    expect(fmtDuration(850)).toBe("850ms");
  });

  it("shows longer durations in seconds to one decimal", () => {
    expect(fmtDuration(34_200)).toBe("34.2s");
  });
});

describe("fmtTurnStats", () => {
  const base = { steps: 0, toolCalls: 0, toolErrors: 0, thoughts: 0, compactions: 0 };

  it("leads with the two counts that decide whether opening is worth it", () => {
    expect(
      fmtTurnStats({ ...base, steps: 3, toolCalls: 7, thoughts: 2, durationMs: 12_300 }),
    ).toEqual(["3 steps", "7 tool calls", "2 thoughts", "12.3s"]);
  });

  it("omits what never happened instead of printing zeros", () => {
    expect(fmtTurnStats({ ...base, steps: 1 })).toEqual(["1 step"]);
    expect(fmtTurnStats(base)).toEqual([]);
  });

  it("singularises a count of one", () => {
    expect(fmtTurnStats({ ...base, steps: 1, toolCalls: 1, toolErrors: 1 })).toEqual([
      "1 step",
      "1 tool call",
      "1 failed call",
    ]);
  });
});
