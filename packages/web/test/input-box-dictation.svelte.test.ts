// Dictation in the composer: the mic appends to the prompt, never sends, and a
// transcript the reader has not sent survives a stop.
//
// `InputBox` reads `dictationBlocker()` at construction, so the fake recogniser
// has to be installed on `window` *before* the component mounts. `speech.ts` is
// driven through its real implementation — only the browser's recogniser is
// faked — so these exercise the production path from a result event to the
// textarea.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import InputBox from "../src/components/InputBox.svelte";
import type { Recognizer, SpeechResultEvent } from "../src/lib/speech.js";
import { ui } from "../src/lib/state.svelte.js";
import type { AttachedSession } from "@uipi/client";

const SID = "s1";

class FakeRecognizer implements Recognizer {
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: SpeechResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  aborted = 0;
  start(): void {
    this.onstart?.();
  }
  abort(): void {
    this.aborted += 1;
  }
  say(results: [string, boolean][]): void {
    const list = {
      length: results.length,
      ...Object.fromEntries(
        results.map(([text, isFinal], i) => [i, { isFinal, length: 1, 0: { transcript: text } }]),
      ),
    };
    this.onresult?.({ resultIndex: 0, results: list } as unknown as SpeechResultEvent);
  }
  error(code: string): void {
    this.onerror?.({ error: code });
  }
}

const made: FakeRecognizer[] = [];

function installRecognizer(): void {
  made.length = 0;
  const ctor = class extends FakeRecognizer {
    constructor() {
      super();
      made.push(this);
    }
  };
  Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: ctor });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
}

function removeRecognizer(): void {
  Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: undefined });
  Object.defineProperty(window, "webkitSpeechRecognition", {
    configurable: true,
    value: undefined,
  });
}

let host: HTMLElement;
let component: ReturnType<typeof mount> | null = null;

function attachSession(): void {
  ui.attached.set(SID, {
    sessionId: SID,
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
    messages: [],
    events: [],
  } as AttachedSession);
}

async function render(): Promise<void> {
  attachSession();
  host = document.createElement("div");
  document.body.appendChild(host);
  component = mount(InputBox, { target: host, props: { sessionId: SID } });
  flushSync();
}

function textarea(): HTMLTextAreaElement {
  return host.querySelector<HTMLTextAreaElement>("textarea")!;
}

function mic(): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>("[data-testid=mic]")!;
}

function click(el: HTMLElement): void {
  el.click();
  flushSync();
}

function type(value: string): void {
  const el = textarea();
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

beforeEach(() => {
  installRecognizer();
});

afterEach(() => {
  if (component) unmount(component);
  component = null;
  host?.remove();
  ui.attached.delete(SID);
  removeRecognizer();
});

describe("dictation", () => {
  it("writes the transcript into the composer instead of sending it", async () => {
    const send = vi.spyOn(ui, "sendPrompt").mockImplementation(() => {});
    await render();

    click(mic());
    expect(made).toHaveLength(1);

    made[0].say([["open the config file", true]]);
    flushSync();

    expect(textarea().value).toBe("open the config file");
    // dictation is an input method, not a submit: a prompt is expensive and the
    // reader must get to see it first
    expect(send).not.toHaveBeenCalled();
  });

  it("replaces the live guess rather than appending it", async () => {
    await render();
    click(mic());

    made[0].say([["no", false]]);
    flushSync();
    made[0].say([["no I'm not", false]]);
    flushSync();
    made[0].say([["no I'm not talking to you", true]]);
    flushSync();

    expect(textarea().value).toBe("no I'm not talking to you");
  });

  it("keeps an earlier interim out of the field once it is finalised", async () => {
    await render();
    click(mic());

    made[0].say([["hello there", false]]);
    flushSync();
    expect(textarea().value).toBe("hello there");

    made[0].say([["hello there", true]]);
    flushSync();
    // not "hello therehello there" and not "hello there hello there"
    expect(textarea().value).toBe("hello there");
  });

  it("keeps typed text before the caret when dictation starts", async () => {
    await render();
    type("please ");

    click(mic());
    made[0].say([["refactor the parser", true]]);
    flushSync();

    expect(textarea().value).toBe("please refactor the parser");
  });

  it("appends to existing text with exactly one space", async () => {
    await render();
    type("please");

    click(mic());
    made[0].say([["help", true]]);
    flushSync();

    expect(textarea().value).toBe("please help");
  });

  it("never asks the recogniser to start when unsupported", async () => {
    removeRecognizer();
    await render();

    expect(mic().disabled).toBe(true);
    expect(mic().getAttribute("aria-label")).toMatch(/Chrome|Safari/);
    // aria-pressed is still present so the control reads as a toggle
    expect(mic().getAttribute("aria-pressed")).toBe("false");
  });

  it("says https is needed on an insecure origin", async () => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    await render();

    expect(mic().disabled).toBe(true);
    expect(mic().getAttribute("aria-label")).toMatch(/https/);
  });

  it("releases the microphone when the composer unmounts", async () => {
    await render();
    click(mic());
    expect(made[0].aborted).toBe(0);

    unmount(component!);
    component = null;

    expect(made[0].aborted).toBe(1);
  });

  it("keeps the transcript and reports why when dictation fails", async () => {
    await render();
    click(mic());

    made[0].say([["half a sentence", true]]);
    flushSync();
    made[0].error("not-allowed");
    flushSync();

    // the words are the reader's; losing them on error would be the worst
    // possible outcome of a failed microphone
    expect(textarea().value).toBe("half a sentence");
    expect(host.querySelector("[role=status]")!.textContent).toMatch(/blocked/i);
    expect(mic().getAttribute("aria-pressed")).toBe("false");
  });

  it("stops and starts again without doubling the previous transcript", async () => {
    await render();
    click(mic());
    made[0].say([["first", true]]);
    flushSync();

    click(mic()); // stop
    expect(mic().getAttribute("aria-pressed")).toBe("false");

    click(mic()); // start a new run
    made[1].say([["second", true]]);
    flushSync();

    expect(textarea().value).toBe("first second");
  });
});

