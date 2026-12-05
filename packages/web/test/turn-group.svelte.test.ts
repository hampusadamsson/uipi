// One prompt's work, folded: the group header reports what happened, opens
// while the run is live, closes on its own when the answer lands, and stages a
// manual toggle over the automatic behaviour.
import { describe, it, expect, afterEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import TurnGroup from "../src/components/TurnGroup.svelte";
import type { TranscriptEntry, TranscriptTurnBody, TurnStats } from "@uipi/client";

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

const stats = (over: Partial<TurnStats> = {}): TurnStats => ({
  steps: 0,
  toolCalls: 0,
  toolErrors: 0,
  thoughts: 0,
  compactions: 0,
  ...over,
});

function turn(over: Partial<TranscriptTurnBody> = {}): TranscriptTurnBody {
  return {
    kind: "turn",
    id: "turn-u1",
    prompt: e({ role: "user", text: "fix the build", id: "u1" }),
    steps: [],
    reply: e({ text: "done", id: "a2" }),
    trailing: [],
    stats: stats(),
    ...over,
  };
}

let host: HTMLElement;
let component: ReturnType<typeof mount> | null = null;

type Rendered = {
  update: (t: TranscriptTurnBody) => void;
  trigger: () => HTMLButtonElement | null;
  summary: () => string;
  /** the collapsible content element, whether or not it is shown */
  steps: () => HTMLElement | null;
  /** whether the group is open, read off bits-ui's own state attribute */
  stepsVisible: () => boolean;
};

function render(t: TranscriptTurnBody, expanded = false): Rendered {
  host = document.createElement("div");
  document.body.appendChild(host);
  const props = $state({ turn: t, expanded });
  component = mount(TurnGroup, { target: host, props });
  flushSync();
  const content = () => host.querySelector<HTMLElement>("[data-slot=collapsible-content]");
  return {
    update(next) {
      props.turn = next;
      flushSync();
    },
    trigger() {
      return host.querySelector<HTMLButtonElement>("[data-testid=turn-steps-trigger]");
    },
    summary() {
      return host
        .querySelector<HTMLElement>("[data-testid=turn-steps-summary]")!
        .textContent!.trim();
    },
    steps: content,
    // `data-state` is bits-ui's own open/closed flag; the `hidden` attribute
    // lands a tick later, when its presence manager settles.
    stepsVisible() {
      return host.querySelector("[data-slot=collapsible]")?.getAttribute("data-state") === "open";
    },
  };
}

afterEach(() => {
  if (component) unmount(component);
  component = null;
  host?.remove();
});

describe("turn group", () => {
  it("shows the prompt and the reply in full, with no group to open when nothing was folded", () => {
    const r = render(turn());

    expect(host.textContent).toContain("fix the build");
    expect(host.textContent).toContain("done");
    expect(r.trigger()).toBeNull();
  });

  it("reports what the folded work was", () => {
    const r = render(
      turn({
        steps: [e({ id: "s1", toolCalls: [] })],
        stats: stats({ steps: 4, toolCalls: 9, toolErrors: 1, thoughts: 2, durationMs: 34_200 }),
      }),
    );

    expect(r.summary()).toBe("4 steps · 9 tool calls · 1 failed call · 2 thoughts · 34.2s");
    // the count is a summary, not a list: no tool card is rendered up front
    expect(host.querySelectorAll("pre")).toHaveLength(0);
  });

  it("closes once the reply has landed", () => {
    const r = render(
      turn({
        steps: [e({ id: "s1", toolCalls: [] })],
        reply: e({ text: "all done", id: "a2" }),
        stats: stats({ steps: 1 }),
      }),
    );

    expect(r.trigger()).not.toBeNull();
    expect(r.stepsVisible()).toBe(false);
    expect(r.trigger()!.textContent).toContain("show");
  });

  it("opens the toggle to reveal the folded steps", () => {
    const r = render(
      turn({
        steps: [e({ id: "s1", text: "looking", toolCalls: [] })],
        stats: stats({ steps: 1 }),
      }),
    );

    r.trigger()!.click();
    flushSync();

    expect(r.stepsVisible()).toBe(true);
    expect(r.steps()!.textContent).toContain("looking");
    expect(r.trigger()!.textContent).toContain("hide");
  });

  it("stays open while the turn is still running", () => {
    const r = render(
      turn({
        steps: [e({ id: "s1", toolCalls: [] })],
        reply: undefined,
        stats: stats({ steps: 1 }),
      }),
    );

    expect(r.stepsVisible()).toBe(true);
    expect(r.summary()).toBe("1 step");
    expect(r.trigger()!.textContent).toContain("hide");
  });

  it("closes itself when the reply arrives, and says 'working' until it can", () => {
    const running = turn({
      steps: [e({ id: "s1", toolCalls: [] })],
      reply: undefined,
      stats: stats({ steps: 1 }),
    });
    const r = render(running);
    expect(r.stepsVisible()).toBe(true);

    r.update({ ...running, reply: e({ text: "here you go", id: "a2" }) });

    expect(r.stepsVisible()).toBe(false);
    expect(host.textContent).toContain("here you go");
  });

  it("keeps a group the reader closed closed when the reply lands", () => {
    // Running, so auto-open; the reader closes it by hand and the automatic
    // behaviour must not reopen it when the answer arrives.
    const running = turn({
      steps: [e({ id: "s1", toolCalls: [] })],
      reply: undefined,
      stats: stats({ steps: 1 }),
    });
    const r = render(running);
    r.trigger()!.click();
    flushSync();
    expect(r.stepsVisible()).toBe(false);

    r.update({ ...running, reply: e({ text: "here you go", id: "a2" }) });

    expect(r.stepsVisible()).toBe(false);
  });

  it("keeps a group the reader opened open once the reply lands", () => {
    // Settled, so auto-closed; a reader who opened it to look back at the work
    // must not have it snap shut when the next render arrives.
    const settled = turn({
      steps: [e({ id: "s1", toolCalls: [] })],
      stats: stats({ steps: 1 }),
    });
    const r = render(settled);
    expect(r.stepsVisible()).toBe(false);
    r.trigger()!.click();
    flushSync();
    expect(r.stepsVisible()).toBe(true);

    r.update({ ...settled, reply: e({ text: "a second answer", id: "a3" }) });

    expect(r.stepsVisible()).toBe(true);
  });

  it("renders the reply expanded when it is the newest turn", () => {
    const long = "lorem ipsum dolor sit amet ".repeat(50);
    render(turn({ reply: e({ text: long, id: "a2" }) }), true);

    const body = host.querySelector<HTMLElement>(".md")!;
    expect(body.closest("[hidden]")).toBeNull();
    expect(host.textContent).not.toContain("show full message");
  });

  it("keeps a step with nothing to show out of the body but still counted", () => {
    const r = render(
      turn({
        // pi writes a whitespace-only text part beside a tool call; a step that
        // is only that would render as blank spacing inside the group.
        steps: [e({ id: "s1", text: "\n\n" }), e({ id: "s2", text: "looking" })],
        stats: stats({ steps: 2 }),
      }),
    );
    r.trigger()!.click();
    flushSync();

    expect(r.summary()).toBe("2 steps");
    expect(r.steps()!.textContent).toContain("looking");
  });

  it("keeps post-reply rows visible below the answer", () => {
    render(
      turn({
        reply: e({ text: "answer", id: "a2" }),
        trailing: [
          {
            kind: "system",
            text: "role → architect",
            thinking: "",
            thinkingActive: false,
            toolCalls: [],
            raw: null,
            id: "r1",
          },
        ],
      }),
    );

    expect(host.textContent).toContain("role → architect");
  });
});
