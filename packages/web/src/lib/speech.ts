/**
 * Browser dictation for the composer, with no framework in it.
 *
 * The Web Speech API is DOM-only, so this lives here rather than in
 * `@uipi/client` — that package stays DOM-free (see the WebSocketLike note in
 * `conn.ts`, which declares a structural socket for the same reason). The shape
 * is the same: declare the tiny surface we actually use, inject nothing we can
 * avoid, and let the Svelte component subscribe.
 *
 * ## Why this is dictation, not a dialogue loop
 *
 * A phone-style voice assistant auto-submits after a pause and keeps listening.
 * That is wrong for a coding harness: a prompt is expensive to send, it
 * interrupts whatever the agent is doing, and the reader must be able to see and
 * edit it first. So a transcript is appended to the composer and nothing is
 * sent. Sending stays the composer's job (`InputBox.svelte`).
 *
 * ## Why the transcript is rebuilt, never appended
 *
 * Chrome re-finalises one utterance several times, each result a longer version
 * of the last ("no", "no I'm not", "no I'm not talking to you"). Appending the
 * deltas re-adds every prefix. Rebuilding the whole utterance from
 * `event.results` on every event makes duplication impossible, and
 * {@link mergeParts} collapses the overlapping finals a single event can still
 * carry.
 */

/** One alternative a recognizer reported. */
interface SpeechAlternative {
  transcript: string;
}

/** The subset of `SpeechRecognitionResult` this file reads. */
interface SpeechResult {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechAlternative | undefined;
}

/** The subset of `SpeechRecognitionResultList` this file reads. */
interface SpeechResultList {
  readonly length: number;
  readonly [index: number]: SpeechResult | undefined;
}

/** The subset of `SpeechRecognitionEvent` this file reads. */
export interface SpeechResultEvent {
  readonly resultIndex: number;
  readonly results: SpeechResultList;
}

/** The recognizer surface this file drives. Structural, so a test can fake it. */
export interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}

/** The constructor as it appears on `window`, either vendor-prefixed or not. */
export type RecognizerCtor = new () => Recognizer;

/**
 * What the controller needs from the window. Passed in rather than reached for
 * so the capability checks are testable without a DOM.
 */
export interface SpeechEnv {
  recognizer: RecognizerCtor | null;
  /** False on `http://` hosts other than localhost; the API silently fails there. */
  secureContext: boolean;
}

/** Why a recogniser could not be created, in words a reader can act on. */
export type SpeechBlocker = "insecure" | "unsupported";

export type SpeechState = "idle" | "listening" | "stopped";

/**
 * A live transcript update.
 *
 * `final` is text the recogniser has committed across *this whole dictation
 * run*, including earlier recogniser sessions — Chrome ends a session on its own
 * after about a minute of silence, and the words spoken before that must not be
 * lost. `interim` is the current session's best guess, which will be replaced.
 *
 * Both are cumulative from the start of dictation, so the caller writes the
 * transcript rather than appending to it. That is what makes "the recogniser
 * re-finalised the same words" and "the recogniser restarted" the same,
 * unduplicated result.
 */
export interface SpeechUpdate {
  final: string;
  interim: string;
}

export interface SpeechControllerOptions {
  env: SpeechEnv;
  /** BCP-47 tag for the recogniser. */
  lang?: string;
  /** Pause after the last speech event before a session is torn down. */
  restartDelayMs?: number;
  onUpdate: (update: SpeechUpdate) => void;
  /** The recogniser stopped for good, or the microphone is not available. */
  onStop: (reason?: string) => void;
  /** A recoverable problem worth saying out loud once. */
  onProblem?: (message: string) => void;
  /** Every state transition, for the button's own presentation. */
  onState?: (state: SpeechState) => void;
  /**
   * Quiet period, in ms, that counts as "done talking". `0` disables auto-send.
   *
   * This is the only thing in the controller that acts on the reader's behalf,
   * so the rule is narrow: the clock starts on a speech event, is reset by every
   * later one, and fires once. Silence before any speech never fires — an idle
   * microphone must not send an empty prompt — and {@link SpeechController.disarm}
   * (typing, sending by hand) cancels a countdown that is already running.
   */
  silenceMs?: number;
  /** Fired at the end of a quiet period, with the transcript to send. */
  onSilence?: (text: string) => void;
  /**
   * The countdown was armed (`deadline` = `Date.now()` when it fires) or
   * disarmed (`null`). The composer renders it, so the reader always sees a
   * send coming and can stop it; nothing here is silent.
   */
  onArmedChange?: (deadline: number | null) => void;
}

/** The recogniser as this browser spells it: standard, then the WebKit prefix. */
export function detectSpeechEnv(scope: {
  SpeechRecognition?: RecognizerCtor;
  webkitSpeechRecognition?: RecognizerCtor;
  isSecureContext?: boolean;
}): SpeechEnv {
  return {
    recognizer: scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null,
    secureContext: scope.isSecureContext !== false,
  };
}

