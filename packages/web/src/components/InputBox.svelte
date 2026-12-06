<script lang="ts">
  import { ui } from "$lib/state.svelte";
  import { createDictation, dictationBlocker } from "$lib/dictation";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import XIcon from "@lucide/svelte/icons/x";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import SquareIcon from "@lucide/svelte/icons/square";
  import MicIcon from "@lucide/svelte/icons/mic";
  import MicOffIcon from "@lucide/svelte/icons/mic-off";

  /**
   * The session this composer prompts, or `null` for the landing's draft.
   *
   * A draft has no session yet: its first prompt is what creates one (see
   * {@link startSession}), so nothing is recorded until something is sent.
   */
  let { sessionId }: { sessionId: string | null } = $props();
  const draft = $derived(sessionId === null);

  let text = $state("");
  /**
   * The tail of {@link text} that came from dictation.
   *
   * Kept apart from what was typed because the recogniser reports the whole
   * transcript each time: replacing this segment is what keeps words from
   * doubling, while anything the reader typed before or after it survives.
   */
  let dictated = $state("");
  /** Where in {@link text} that segment starts. */
  let dictatedAt = $state(0);
  let dictating = $state(false);
  let dictationNote = $state<string | null>(null);
  // Decided once: neither condition can change while the page is open.
  const speechBlocker = dictationBlocker();
  const speechAvailable = speechBlocker === null;
  let ta = $state<{ ref?: HTMLTextAreaElement | null; $$bindings?: string } | undefined>(undefined);
  const taEl = $derived(ta?.ref as HTMLTextAreaElement | undefined);

  function autosize() {
    if (!taEl) return;
    taEl.style.height = "auto";
    taEl.style.height = Math.min(taEl.scrollHeight, 160) + "px";
  }
  let acIndex = $state(-1);
  let acItems = $state<string[]>([]);
  let acPanel = $state<HTMLElement | undefined>(undefined);

  // keep the keyboard cursor visible inside the (height-capped) panel
  $effect(() => {
    const idx = acIndex;
    const count = acItems.length;
    if (idx < 0 || count === 0) return;
    const active = acPanel?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  });

  const attach = $derived(
    (sessionId ? ui.attached.get(sessionId) : undefined) as
      | { isStreaming?: boolean; cwd?: string; steering?: unknown[]; followUp?: unknown[] }
      | undefined,
  );
  const runState = $derived(ui.stateOf(sessionId));
  const steering = $derived(attach?.steering ?? []);
  const followUp = $derived(attach?.followUp ?? []);

  // A draft has no commands to offer: `/compact` needs a session, and `/new`
  // would only clear the field it was typed into.
  const slashItems = $derived(draft ? [] : ui.slashItems(sessionId));
  /** true while a draft prompt is being turned into a session (one round-trip) */
  let creating = $state(false);

  /**
   * A queued message's chip text: the first few words only. A queued steer or
   * follow-up is a reminder of what is waiting, not something to read — the
   * composer is a one-line strip and a full prompt would push the field down.
   * The chip truncates with CSS on top of this cap, so it never wraps either.
   */
  function textOf(q: unknown): string {
    const s =
      typeof q === "string"
        ? q
        : ((q as { text?: string; message?: string })?.text ??
          (q as { message?: string })?.message ??
          "");
    const clean = String(s).replace(/\s+/g, " ").trim();
    const LIMIT = 20;
    if (clean.length <= LIMIT) return clean;
    // cut on a word boundary when there is one, so the chip reads as a phrase
    // instead of a chopped syllable
    const cut = clean.slice(0, LIMIT);
    const space = cut.lastIndexOf(" ");
    return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }

  function onKeydown(e: KeyboardEvent) {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !("ontouchstart" in window || navigator.maxTouchPoints > 0)
    ) {
      // desktop: Enter sends
      e.preventDefault();
      send();
      return;
    }
    if (e.key === "Escape") {
      acIndex = -1;
      acItems = [];
    }
  }

  function onInput() {
    const v = text;
    // Typing is the reader taking over: a countdown armed by speech must not
    // fire a moment later and override the edit they are making.
    if (sendAt !== null) cancelAutoSend();
    // The dictated span is an offset into this text. When the text no longer
    // holds it at that offset — the reader cleared the field, or edited the
    // span away — the utterance is over: forget the span *and* restart the
    // recognizer, because its own `results` array is still holding the words it
    // heard and would report them again as part of the next sentence.
    if (dictated && v.slice(dictatedAt, dictatedAt + dictated.length) !== dictated) {
      startNewUtterance();
    }
    if (v.startsWith("/") && !v.includes(" ")) {
      acItems = slashItems.filter((s) => s.startsWith(v));
      acIndex = 0;
    } else {
      acItems = [];
      acIndex = -1;
    }
    autosize();
  }

  function acceptAc() {
    if (acIndex >= 0 && acItems[acIndex]) {
      text = acItems[acIndex] + " ";
      acItems = [];
      acIndex = -1;
    }
  }

  function send() {
    const v = text.trim();
    if (!v) return;
    // a draft has nowhere to go until the socket is up: dictation's auto-send
    // reaches here too, so the guard belongs on the send, not just the button
    if (draft && !ui.connected) return;
    // A manual send supersedes any pending auto-send. Belt and braces with
    // `startNewUtterance()`: that ends the utterance, this clears the countdown
    // on screen, and either alone would leave the reader looking at a promise
    // the app no longer means.
    cancelAutoSend();
    // slash commands are local actions, never prompt text
    if (v === "/new") {
      const cwd = attach?.cwd;
      clearField();
      // `/new` inside a session means "another one here", so the landing is
      // pointed at this session's cwd; in a draft there is nothing to leave
      if (sessionId !== null) ui.goToDraft(cwd);
      refocus();
      return;
    }
    if (sessionId === null) {
      void startSession(v);
      return;
    }
    // optimistic run state; pi events will settle to idle when done
    if (v === "/compact") {
      ui.beginLocalCompaction(sessionId);
      ui.cmd({ type: "pi.compact", sessionId });
    } else {
      // always queue: sendPrompt is queued server-side when a run is in flight,
      // so submitting mid-run never fails and never interrupts the current turn
      ui.sendPrompt(sessionId, v);
    }
    clearField();
    refocus();
  }

  /** Empty the field, and with it the span the dictated words were tracked at. */
  function clearField() {
    text = "";
    if (taEl) taEl.style.height = "auto";
    startNewUtterance();
  }

  /**
   * The landing composer's send: the first prompt is what creates the session.
   *
   * The field empties at once (the words are on their way, and a second click
   * must not create a second session), and a failed create puts them back — a
   * rejected session must not eat what was typed.
   */
  async function startSession(prompt: string): Promise<void> {
    if (creating) return;
    creating = true;
    clearField();
    try {
      await ui.startDraft(prompt);
    } catch {
      // Only restore into an empty field: anything typed while the create was in
      // flight is newer than this prompt, and overwriting it would be the same
      // loss in the other direction.
      if (text.trim() === "") {
        text = prompt;
        autosize();
      }
    } finally {
      creating = false;
    }
  }

  function refocus() {
    requestAnimationFrame(() => taEl?.focus());
  }

  /**
   * The field was emptied by something other than dictation (Send, `/new`).
   *
   * The tracked span describes where dictated words sit *in this text*, so it
   * has to move with the text: leaving it behind is what re-inserted the last
   * prompt's words at the next update.
   */
  function forgetDictated() {
    dictated = "";
    dictatedAt = 0;
  }

  /**
   * A prompt just went out and the field is empty: the next thing spoken is a
   * new message, not a continuation. Re-anchors the span at the (now empty)
   * start and tells the recognizer to forget the sentence it just heard, since
   * its `results` array is still holding it.
   */
  function startNewUtterance() {
    forgetDictated();
    if (dictation?.listening) dictation.reset();
    sendAt = null;
  }

  // ------------------------------------------------------------- dictation

  /**
   * Write the dictated segment into the composer, leaving the rest of the field
   * alone.
   *
   * The recogniser reports the whole transcript of the current run on every
   * update, so the segment is *replaced*, never appended. Anything typed after
   * dictation started stays where it is: `dictatedAt` is where the written
   * segment sits, and the text behind it is kept verbatim.
   */
  function onDictationText(spoken: string) {
    const tail = text.slice(dictatedAt + dictated.length);
    const head = text.slice(0, dictatedAt);
    // A leading space only when there is something to separate from.
    const segment = spoken && head && !/\s$/.test(head) ? ` ${spoken}` : spoken;
    dictated = segment;
    text = `${head}${segment}${tail}`;
    autosize();
  }

  let dictation: ReturnType<typeof createDictation> | null = null;
  /**
   * When the automatic send fires, or null when nothing is counting down.
   *
   * Auto-send starts an agent run on the reader's behalf, which is the most
   * consequential thing this component can do without a click. So it is never
   * silent: the composer renders a live countdown with a Cancel while this is
   * set, and any typing or manual send clears it.
   */
  let sendAt = $state<number | null>(null);
  let nowTick = $state(0);
  // A second hand, only while a countdown is on screen.
  $effect(() => {
    if (sendAt === null) return;
    const t = setInterval(() => (nowTick = Date.now()), 250);
    return () => clearInterval(t);
  });
  const secondsLeft = $derived(
    sendAt === null
      ? null
      : Math.max(0, Math.ceil((sendAt - Math.max(nowTick, Date.now())) / 1000)),
  );

  function toggleDictation() {
    if (dictation?.listening) {
      dictation.stop();
      return;
    }
    // Insert at the caret, but only when the caret is really in this field.
    // An unfocused textarea still reports `selectionStart: 0`, and dictating
    // over the start of an existing prompt is not what anyone means by
    // "dictate" — appending is.
    const caret = taEl && document.activeElement === taEl ? taEl.selectionStart : null;
    dictatedAt = caret ?? text.length;
    dictated = "";
    dictationNote = null;
    dictation ??= createDictation({
      onText: onDictationText,
      onStop: (reason) => {
        dictating = false;
        sendAt = null;
        // The transcript stays: it is the reader's words, and losing it on stop
        // would be the one unforgivable behaviour here. It stops being a
        // replaceable segment, though — the next run appends after it.
        dictatedAt += dictated.length;
        dictated = "";
        if (reason) dictationNote = reason;
      },
      onState: (state) => {
        dictating = state === "listening";
      },
      // The reader stopped talking: submit what was said, exactly as if they
      // had pressed Send themselves.
      onSilence: () => {
        sendAt = null;
        send();
      },
      onArmedChange: (deadline) => {
        sendAt = deadline;
        if (deadline !== null) nowTick = Date.now();
      },
    });
    dictation.start();
  }

  /** The reader's own action beats a pending timer. */
  function cancelAutoSend() {
    dictation?.disarm();
    sendAt = null;
  }

  // A composer that goes away must let go of the microphone; a browser that
  // keeps it open leaves the tab indicator on and blocks other apps.
  $effect(() => () => dictation?.dispose());

  const dictationHelp = $derived(
    speechBlocker === "insecure"
      ? "Dictation needs https:// or localhost — this page is neither."
      : speechBlocker === "unsupported"
        ? "This browser has no speech recognition — try Chrome, Edge or Safari."
        : dictating
          ? "Stop dictation"
          : "Dictate a prompt",
  );
