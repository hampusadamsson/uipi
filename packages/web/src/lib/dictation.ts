import {
  SpeechController,
  detectSpeechEnv,
  speechBlocker,
  type SpeechBlocker,
  type SpeechEnv,
  type SpeechState,
} from "./speech.js";

/**
 * The browser's speech environment, read once.
 *
 * Both spellings are looked up because WebKit still ships the prefix on Safari
 * and iOS. `isSecureContext` is passed through so a LAN `http://` address is
 * reported as insecure instead of silently failing to open the microphone.
 */
function readEnv(): SpeechEnv {
  if (typeof window === "undefined") return { recognizer: null, secureContext: false };
  return detectSpeechEnv(window as unknown as Parameters<typeof detectSpeechEnv>[0]);
}

/**
 * Whether this browser can dictate at all, or why it cannot.
 *
 * Re-read every call rather than cached: it is two property lookups, and a cached
 * answer would go stale in a test (or a page that moved between origins) with no
 * way to reset it.
 */
export function dictationBlocker(): SpeechBlocker | null {
  return speechBlocker(readEnv());
}

export interface DictationHandlers {
  /**
   * The transcript so far. Called with the whole dictated segment on every
   * update, so the composer writes it rather than appending to it.
   */
  onText: (text: string) => void;
  /** Dictation ended; `reason` is a sentence to show when it is worth showing. */
  onStop: (reason?: string) => void;
  onState?: (state: SpeechState) => void;
}

/**
 * Create a dictation controller bound to this browser's recogniser.
 *
 * One per composer, disposed with it. Not a module singleton: a second mounted
 * composer (two windows, a hot-reload) would otherwise share one microphone.
 */
export function createDictation(handlers: DictationHandlers): SpeechController {
  return new SpeechController({
    env: readEnv(),
    onUpdate: ({ final, interim }) => handlers.onText(join(final, interim)),
    onStop: handlers.onStop,
    onState: handlers.onState,
  });
}

function join(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return `${a} ${b}`;
}

export type { SpeechBlocker, SpeechState };