/**
 * Why detection failed, or `null` when dictation is available.
 *
 * Separate from {@link detectSpeechEnv} so the UI can say *which* of the two
 * conditions is missing — "use https" and "use Chrome or Safari" are different
 * instructions, and a single "unavailable" would send the reader to the wrong
 * fix.
 */
export function speechBlocker(env: SpeechEnv): SpeechBlocker | null {
  // Secure context first: on `http://192.168.x.x` the API object exists but the
  // microphone never opens, which looks like a bug rather than a policy.
  if (!env.secureContext) return "insecure";
  if (!env.recognizer) return "unsupported";
  return null;
}

/**
 * Collapse Chrome's overlapping re-finalisations into one phrase.
 *
 * Each result is a longer restatement of the same words, in order, so the
 * longest wins and anything already contained is dropped. Text that is genuinely
 * new continues with a space.
 */
export function mergeParts(parts: readonly string[]): string {
  let out = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    // an exact repeat, or a fragment already covered by what we have
    if (out.includes(part)) continue;
    // a longer restatement of the same utterance
    if (part.startsWith(out)) {
      out = part;
      continue;
    }
    out = `${out} ${part}`;
  }
  return out;
}

/**
 * Drives one recognizer at a time and keeps it alive across the browser's own
 * session limits (Chrome stops after roughly a minute of silence).
 *
 * Every restart tears the old instance down: a reused recogniser keeps its
 * `results` array, so the next utterance would start already full.
 */
export class SpeechController {
  private readonly opts: SpeechControllerOptions;
  private rec: Recognizer | null = null;
  private starting = false;
  private wants = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private networkErrors = 0;
  private unknownErrors = 0;
  /** Committed text from every earlier recogniser session in this run. */
  private committed = "";
  /** The committed text as of the last result, folded in on `onend`. */
  private pendingFinal = "";
  /** The live guess that has not been committed yet. */
  private interim = "";
  /** Pending auto-send, or null when no countdown is running. */
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether speech has been heard since the last countdown fired or was reset. */
  private heard = false;

  constructor(opts: SpeechControllerOptions) {
    this.opts = opts;
  }

  /** Why dictation cannot run here, or `null` when it can. */
  get blocker(): SpeechBlocker | null {
    return speechBlocker(this.opts.env);
  }

  get listening(): boolean {
    return this.wants;
  }

  /** Start, or stop if already running — what the mic button does. */
  toggle(): void {
    if (this.wants) this.stop();
    else this.start();
  }

  start(): void {
    if (this.wants || this.blocker) return;
    this.wants = true;
    this.networkErrors = 0;
    this.unknownErrors = 0;
    this.committed = "";
    this.pendingFinal = "";
    this.interim = "";
    this.heard = false;
    this.emit({ interim: "", final: "" });
    this.emitState("listening");
    this.spawn();
  }

  /**
   * Begin a new utterance inside a running dictation.
   *
   * Dictation is meant to survive a Send: the reader posts one prompt and keeps
   * talking. Without this the recognizer's `results` still hold the sentence
   * that was just sent, and the next update re-emits it as part of the new
   * prompt — the previous message prepended to every one after it.
   *
   * Resetting is a *restart*, not a flag: the browser's `results` array is the
   * only copy of what it has heard, so a fresh recognizer is the only way to
   * forget it. When nothing was said there is nothing to clear and the running
   * instance is left alone, so an idle dictation is not churned.
   *
   * Deliberately emits no text update: the caller has already moved the text it
   * owns, and an empty update here would land on top of it.
   */
  reset(): void {
    if (!this.wants) return;
    if (!this.committed && !this.pendingFinal) return;
    this.committed = "";
    this.pendingFinal = "";
    this.interim = "";
    this.heard = false;
    this.networkErrors = 0;
    this.unknownErrors = 0;
    this.disarm();
    this.clearRestart();
    this.teardown();
    this.spawn();
  }

  /**
   * Cancel a countdown that has not fired yet, without ending the utterance.
   *
   * Called when the reader does something themselves — types, or presses Send.
   * Their action is the decision; a timer firing a moment later would be the
   * app overruling it.
   */
  disarm(): void {
    if (this.silenceTimer === null) return;
    clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
    this.opts.onArmedChange?.(null);
  }

