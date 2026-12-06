// Dictation: one recogniser at a time, a rebuilt transcript, and a stop that
// never throws away the reader's words.
//
// The Web Speech API is faked structurally — `speech.ts` declares the surface it
// drives (`Recognizer`) precisely so this can drive it without a browser. The
// two behaviours worth pinning are the ones a naive implementation gets wrong:
// Chrome re-finalising the same utterance (duplication) and Chrome ending a
// session after ~60s of silence (lost words, duplication across the restart).
import { describe, it, expect } from "vitest";
import {
  SpeechController,
  detectSpeechEnv,
  mergeParts,
  speechBlocker,
  type Recognizer,
  type SpeechResultEvent,
} from "../src/lib/speech.js";

/** One recogniser that records what it was asked to do and can be driven by hand. */
class FakeRecognizer implements Recognizer {
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: SpeechResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  aborted = 0;

  start(): void {
    this.started += 1;
  }
  abort(): void {
    this.aborted += 1;
  }

  /** A result list shaped like the browser's: `[text, isFinal]` pairs. */
  say(results: [string, boolean][]): void {
    const list = {
      length: results.length,
      ...Object.fromEntries(
        results.map(([text, isFinal], i) => [i, { isFinal, length: 1, 0: { transcript: text } }]),
      ),
    };
    this.onresult?.({ resultIndex: 0, results: list } as unknown as SpeechResultEvent);
  }

  end(): void {
    this.onend?.();
  }
  error(code: string): void {
    this.onerror?.({ error: code });
  }
}

function setup(overrides: { secureContext?: boolean; recognizer?: null; silenceMs?: number } = {}) {
  const made: FakeRecognizer[] = [];
  class Tracked extends FakeRecognizer {
    constructor() {
      super();
      made.push(this);
    }
  }
  const updates: { final: string; interim: string }[] = [];
  const problems: string[] = [];
  const stops: (string | undefined)[] = [];
  const states: string[] = [];
  const sends: string[] = [];
  const armed: (number | null)[] = [];

  const controller = new SpeechController({
    env: {
      recognizer: overrides.recognizer === null ? null : Tracked,
      secureContext: overrides.secureContext ?? true,
    },
    lang: "en-US",
    restartDelayMs: 1,
    silenceMs: overrides.silenceMs ?? 0,
    onUpdate: (u) => updates.push(u),
    onProblem: (m) => problems.push(m),
    onStop: (r) => stops.push(r),
    onState: (s) => states.push(s),
    onSilence: (t) => sends.push(t),
    onArmedChange: (d) => armed.push(d),
  });

  return { controller, made, updates, problems, stops, states, sends, armed };
}

/** Wait for the controller's restart timer (1ms in these tests). */
const flushAsync = () => new Promise((r) => setTimeout(r, 5));

describe("mergeParts", () => {
  it("collapses Chrome's growing re-finalisations into one phrase", () => {
    expect(mergeParts(["no", "no I'm not", "no I'm not talking to you"])).toBe(
      "no I'm not talking to you",
    );
  });

  it("drops an exact repeat", () => {
    expect(mergeParts(["hello there", "hello there"])).toBe("hello there");
  });

  it("drops a fragment already contained in the phrase", () => {
    expect(mergeParts(["hello there", "there"])).toBe("hello there");
  });

  it("joins genuinely new phrases", () => {
    expect(mergeParts(["open the", "config file"])).toBe("open the config file");
  });

  it("ignores blanks", () => {
    expect(mergeParts(["", "  ", "hi"])).toBe("hi");
  });
});

describe("capability detection", () => {
  it("finds the standard constructor", () => {
    expect(detectSpeechEnv({ SpeechRecognition: FakeRecognizer }).recognizer).toBeInstanceOf(
      Function,
    );
  });

  it("falls back to the WebKit prefix (Safari, iOS)", () => {
    expect(detectSpeechEnv({ webkitSpeechRecognition: FakeRecognizer }).recognizer).toBeInstanceOf(
      Function,
    );
  });

  it("reports an insecure context before a missing API", () => {
    // On http://192.168.x.x the API object exists but the mic never opens, so
    // "use https" is the actionable message, not "your browser is unsupported".
    const env = detectSpeechEnv({ SpeechRecognition: FakeRecognizer, isSecureContext: false });
    expect(speechBlocker(env)).toBe("insecure");
  });

  it("reports an unsupported browser", () => {
    expect(speechBlocker(detectSpeechEnv({ isSecureContext: true }))).toBe("unsupported");
  });

  it("reports nothing when dictation works", () => {
    const env = detectSpeechEnv({ SpeechRecognition: FakeRecognizer, isSecureContext: true });
    expect(speechBlocker(env)).toBeNull();
  });
});

