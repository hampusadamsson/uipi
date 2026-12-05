<script lang="ts">
  import type { TranscriptTurnBody } from "@uipi/client";
  import { fmtTurnStats } from "$lib/format";
  import Message from "./Message.svelte";
  import * as Collapsible from "$lib/components/ui/collapsible/index.js";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";

  // One prompt and everything it caused: the prompt, the work folded into a
  // collapsed group, the reply in full, then any row that landed after it.
  //
  // `expanded`: this is the newest turn, so the reply is never collapsed by its
  // own long-message toggle — the reader is here for the end of it.
  let {
    turn,
    expanded = false,
  }: {
    turn: TranscriptTurnBody;
    expanded?: boolean;
  } = $props();

  // Nothing to fold: the prompt went straight to an answer. No header at all,
  // so a plain question does not gain a control it has no use for.
  const foldable = $derived(turn.steps.length > 0);
  // A turn still being worked on has no reply yet: open the group so the run is
  // watchable. Once the reply lands the group closes on its own — the answer is
  // what the reader came for, and the counts say whether looking back is worth
  // a click.
  const autoOpen = $derived(turn.reply === undefined);
  // `null` means "nobody has touched this": the automatic behaviour wins. A
  // manual toggle latches, so a group the reader opened never snaps shut when
  // the reply arrives.
  let manual = $state<boolean | null>(null);
  const open = $derived(manual ?? autoOpen);

  const running = $derived(turn.reply === undefined);
  const parts = $derived(fmtTurnStats(turn.stats));
  // A step that carried nothing visible (no prose, no reasoning, no call) would
  // render as blank spacing. It still counts in the header — that is where the
  // step's own time and tokens were spent — it just has nothing to show.
  const visibleSteps = $derived(
    turn.steps.filter(
      (s) =>
        s.kind !== "message" ||
        s.text.trim() !== "" ||
        s.thinking !== "" ||
        s.toolCalls.length > 0 ||
        s.error !== undefined,
    ),
  );
</script>

<div>
  {#if turn.prompt}
    <Message entry={turn.prompt} />
  {/if}

  {#if foldable}
    <Collapsible.Root {open} onOpenChange={(v) => (manual = v)} class="my-1.5">
      <Collapsible.Trigger
        class="w-full flex items-center gap-1.5 min-h-7 text-[10px] text-muted-foreground hover:text-foreground"
        data-testid="turn-steps-trigger"
      >
        <ChevronRightIcon class="size-3 shrink-0 transition-transform {open ? 'rotate-90' : ''}" />
        {#if running}
          <span class="inline-block w-1.5 h-1.5 rounded-full bg-primary animate-ping shrink-0"
          ></span>
        {/if}
        <span class="truncate text-left flex-1" data-testid="turn-steps-summary">
          {parts.length > 0 ? parts.join(" · ") : "working"}
        </span>
        <span class="shrink-0 opacity-50">{open ? "hide" : "show"}</span>
      </Collapsible.Trigger>
      <Collapsible.Content>
        <div class="border-l border-border/60 ml-1.5 pl-2">
          {#each visibleSteps as step (step.id)}
            <!-- `expanded`: the group is the collapse boundary, so a step does not
                 carry a second "show full message" toggle inside it. -->
            <Message entry={step} expanded />
          {/each}
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  {/if}

  {#if turn.reply}
    <Message entry={turn.reply} {expanded} />
  {/if}

  {#each turn.trailing as row (row.id)}
    <Message entry={row} />
  {/each}
</div>
