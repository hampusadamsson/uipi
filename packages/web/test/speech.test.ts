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

function setup(overrides: { secureContext?: boolean; recognizer?: null } = {}) {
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

  const controller = new SpeechController({
    env: {
      recognizer: overrides.recognizer === null ? null : Tracked,
      secureContext: overrides.secureContext ?? true,
    },
    lang: "en-US",
    restartDelayMs: 1,
    onUpdate: (u) => updates.push(u),
    onProblem: (m) => problems.push(m),
    onStop: (r) => stops.push(r),
    onState: (s) => states.push(s),
  });

  return { controller, made, updates, problems, stops, states };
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