describe("transcript", () => {
  it("replaces the transcript on every result instead of appending", () => {
    const { controller, made, updates } = setup();
    controller.start();
    const rec = made[0];

    rec.say([["no", false]]);
    rec.say([["no I'm not", false]]);
    rec.say([["no I'm not talking to you", true]]);

    // the first update is start()'s own clear; then interim updates are the live
    // guess, and the last is what committed
    expect(updates.map((u) => u.interim).slice(1)).toEqual(["no", "no I'm not", ""]);
    expect(updates.at(-1)).toEqual({ interim: "", final: "no I'm not talking to you" });
  });

  it("reports interim and final separately so the caller can place them", () => {
    const { controller, made, updates } = setup();
    controller.start();
    made[0].say([
      ["open the file", true],
      ["and then", false],
    ]);

    expect(updates.at(-1)).toEqual({ interim: "and then", final: "open the file" });
  });

  it("keeps the words committed before a restart", async () => {
    const { controller, made, updates } = setup();
    controller.start();
    made[0].say([["first sentence", true]]);

    // Chrome stops after ~60s of silence; the next instance starts empty.
    made[0].end();
    await flushAsync();
    const second = made[1];
    second.say([["second sentence", true]]);

    // The caller replaces its segment, so this must be the whole run.
    expect(updates.at(-1)!.final).toBe("first sentence second sentence");
  });

  it("does not duplicate the earlier words when the new session re-finalises", async () => {
    const { controller, made, updates } = setup();
    controller.start();
    made[0].say([["first sentence", true]]);
    made[0].end();
    await flushAsync();
    made[1].say([["second sentence", false]]);

    // interim is this session only; the committed prefix is not repeated in it
    expect(updates.at(-1)).toEqual({ interim: "second sentence", final: "first sentence" });
  });

  it("starts from nothing on a fresh start", () => {
    const { controller, made, updates } = setup();
    controller.start();
    made[0].say([["one", true]]);
    controller.stop();

    controller.start();
    expect(updates.at(-1)).toEqual({ interim: "", final: "" });
  });
});

describe("lifecycle", () => {
  it("creates one recogniser per session and configures it for dictation", () => {
    const { controller, made } = setup();
    controller.start();

    expect(made).toHaveLength(1);
    expect(made[0].lang).toBe("en-US");
    expect(made[0].continuous).toBe(true);
    expect(made[0].interimResults).toBe(true);
    expect(made[0].maxAlternatives).toBe(1);
    expect(made[0].started).toBe(1);
  });

  it("tears the recogniser down on stop so the microphone is released", () => {
    const { controller, made, states, stops } = setup();
    controller.start();
    controller.stop();

    expect(made[0].aborted).toBe(1);
    expect(controller.listening).toBe(false);
    expect(states).toEqual(["listening", "stopped"]);
    expect(stops).toHaveLength(1);
  });

  it("restarts after the recogniser ends on its own", async () => {
    const { controller, made } = setup();
    controller.start();
    made[0].end();
    await flushAsync();

    expect(made).toHaveLength(2);
    expect(made[1].started).toBe(1);
  });

  it("does not restart after a stop", async () => {
    const { controller, made } = setup();
    controller.start();
    controller.stop();
    await flushAsync();

    expect(made).toHaveLength(1);
  });

  it("keeps the transcript when dictation stops on purpose", () => {
    const { controller, made, updates } = setup();
    controller.start();
    made[0].say([["half a sentence", true]]);
    const before = updates.length;

    controller.stop();

    // No text update on the way out: the caller owns the words, and an empty
    // transcript here would erase what the reader just said.
    expect(updates).toHaveLength(before);
    expect(updates.at(-1)!.final).toBe("half a sentence");
  });

  it("toggles", () => {
    const { controller } = setup();
    controller.toggle();
    expect(controller.listening).toBe(true);
    controller.toggle();
    expect(controller.listening).toBe(false);
  });

  it("disposes without reporting a stop (unmount, unload)", () => {
    const { controller, made, stops } = setup();
    controller.start();
    controller.dispose();

    expect(made[0].aborted).toBe(1);
    expect(stops).toEqual([]);
  });

  it("refuses to start when the browser cannot dictate, saying why", () => {
    const { controller, made } = setup({ secureContext: false });
    controller.start();

    expect(made).toEqual([]);
    expect(controller.listening).toBe(false);
    expect(controller.blocker).toBe("insecure");
  });
});