describe("dictating a second prompt", () => {
  /**
   * Send does not stop dictation: the reader keeps talking. But the recognizer
   * that was running still holds the sentence that was just sent in its
   * `results` array, and would report it again as part of the next utterance —
   * which is exactly how the previous prompt came back prepended. So Send ends
   * the utterance: the span is forgotten and the recognizer is replaced.
   */
  it("does not prepend the previous prompt after Send", async () => {
    const send = vi.spyOn(ui, "sendPrompt").mockImplementation(() => {});
    await render();
    click(mic());

    made[0].say([["first message", true]]);
    flushSync();
    expect(textarea().value).toBe("first message");

    type("first message");
    textarea().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    flushSync();
    expect(send).toHaveBeenCalledWith(SID, "first message");
    expect(textarea().value).toBe("");
    // the utterance ended: a fresh recognizer, with an empty results array
    expect(made).toHaveLength(2);

    // the abandoned instance is detached, so even a late event from it is inert
    made[0].say([
      ["first message", true],
      ["stale words", true],
    ]);
    flushSync();
    expect(textarea().value).toBe("");

    made[1].say([["second message", true]]);
    flushSync();
    expect(textarea().value).toBe("second message");
  });

  it("does not prepend the previous prompt after the reader clears the field", async () => {
    await render();
    click(mic());

    made[0].say([["first message", true]]);
    flushSync();

    type("");
    expect(made).toHaveLength(2);

    made[1].say([["second message", true]]);
    flushSync();

    expect(textarea().value).toBe("second message");
  });

  it("still accumulates across the browser's own 60s restart", async () => {
    // The counter-case: ending the utterance resets, a silent restart does not.
    // Losing words there would be as wrong as duplicating them here.
    await render();
    click(mic());
    made[0].say([["half a thought", true]]);
    flushSync();

    made[0].onend?.();
    await new Promise((r) => setTimeout(r, 20));
    made.at(-1)!.say([["and the rest", true]]);
    flushSync();

    expect(textarea().value).toBe("half a thought and the rest");
  });

  it("keeps accumulating while the reader types into a dictated prompt", async () => {
    // Editing the field is not ending the utterance: the word being corrected
    // is still being spoken. Only clearing the dictated text away is.
    await render();
    click(mic());
    made[0].say([["send a message", true]]);
    flushSync();

    type("send a messages");
    expect(made).toHaveLength(1);
  });
});

describe("automatic send on silence", () => {
  /** The composer uses the real 2.5s silence window; drive timers instead. */
  const advance = (ms: number) => vi.advanceTimersByTime(ms);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the prompt after a pause, and says so before it does", async () => {
    const send = vi.spyOn(ui, "sendPrompt").mockImplementation(() => {});
    await render();
    click(mic());

    made[0].say([["fix the build", true]]);
    flushSync();
    expect(textarea().value).toBe("fix the build");

    // armed: the reader can see it coming
    const countdown = host.querySelector("[data-testid=dictation-countdown]");
    expect(countdown).not.toBeNull();
    expect(countdown!.textContent).toMatch(/sending in \d+s/);
    expect(send).not.toHaveBeenCalled();

    advance(2600);
    flushSync();

    expect(send).toHaveBeenCalledWith(SID, "fix the build");
    expect(textarea().value).toBe("");
    expect(host.querySelector("[data-testid=dictation-countdown]")).toBeNull();
  });

  it("lets the reader cancel the countdown and keep editing", async () => {
    const send = vi.spyOn(ui, "sendPrompt").mockImplementation(() => {});
    await render();
    click(mic());
    made[0].say([["fix the build", true]]);
    flushSync();

    const keep = [...host.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "keep editing",
    )!;
    click(keep);
    advance(2600);
    flushSync();

    expect(send).not.toHaveBeenCalled();
    expect(textarea().value).toBe("fix the build");
    expect(host.querySelector("[data-testid=dictation-countdown]")).toBeNull();
  });

  it("is cancelled by the reader typing", async () => {
    const send = vi.spyOn(ui, "sendPrompt").mockImplementation(() => {});
    await render();
    click(mic());
    made[0].say([["fix the build", true]]);
    flushSync();

    type("fix the build now");
    advance(2600);
    flushSync();

    expect(send).not.toHaveBeenCalled();
    expect(textarea().value).toBe("fix the build now");
  });

  it("clears the countdown when the reader sends by hand", async () => {
    const send = vi.spyOn(ui, "sendPrompt").mockImplementation(() => {});
    await render();
    click(mic());
    made[0].say([["first", true]]);
    flushSync();
    expect(host.querySelector("[data-testid=dictation-countdown]")).not.toBeNull();

    type("first");
    textarea().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    flushSync();

    expect(send).toHaveBeenCalledTimes(1);
    // The pending countdown is gone, not just harmless: a stale "sending in 2s"
    // under an empty field would be a lie about what the app is about to do.
    expect(host.querySelector("[data-testid=dictation-countdown]")).toBeNull();

    advance(2600);
    flushSync();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
