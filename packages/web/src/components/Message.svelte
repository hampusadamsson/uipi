<script lang="ts">
  import type { TranscriptEntry } from "@uipi/client";
  import { ui } from "$lib/state.svelte";
  import { fmtCtx, fmtTime } from "$lib/format";
  import ToolCall from "./ToolCall.svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Collapsible from "$lib/components/ui/collapsible/index.js";
  import { Separator } from "$lib/components/ui/separator/index.js";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";

  // `expanded`: the caller wants the full body on screen no matter how long it
  // is (the transcript's final reply), so no collapse toggle is offered.
  let { entry, expanded = false }: { entry: TranscriptEntry; expanded?: boolean } = $props();
  let thinkOpen = $state(false);
  let bodyOpen = $state(false);

  const isUser = $derived(entry.role === "user");
  const isAssistant = $derived(entry.role === "assistant");
  // Sanitized in $lib/markdown.ts; null means "render the text as-is".
  const html = $derived(ui.entryHtml(entry));

  // Length test for collapsing a long reply, measured on the text the reader
  // sees: the markdown HTML has no tags or newlines worth counting, so fall
  // back to it stripped of markup only when there is no source text.
  const plainText = $derived(entry.text.trim() || (html ?? "").replace(/<[^>]*>/g, ""));
  const isLong = $derived(plainText.length > 800 || plainText.split("\n").length > 12);

  // Once this entry has been streaming, keep it expanded for good: a reply that
  // snaps shut the moment the stream ends would move the text out from under a
  // reader who is still scrolling through it.
  let wasStreaming = $state(false);
  $effect(() => {
    if (entry.thinkingActive) {
      wasStreaming = true;
      bodyOpen = true;
    }
  });

  // Formatted usage/timing, in display order; empty when nothing is known.
  const metaParts = $derived.by(() => {
    const m = entry.meta;
    if (!m) return [];
    const parts: string[] = [];
    // the wall-clock time the request started, so a transcript read later still
    // says when each reply happened
    if (m.timestampMs !== undefined) {
      const at = fmtTime(m.timestampMs);
      if (at) parts.push(at);
    }
    if (m.durationMs !== undefined) {
      parts.push(
        m.durationMs < 1000
          ? `${Math.round(m.durationMs)}ms`
          : `${(m.durationMs / 1000).toFixed(1)}s`,
      );
    }
    if (m.tokensPerSecond !== undefined) parts.push(`${m.tokensPerSecond.toFixed(1)} t/s`);
    if (m.contextTokens !== undefined) parts.push(fmtCtx(m.contextTokens));
    return parts;
  });
  // Nothing while the reply is still being written: the numbers aren't final yet.
  const showMeta = $derived(metaParts.length > 0 && !entry.thinkingActive);
</script>

<div class="my-1.5">
  {#if isUser}
    <div class="flex justify-end">
      <!-- Quieter than a card: a plain right-aligned bubble, no ring, no shadow.
           Tinted with the `user` token rather than `muted` so a human turn is
           findable by scanning; the hue is a hint, not a colour scheme.
           Width: the assistant reply uses the whole pane, so the human turn sits
           a hair inside it — enough to see which side you are on, not enough to
           turn the transcript into two columns. -->
      <div
        class="max-w-[92%] rounded-2xl rounded-br-sm bg-user text-user-foreground px-3 py-2 text-chat whitespace-pre-wrap break-words"
      >
        {entry.text}
      </div>
    </div>
  {:else if isAssistant || entry.toolCalls.length > 0}
    <!-- The full pane, not a reading column: at 72ch the transcript used barely
         half of a desktop window and the reply read as a narrow strip beside the
         prompt. Prose still wraps on its own words, so nothing is lost by letting
         it use the width the window actually has. -->
    <div class="group max-w-full">
      {#if entry.error}
        <!-- The turn produced nothing: pi reports why out of band (auto-retry
             already exhausted). Without this row the prompt and its answer both
             disappear, which reads as a hang. -->
        <div
          class="my-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-chat text-destructive"
          role="alert"
          data-testid="message-error"
        >
          <span class="font-medium">{isAssistant ? "no response" : "error"}</span>
          <span class="text-destructive/80">— {entry.error}</span>
        </div>
      {/if}
      {#if entry.thinking}
        <Collapsible.Root bind:open={thinkOpen} class="mb-1">
          <Collapsible.Trigger
            class="w-full flex items-center gap-1.5 text-[10px] text-muted-foreground hover:text-foreground min-h-7"
          >
            <ChevronRightIcon
              class="size-3 shrink-0 transition-transform {thinkOpen ? 'rotate-90' : ''}"
            />
            <span class="shrink-0">
              {entry.thinkingActive ? "thinking" : "thought for a bit"}
            </span>
            <span class="truncate flex-1 text-left opacity-50 text-[10px]">
              {entry.thinking.slice(0, 60)}
            </span>
          </Collapsible.Trigger>
          <Collapsible.Content>
            <pre
              class="text-xs text-muted-foreground bg-muted/30 border border-border rounded-md px-2 py-1.5 mt-1 whitespace-pre-wrap break-words max-h-64 overflow-auto">{entry.thinking}</pre>
          </Collapsible.Content>
        </Collapsible.Root>
      {:else if entry.thinkingActive}
        <div class="text-xs text-muted-foreground animate-pulse my-1">thinking…</div>
      {/if}
      {#snippet body()}
        {#if html !== null || entry.text.trim()}
          <div class="flex items-start">
            <!-- A one-glyph anchor so a run of assistant text has a left edge. -->
            <span aria-hidden="true" class="text-primary/40 select-none mr-1.5 inline-block">▍</span
            >
            <div class="min-w-0 flex-1">
              {#if html !== null}
                <!-- eslint-disable-next-line svelte/no-at-html-tags -- sanitized in $lib/markdown.ts -->
                <div class="md text-chat break-words">{@html html}</div>
              {:else}
                <div class="text-chat whitespace-pre-wrap break-words">{entry.text}</div>
              {/if}
            </div>
          </div>
        {/if}
      {/snippet}
      {#if isLong && !wasStreaming && !expanded}
        <Collapsible.Root bind:open={bodyOpen}>
          <Collapsible.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="ghost" size="xs" class="text-xs text-muted-foreground">
                {bodyOpen ? "show less" : "show full message"}
              </Button>
            {/snippet}
          </Collapsible.Trigger>
          <Collapsible.Content>
            {@render body()}
          </Collapsible.Content>
        </Collapsible.Root>
      {:else}
        {@render body()}
      {/if}
      {#each entry.toolCalls as tc (tc.id)}
        <ToolCall {tc} />
      {/each}
      {#if showMeta && !entry.error}
        <!-- The row itself carries no hover styling (the tests pin that); the
             wrapper is what fades in on hover, and stays visible on touch. -->
        <div
          class="opacity-0 transition-opacity group-hover:opacity-100 md:opacity-0 max-md:opacity-100"
        >
          <div
            class="mt-1 flex gap-1.5 items-center text-[10px] text-muted-foreground/70 select-none"
            data-testid="message-meta"
          >
            <span class="sr-only">message statistics:</span>
            {#each metaParts as part, i (part)}
              {#if i > 0}<span aria-hidden="true">·</span>{/if}
              <span>{part}</span>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {:else}
    <div class="text-xs text-muted-foreground my-1 flex items-center gap-2">
      <Separator class="w-6" />
      {entry.text || entry.kind}
    </div>
  {/if}
</div>