</script>

<div class="border-t border-border px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
  {#if steering.length + followUp.length > 0}
    <div class="flex flex-wrap gap-1 mb-1">
      {#each steering as s, i (i)}
        <Badge variant="outline" class="text-amber-500 gap-1 max-w-full">
          <span class="truncate">steer: {textOf(s)}</span>
          <button
            class="text-muted-foreground hover:text-foreground shrink-0 px-1"
            aria-label="Cancel steer"
            onclick={() => {
              // a draft has no queue; the chip can only belong to a real session
              if (sessionId)
                ui.cmd({ type: "pi.cancelQueued", sessionId, kind: "steer", index: i });
            }}
          >
            <XIcon class="size-3" />
          </button>
        </Badge>
      {/each}
      {#each followUp as f, i (i)}
        <Badge variant="outline" class="text-sky-500 gap-1 max-w-full">
          <span class="truncate">followUp: {textOf(f)}</span>
          <button
            class="text-muted-foreground hover:text-foreground shrink-0 px-1"
            aria-label="Cancel follow-up"
            onclick={() => {
              if (sessionId)
                ui.cmd({ type: "pi.cancelQueued", sessionId, kind: "followUp", index: i });
            }}
          >
            <XIcon class="size-3" />
          </button>
        </Badge>
      {/each}
    </div>
  {/if}
  {#if acItems.length > 0}
    <div
      bind:this={acPanel}
      class="rounded-md border border-border bg-popover text-popover-foreground shadow-md z-30 mb-1 max-h-56 overflow-y-auto overscroll-contain"
    >
      {#each acItems as s, i (s)}
        <button
          data-active={i === acIndex ? "true" : "false"}
          class="w-full text-left text-xs px-3 py-2 cursor-pointer min-h-9 {i === acIndex
            ? 'bg-accent'
            : ''}"
          onmouseenter={() => (acIndex = i)}
          onclick={acceptAc}
        >
          {s}
        </button>
      {/each}
    </div>
  {/if}
  <div class="relative">
    <!-- Two controls inside the field, bottom-right: one surface instead of a
         field plus a button row beneath it, so the composer stays short and the
         eye never travels to a second box. `pr-20` reserves the strip they
         occupy — 2 × 44px of touch target plus its gutter — so text never runs
         under them. -->
    <Textarea
      bind:this={ta}
      bind:value={text}
      onkeydown={onKeydown}
      oninput={onInput}
      rows={2}
      enterkeyhint="send"
      autocomplete="off"
      disabled={draft && !ui.connected}
      placeholder={dictating ? "listening…" : draft && !ui.connected ? "connecting…" : "…"}
      aria-describedby={dictationNote ? "dictation-note" : undefined}
      class="min-h-11 max-h-40 resize-none text-chat pr-20"
    ></Textarea>
    <!-- Vertically centered against the field rather than pinned to a corner:
         the coarse-pointer floor makes each button 44px tall, exactly the
         field's own min-height, so any `bottom-*` offset would poke out of the
         top. `inset-y-0` + `items-center` cannot. -->
    <div class="pointer-events-none absolute inset-y-0 right-1 flex items-center gap-1">
      <!-- Dictation sits beside Send, not in a menu: it is a one-tap control
           like the microphone on a keyboard, and a disabled state on an
           unsupported browser is a clearer answer than a hidden control that
           makes the feature look missing. -->
      <Button
        variant={dictating ? "destructive" : "ghost"}
        size="icon-sm"
        class="pointer-events-auto"
        aria-label={dictationHelp}
        aria-pressed={dictating}
        title={dictationHelp}
        disabled={!speechAvailable}
        onclick={toggleDictation}
        data-testid="mic"
      >
        {#if speechAvailable}<MicIcon class={dictating ? "animate-pulse" : ""} />{:else}<MicOffIcon
          />{/if}
      </Button>
      {#if runState === "idle"}
        <!-- A symbol, not the word: at this size the glyph is unambiguous and
             the label would be wider than the field's own margin. -->
        <Button
          size="icon-sm"
          class="pointer-events-auto"
          aria-label="Send"
          title="Send"
          onclick={send}
          disabled={creating || text.trim() === "" || (draft && !ui.connected)}
        >
          {#if creating}<Spinner class="size-4" />{:else}<ArrowUpIcon />{/if}
        </Button>
      {:else}
        <Button
          variant="destructive"
          size="icon-sm"
          class="pointer-events-auto"
          aria-label="Stop"
          title="Stop"
          onclick={() => {
            // only a real session can be running (a draft is always idle)
            if (sessionId) ui.abort(sessionId);
          }}
        >
          <SquareIcon class="fill-current" />
        </Button>
      {/if}
    </div>
  </div>
  {#if dictationNote}
    <!-- A note, not a toast: it belongs to this control, and the reason dictation
         stopped is worth reading next to where it stopped. -->
    <p id="dictation-note" class="mt-1 text-[10px] text-destructive" role="status">
      {dictationNote}
    </p>
  {:else if secondsLeft !== null}
    <!-- A countdown, not a toast: the reader can always see the send coming and
         stop it. `polite` because it is an offer, not an alarm. -->
    <p
      class="mt-1 flex items-center gap-1.5 text-[10px] text-muted-foreground"
      role="status"
      aria-live="polite"
      data-testid="dictation-countdown"
    >
      <span>sending in {secondsLeft}s</span>
      <button
        type="button"
        class="underline underline-offset-2 hover:text-foreground"
        onclick={cancelAutoSend}>keep editing</button
      >
    </p>
  {/if}
</div>