  /** Arm the auto-send countdown for the text heard so far. */
  private armSilence(final: string, interim: string): void {
    const ms = this.opts.silenceMs ?? 0;
    if (ms <= 0 || !this.opts.onSilence) return;
    this.disarm();
    this.heard = true;
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null;
      this.opts.onArmedChange?.(null);
      const text = joinText(final, interim).trim();
      if (!text) return;
      this.opts.onSilence?.(text);
    }, ms);
    this.opts.onArmedChange?.(Date.now() + ms);
  }

  /** Stop and let go of the microphone. Safe to call when idle. */
  stop(): void {
    if (!this.wants && !this.rec && !this.starting) return;
    this.wants = false;
    this.clearRestart();
    this.disarm();
    this.teardown();
    // Deliberately no text update here. What was heard is already in the
    // caller's hands (it owns the composer's text), and emitting an empty
    // transcript on the way out would erase the words the reader just spoke.
    // The next `start()` is what clears.
    this.committed = "";
    this.pendingFinal = "";
    this.interim = "";
    this.heard = false;
    this.emitState("stopped");
    this.opts.onStop();
  }

  /** Release everything without reporting a stop (unload, unmount). */
  dispose(): void {
    this.wants = false;
    this.clearRestart();
    this.disarm();
    this.teardown();
  }

  // ---------------------------------------------------------------- internals

  private spawn(): void {
    if (!this.wants || this.rec || this.starting) return;
    const Ctor = this.opts.env.recognizer;
    if (!Ctor) return;
    this.clearRestart();

    let instance: Recognizer;
    try {
      instance = new Ctor();
    } catch (err) {
      this.fail(`Could not start dictation: ${messageOf(err)}`);
      return;
    }

    instance.lang = this.opts.lang ?? "en-US";
    instance.continuous = true;
    instance.interimResults = true;
    instance.maxAlternatives = 1;

    instance.onstart = () => {
      this.starting = false;
      this.emitState("listening");
    };

    instance.onresult = (event) => {
      const finals: string[] = [];
      const interims: string[] = [];
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result) continue;
        const transcript = (result[0]?.transcript ?? "").trim();
        if (!transcript) continue;
        (result.isFinal ? finals : interims).push(transcript);
      }
      const sessionFinal = mergeParts(finals);
      const interim = mergeParts(interims);
      if (sessionFinal) {
        this.networkErrors = 0;
        this.unknownErrors = 0;
      }
      // `event.results` is this recogniser instance's whole utterance, so the
      // final text is the committed prefix plus whatever this session added.
      // Reporting the total (not a delta) is what makes a restart invisible.
      const final = joinText(this.committed, sessionFinal);
      this.pendingFinal = final;
      this.interim = interim;
      this.emit({ final, interim });
      // Any speech, final or interim, proves the reader is still talking and
      // restarts the countdown. An interim-only event still counts: waiting for
      // a final result would let a long un-finalised sentence fire mid-word.
      if (final || interim) this.armSilence(final || this.committed, interim);
    };

    instance.onerror = (event) => this.handleError(event.error);

    instance.onend = () => {
      this.starting = false;
      if (this.rec === instance) this.rec = null;
      if (!this.wants) return;
      // Everything this session finalised is now history for the next one: a
      // fresh recogniser's `results` starts empty, so without folding it in the
      // earlier words would vanish from the composer.
      this.committed = this.pendingFinal;
      // Chrome's ~60s auto-stop, a silence timeout, and a transient no-speech
      // all arrive here. Restart with a small capped backoff so a flapping
      // recogniser cannot spin.
      this.scheduleRestart();
    };

    this.rec = instance;
    this.starting = true;
    try {
      instance.start();
    } catch (err) {
      this.starting = false;
      this.rec = null;
      if ((err as { name?: string })?.name === "InvalidStateError") {
        // A start is already pending; let it land and try again shortly.
        this.scheduleRestart();
        return;
      }
      this.fail(`Could not start dictation: ${messageOf(err)}`);
    }
  }

  private handleError(code: string): void {
    if (code === "no-speech" || code === "aborted") {
      // Normal: `onend` restarts. Nothing to say.
      return;
    }

    if (code === "not-allowed" || code === "service-not-allowed") {
      this.fail("Microphone access is blocked. Allow it for this site, then try again.");
      return;
    }

    if (code === "audio-capture") {
      this.fail("No microphone was found — check that one is connected and not in use.");
      return;
    }

    if (code === "network") {
      this.networkErrors += 1;
      if (this.networkErrors >= 2) {
        this.fail(
          "The browser's speech service could not be reached. Dictation needs an internet connection.",
        );
      }
      // The first failure retries silently through `onend`.
      return;
    }

    this.unknownErrors += 1;
    if (this.unknownErrors >= 3) this.fail(`Dictation failed (${code}).`);
  }

  /** Give up for good: stop listening and tell the caller why, once. */
  private fail(message: string): void {
    this.wants = false;
    this.clearRestart();
    this.disarm();
    this.teardown();
    this.emitState("stopped");
    this.opts.onProblem?.(message);
    this.opts.onStop(message);
  }

  private scheduleRestart(): void {
    this.clearRestart();
    if (!this.wants || this.rec || this.starting) return;
    const base = this.opts.restartDelayMs ?? 200;
    const delay = Math.min(2000, base * 2 ** this.networkErrors);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawn();
    }, delay);
  }

  private clearRestart(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private teardown(): void {
    const dead = this.rec;
    this.rec = null;
    this.starting = false;
    if (!dead) return;
    // Detach first: an `onend` from a recogniser we are abandoning must not
    // schedule the restart we are trying to cancel.
    dead.onstart = null;
    dead.onresult = null;
    dead.onerror = null;
    dead.onend = null;
    try {
      dead.abort();
    } catch {
      /* already gone */
    }
  }

  private emit(update: SpeechUpdate): void {
    this.opts.onUpdate(update);
  }

  private emitState(state: SpeechState): void {
    this.opts.onState?.(state);
  }
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Two phrases joined, without doubling a space or adding one to nothing. */
function joinText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return `${a} ${b}`;
}
