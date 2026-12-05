// The end of a conversation is never collapsed: whatever the final reply is, a
// reader sees it in full without clicking "show full message". Earlier long
// replies still collapse, so the transcript stays scannable.
//
// Chat reads the shared `ui` singleton for its transcript, so the messages are
// seeded on `ui.attached` and the component mounted for real, like
// input-box.svelte.test.ts.
import { describe, it, expect, afterEach } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import Chat from "../src/components/Chat.svelte";
import { ui } from "../src/lib/state.svelte.js";
import type { AttachedSession } from "@uipi/client";

const SID = "s1";
const OTHER = "s2";
/** ~1400 characters: comfortably past the 800-char long-message threshold. */
const LONG = "lorem ipsum dolor sit amet ".repeat(50);

let host: HTMLElement;
let component: ReturnType<typeof mount> | null = null;
let props: { sessionId: string } | null = null;

function message(role: string, text: string, id: string): unknown {
  return { role, content: text, id };
}

function attachSession(id: string, messages: unknown[]): void {
  ui.attached.set(id, {
    sessionId: id,
    cwd: "/proj",
    model: null,
    thinkingLevel: "off",
    tools: [],
    role: null,
    commands: [],
    statuses: {},
    isStreaming: false,
    steering: [],
    followUp: [],
    sessionFile: null,
    messages,
    events: [],
  } as AttachedSession);
}

function render(messages: unknown[]): void {
  attachSession(SID, messages);
  host = document.createElement("div");
  document.body.appendChild(host);
  // a $state proxy, so a test can switch the session on the mounted component
  const state = $state({ sessionId: SID });
  props = state;
  component = mount(Chat, { target: host, props: state });
  flushSync();
}

function toggles(): HTMLButtonElement[] {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].filter((b) =>
    ["show full message", "show less"].includes((b.textContent ?? "").trim()),
  );
}

/** Markdown bodies, in transcript order. */
function bodies(): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>(".md")];
}

afterEach(() => {
  if (component) unmount(component);
  component = null;
  props = null;
  host?.remove();
  ui.attached.delete(SID);
  ui.attached.delete(OTHER);
});

describe("final transcript message", () => {
  it("shows the last reply in full, with no collapse toggle", () => {
    render([message("user", "please explain", "u1"), message("assistant", LONG, "a1")]);

    expect(toggles()).toEqual([]);
    const body = bodies().at(-1)!;
    expect(body.closest("[hidden]")).toBeNull();
    expect(body.textContent).toContain("lorem ipsum");
  });

  it("still collapses an earlier long reply", () => {
    render([
      message("user", "first", "u1"),
      message("assistant", LONG, "a1"),
      message("user", "second", "u2"),
      message("assistant", "short and final", "a2"),
    ]);

    const toggle = toggles();
    expect(toggle).toHaveLength(1);
    expect(toggle[0].textContent!.trim()).toBe("show full message");
    // the earlier reply is the hidden one; the last is on screen
    expect(bodies()[0].closest("[hidden]")).not.toBeNull();
    expect(bodies().at(-1)!.closest("[hidden]")).toBeNull();
  });
});

describe("grouped prompt", () => {
  /** an assistant step that called a tool and said nothing */
  const toolStep = (id: string, callId: string): unknown => ({
    role: "assistant",
    id,
    stopReason: "toolUse",
    usage: { output: 5 },
    durationMs: 1200,
    content: [{ type: "toolCall", id: callId, name: "bash", arguments: { cmd: "make" } }],
  });

  it("folds the tool work behind one header and shows the answer", () => {
    render([
      message("user", "fix the build", "u1"),
      toolStep("a1", "t1"),
      { role: "toolResult", toolCallId: "t1", content: "make: ok", id: "r1" },
      message("assistant", "it builds now", "a2"),
    ]);

    const trigger = host.querySelector<HTMLElement>("[data-testid=turn-steps-trigger]");
    expect(trigger).not.toBeNull();
    expect(host.querySelector("[data-testid=turn-steps-summary]")!.textContent!.trim()).toBe(
      "1 step · 1 tool call · 1.2s",
    );
    // the answer is on screen; the folded step's tool card is not rendered until
    // the group is opened
    expect(host.textContent).toContain("it builds now");
    expect(host.querySelector("[data-slot=collapsible]")!.getAttribute("data-state")).toBe(
      "closed",
    );
  });

  it("gives a plain answer no group header to open", () => {
    render([message("user", "hi", "u1"), message("assistant", "hello", "a1")]);

    expect(host.querySelector("[data-testid=turn-steps-trigger]")).toBeNull();
    expect(host.textContent).toContain("hello");
  });

  it("is collapsed while the turn is still running", () => {
    // Posting a prompt must not unfold the work: the header counts and pulses,
    // which is the live view, and opening it stays the reader's choice.
    render([message("user", "fix the build", "u1"), toolStep("a1", "t1")]);

    expect(host.querySelector("[data-testid=turn-steps-summary]")!.textContent!.trim()).toBe(
      "1 step · 1 tool call · 1.2s",
    );
    expect(host.querySelector("[data-slot=collapsible]")!.getAttribute("data-state")).toBe(
      "closed",
    );
  });

  it("starts collapsed again after switching sessions", () => {
    // Same prompt id in both sessions on purpose: that is the case where Svelte
    // reuses the mounted group and carries its open state across, which is what
    // landed a switch on someone else's expanded turn.
    render([
      message("user", "fix the build", "u1"),
      toolStep("a1", "t1"),
      message("assistant", "it builds now", "a2"),
    ]);
    // the reader opens the group, then changes session
    host.querySelector<HTMLButtonElement>("[data-testid=turn-steps-trigger]")!.click();
    flushSync();
    expect(host.querySelector("[data-slot=collapsible]")!.getAttribute("data-state")).toBe("open");

    attachSession(OTHER, [
      message("user", "unrelated", "u1"),
      toolStep("a1", "t2"),
      message("assistant", "done there", "a2"),
    ]);
    props!.sessionId = OTHER;
    flushSync();

    const groups = [...host.querySelectorAll("[data-slot=collapsible]")];
    expect(groups).toHaveLength(1);
    expect(groups[0].getAttribute("data-state")).toBe("closed");
    expect(host.textContent).toContain("done there");
    expect(host.textContent).not.toContain("it builds now");
  });
});
