<script lang="ts">
  import { ui } from "$lib/state.svelte";
  import type { TranscriptEntry, TranscriptTurn } from "@uipi/client";
  import { groupTurns } from "@uipi/client";
  import Message from "./Message.svelte";
  import TurnGroup from "./TurnGroup.svelte";
  import InputBox from "./InputBox.svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";

  let { sessionId }: { sessionId: string } = $props();

  const entries = $derived<TranscriptEntry[]>(ui.transcript(sessionId));
  // One prompt per turn: the prompt, its folded steps, and its reply. Grouping
  // is a projection over the same flat list, so nothing here re-orders history.
  const turns = $derived<TranscriptTurn[]>(groupTurns(entries));
  const run = $derived(ui.stateOf(sessionId));
  // The newest turn is never collapsed: the reader is here for the end of the
  // conversation, not for history they have already scrolled past.
  const lastTurnIndex = $derived.by(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (t.kind === "turn" && (t.reply !== undefined || t.steps.length > 0)) return i;
    }
    return -1;
  });
  // A failed request pi is retrying: the run stays "thinking" for the whole
  // backoff, so name the reason or it reads as a hang.
  const retry = $derived(ui.retry.get(sessionId));
  // The newest turn's group header already says "still working" (it shows a live
  // count and a pulse), so the extra status line below the transcript would
  // repeat it. It still shows when there is no group to carry the message: the
  // prompt is in, no step has arrived yet.
  const groupCarriesStatus = $derived.by(() => {
    const last = turns[lastTurnIndex];
    return last?.kind === "turn" && last.steps.length > 0 && last.reply === undefined;
  });

  let scroller: HTMLElement | null = $state(null);
  let pinned = $state(true);

  function nearBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  function onScroll() {
    if (scroller) pinned = nearBottom(scroller);
  }

  function scrollToBottom() {
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
      pinned = true;
    }
  }

  $effect(() => {
    // track reactive deps: lengths change on every push
    void entries.length;
    void ui.liveEvents.get(sessionId)?.length;
    void ui.sentMessages.get(sessionId)?.length;
    if (scroller && pinned) scroller.scrollTop = scroller.scrollHeight;
  });
</script>

<div class="relative flex-1 min-h-0">
  <div
    bind:this={scroller}
    onscroll={onScroll}
    class="h-full overflow-y-auto overscroll-contain px-3 lg:px-4 py-3"
    role="log"
    aria-live="polite"
  >
    {#each turns as t, i (`${sessionId}:${t.id}`)}
      {#if t.kind === "lead"}
        {#each t.entries as e (e.id)}
          <Message entry={e} />
        {/each}
      {:else}
        <TurnGroup turn={t} expanded={i === lastTurnIndex} />
      {/if}
    {/each}
    {#if run !== "idle" && (retry || !groupCarriesStatus)}
      <div class="my-1.5 flex items-center gap-1.5">
        <span class="inline-block w-1.5 h-1.5 rounded-full bg-primary animate-ping"></span>
        {#if retry}
          <span class="text-[10px] text-destructive" data-testid="retry-notice">
            retrying {retry.attempt}/{retry.maxAttempts} — {retry.message}
          </span>
        {:else}
          <span class="text-[10px] text-muted-foreground">
            assistant · {run === "thinking"
              ? "thinking"
              : run === "tooling"
                ? "running tools"
                : "responding"}
          </span>
        {/if}
      </div>
    {/if}
  </div>
  {#if !pinned}
    <Button
      variant="outline"
      size="icon-sm"
      class="absolute bottom-3 right-3 shadow-md rounded-full"
      aria-label="Scroll to latest"
      onclick={scrollToBottom}><ArrowDownIcon /></Button
    >
  {/if}
</div>
<InputBox {sessionId} />
