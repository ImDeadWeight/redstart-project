<script lang="ts">
	import { RotateCw } from '@lucide/svelte';
	import { Button } from '$lib/components/ui/button';
	import ChatMessageActionCard from './ChatMessageActionCard.svelte';

	interface Props {
		onDecision: (shouldContinue: boolean) => void;
		/**
		 * A stuck run (run-state.mjs level 3): what was seen and tried, ending
		 * in a question. Absent: the turn limit. Stopping saves it as the answer.
		 */
		stuckSummary?: string | null;
	}

	let { onDecision, stuckSummary = null }: Props = $props();
</script>

<ChatMessageActionCard icon={RotateCw}>
	{#snippet message()}
		{#if stuckSummary}
			<span class="block whitespace-pre-wrap">{stuckSummary}</span>
		{:else}
			Agentic turn limit reached. Continue?
		{/if}
	{/snippet}

	{#snippet actions()}
		<Button size="sm" onclick={() => onDecision(true)}>
			{stuckSummary ? 'Keep going' : 'Continue'}
		</Button>

		<Button
			variant="destructive"
			size="sm"
			class="text-destructive hover:text-destructive"
			onclick={() => onDecision(false)}
		>
			Stop
		</Button>
	{/snippet}
</ChatMessageActionCard>
