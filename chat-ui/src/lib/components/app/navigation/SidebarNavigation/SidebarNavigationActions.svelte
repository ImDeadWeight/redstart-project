<script lang="ts">
	import { KeyboardShortcutInfo } from '$lib/components/app';
	import { Button } from '$lib/components/ui/button';
	import type { Component } from 'svelte';
	import { SearchInput } from '$lib/components/app';
	import { page } from '$app/state';
	import { SIDEBAR_ACTIONS_ITEMS } from '$lib/constants/ui';
	import { authStore } from '$lib/stores/auth.svelte';
	import AssignmentCountBadge from '$lib/components/app/assignments/AssignmentCountBadge.svelte';

	interface Props {
		handleMobileSidebarItemClick: () => void;
		isSearchModeActive: boolean;
		searchQuery: string;
		isCancelAlwaysVisible?: boolean;
		onSearchDeactivated?: () => void;
	}

	let {
		handleMobileSidebarItemClick,
		isSearchModeActive = $bindable(),
		searchQuery = $bindable(),
		isCancelAlwaysVisible = false,
		onSearchDeactivated
	}: Props = $props();

	let searchInputRef = $state<HTMLInputElement | null>(null);

	// Profile is auth-gated; everything else is always available. Filtered from
	// the shared registry rather than special-cased in the markup, so this
	// surface and the collapsed icon rail show the same items in the same order.
	let visibleActions = $derived(
		SIDEBAR_ACTIONS_ITEMS.filter((item) => !item.requiresAuth || !!authStore.user)
	);

	function handleSearchModeDeactivate() {
		isSearchModeActive = false;
		searchQuery = '';
		onSearchDeactivated?.();
	}

	export function activateSearch() {
		isSearchModeActive = true;
		// Focus after Svelte renders the input
		queueMicrotask(() => searchInputRef?.focus());
	}
</script>

{#snippet itemIcon(IconComponent: Component)}
	<IconComponent class="h-4 w-4" />
{/snippet}

<div class="my-1 space-y-1">
	{#if isSearchModeActive}
		<SearchInput
			bind:value={searchQuery}
			bind:ref={searchInputRef}
			onClose={handleSearchModeDeactivate}
			onKeyDown={(e) => e.key === 'Escape' && handleSearchModeDeactivate()}
			placeholder="Search titles and messages..."
			{isCancelAlwaysVisible}
		/>
	{:else}
		{#each visibleActions as item (item.tooltip)}
			{#if item.separatedAbove}
				<div class="mx-2 my-1.5 border-t border-sidebar-border" role="separator"></div>
			{/if}
			{#if !item.route}
				<Button
					class="w-full justify-between px-2 backdrop-blur-none! hover:[&>kbd]:opacity-100"
					onclick={activateSearch}
					variant="ghost"
				>
					<div class="flex items-center gap-2">
						{@render itemIcon(item.icon)}

						{item.tooltip}
					</div>

					{#if item.keys}
						<KeyboardShortcutInfo keys={item.keys} />
					{/if}
				</Button>
			{:else}
				<Button
					class="w-full justify-between px-2 backdrop-blur-none! hover:[&>kbd]:opacity-100 {(item.activeRouteId &&
						page.route.id === item.activeRouteId) ||
					(item.activeRoutePrefix && page.route.id?.startsWith(item.activeRoutePrefix))
						? 'bg-accent text-accent-foreground'
						: ''}"
					href={item.route}
					onclick={handleMobileSidebarItemClick}
					variant="ghost"
				>
					<div class="flex items-center gap-2">
						{@render itemIcon(item.icon)}

						{item.tooltip}
					</div>

					{#if item.badge === 'myAssignments'}
						<AssignmentCountBadge />
					{/if}
					{#if item.keys}
						<KeyboardShortcutInfo keys={item.keys} />
					{/if}
				</Button>
			{/if}
		{/each}
	{/if}
</div>
