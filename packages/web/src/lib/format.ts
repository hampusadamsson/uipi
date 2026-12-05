/**
 * Format a context-token count for display: `850 ctx` below 1k, `12k ctx` above.
 *
 * Below 1k the rounded form would read "0k ctx", so the exact count is shown.
 */
export function fmtCtx(n: number): string {
  return n < 1000 ? `${Math.round(n)} ctx` : `${Math.round(n / 1000)}k ctx`;
}

import type { TurnStats } from "@uipi/client";

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** A duration as `850ms` / `34.2s`, the same shape the message meta row uses. */
export function fmtDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * What a collapsed turn did, as short parts for one faint line:
 * `4 steps · 9 tool calls · 2 thoughts · 34.2s`.
 *
 * Zero is omitted rather than printed: a count that never happened is noise,
 * and the line's job is to say whether opening the group is worth it. Steps and
 * tool calls are the two that decide that, so they lead.
 */
export function fmtTurnStats(stats: TurnStats): string[] {
  const parts: string[] = [];
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  if (stats.steps > 0) parts.push(plural(stats.steps, "step", "steps"));
  if (stats.toolCalls > 0) parts.push(plural(stats.toolCalls, "tool call", "tool calls"));
  if (stats.toolErrors > 0) parts.push(plural(stats.toolErrors, "failed call", "failed calls"));
  if (stats.thoughts > 0) parts.push(plural(stats.thoughts, "thought", "thoughts"));
  if (stats.compactions > 0) parts.push(plural(stats.compactions, "compaction", "compactions"));
  if (stats.durationMs !== undefined) parts.push(fmtDuration(stats.durationMs));
  return parts;
}

/**
 * Format a message timestamp (unix ms) as a wall-clock time in the reader's own
 * zone: `14:32` for today, `Nov 19 14:32` for anything older.
 *
 * The date is only spelled out when it adds information — a same-day transcript
 * is the common case, and repeating the date on every row is noise. Locale is
 * pinned to `en-US` rather than the browser's so the format stays one shape.
 */
export function fmtTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return time;
  const day = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${day} ${time}`;
}