describe("errors", () => {
  it("treats no-speech and aborted as normal, and says nothing", () => {
    const { controller, made, problems } = setup();
    controller.start();
    made[0].error("no-speech");
    made[0].error("aborted");

    expect(problems).toEqual([]);
  });

  it("gives up once, with an actionable message, when the mic is blocked", () => {
    const { controller, made, problems, stops } = setup();
    controller.start();
    made[0].error("not-allowed");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/blocked/i);
    expect(stops).toHaveLength(1);
    expect(controller.listening).toBe(false);
    // and it really let go, rather than leaving the instance running
    expect(made[0].aborted).toBe(1);
  });

  it("stops after the second network error but retries the first silently", async () => {
    const { controller, made, problems } = setup();
    controller.start();

    made[0].error("network");
    expect(problems).toEqual([]);

    // onend reschedules; the first failure is retried without saying anything
    made[0].end();
    await flushAsync();

    made[1].error("network");
    expect(problems).toHaveLength(1);
    expect(controller.listening).toBe(false);
  });

  it("stops after three unknown errors instead of spinning", async () => {
    const { controller, made, problems } = setup();
    controller.start();

    made[0].error("weird");
    made[0].end();
    await flushAsync();
    made[1].error("weird");
    made[1].end();
    await flushAsync();
    made[2].error("weird");

    expect(problems).toHaveLength(1);
    expect(controller.listening).toBe(false);
  });
});

describe("auto-send on silence", () => {
  /** Comfortably longer than the 20ms silence used below. */
  const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

  it("sends the transcript once the reader stops talking", async () => {
    const { controller, made, sends } = setup({ silenceMs: 20 });
    controller.start();
    made[0].say([["write a haiku", true]]);

    await wait();

    expect(sends).toEqual(["write a haiku"]);
  });

  it("includes an unfinalised interim, so a trailing word is not dropped", async () => {
    const { controller, made, sends } = setup({ silenceMs: 20 });
    controller.start();
    made[0].say([
      ["write a", true],
      ["haiku about snow", false],
    ]);

    await wait();

    expect(sends).toEqual(["write a haiku about snow"]);
  });

  it("waits for a later utterance instead of firing early", async () => {
    // The clock must reset on every speech event: a long sentence is not
    // silence in the middle of it.
    const { controller, made, sends } = setup({ silenceMs: 30 });
    controller.start();
    made[0].say([["first part", true]]);
    await wait(20);
    made[0].say([
      ["first part", true],
      [" second part", false],
    ]);
    await wait(20);
    expect(sends).toEqual([]);

    await wait(25);
    expect(sends).toEqual(["first part second part"]);
  });

  it("never fires before anything was said", async () => {
    // An open microphone is not a prompt: silence on its own must send nothing.
    const { controller, sends } = setup({ silenceMs: 10 });
    controller.start();
    await wait();
    expect(sends).toEqual([]);
  });

  it("fires once, not on every quiet period", async () => {
    const { controller, made, sends } = setup({ silenceMs: 15 });
    controller.start();
    made[0].say([["only once", true]]);
    await wait(40);

    expect(sends).toEqual(["only once"]);
  });

  it("is disarmed by the reader's own action", async () => {
    const { controller, made, sends } = setup({ silenceMs: 30 });
    controller.start();
    made[0].say([["do not send this", true]]);

    controller.disarm();
    await wait(50);

    expect(sends).toEqual([]);
  });

  it("reports the countdown so the UI can show it", async () => {
    const { controller, made, armed } = setup({ silenceMs: 20 });
    controller.start();
    made[0].say([["hello", true]]);

    // armed with a deadline...
    expect(typeof armed.at(-1)).toBe("number");
    expect(armed.at(-1)!).toBeGreaterThan(Date.now());

    await wait();
    // ...and cleared when it fires
    expect(armed.at(-1)).toBeNull();
  });

  it("clears the countdown when disarmed or stopped", async () => {
    const { controller, made, armed } = setup({ silenceMs: 500 });
    controller.start();
    made[0].say([["hello", true]]);
    controller.disarm();
    expect(armed.at(-1)).toBeNull();

    made.at(-1)!.say([["again", true]]);
    expect(typeof armed.at(-1)).toBe("number");
    controller.stop();
    expect(armed.at(-1)).toBeNull();
  });

  it("sends nothing when the recognizer emits only blanks", async () => {
    const { controller, made, sends } = setup({ silenceMs: 10 });
    controller.start();
    made[0].say([["   ", true]]);
    await wait();

    expect(sends).toEqual([]);
  });

  it("does nothing at all when silenceMs is 0", async () => {
    // Auto-send is off by default: a controller must be explicitly asked to
    // act on the reader's behalf.
    const { controller, made, sends, armed } = setup({ silenceMs: 0 });
    controller.start();
    made[0].say([["hello", true]]);
    await wait();

    expect(sends).toEqual([]);
    expect(armed).toEqual([]);
  });

  it("does not fire after the reader stopped dictation", async () => {
    const { controller, made, sends } = setup({ silenceMs: 20 });
    controller.start();
    made[0].say([["hello", true]]);
    controller.stop();

    await wait();

    expect(sends).toEqual([]);
  });
});
