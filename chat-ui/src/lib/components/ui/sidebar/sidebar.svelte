<script lang="ts">
	import { cn, type WithElementRef } from '$lib/components/ui/utils.js';
	import type { HTMLAttributes } from 'svelte/elements';
	import { SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH } from './constants.js';
	import { useSidebar } from './context.svelte.js';
	import { remToPx } from '$lib/utils';

	let {
		ref = $bindable(null),
		side = 'left',
		variant = 'sidebar',
		collapsible = 'offcanvas',
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> & {
		side?: 'left' | 'right';
		variant?: 'sidebar' | 'floating' | 'inset';
		collapsible?: 'offcanvas' | 'icon' | 'none';
	} = $props();

	const sidebar = useSidebar();

	function handleResizePointerDown(e: PointerEvent) {
		if (sidebar.isMobile) return;
		e.preventDefault();

		const target = e.currentTarget as HTMLElement;
		target.setPointerCapture(e.pointerId);

		const minPx = remToPx(SIDEBAR_MIN_WIDTH);
		const maxPx = remToPx(SIDEBAR_MAX_WIDTH);

		sidebar.isResizing = true;

		function onPointerMove(ev: PointerEvent) {
			const newWidth = side === 'left' ? ev.clientX : window.innerWidth - ev.clientX;
			const clamped = Math.min(maxPx, Math.max(minPx, newWidth));
			sidebar.sidebarWidth = `${clamped}px`;
		}

		function onPointerUp() {
			sidebar.isResizing = false;
			sidebar.persistWidth();
			target.removeEventListener('pointermove', onPointerMove);
			target.removeEventListener('pointerup', onPointerUp);
		}

		target.addEventListener('pointermove', onPointerMove);
		target.addEventListener('pointerup', onPointerUp);
	}
	// Arrow keys on the handle resize too; double-click puts the default back.
	function handleResizeKeydown(e: KeyboardEvent) {
		const step = e.shiftKey ? 64 : 16;
		const grow = side === 'left' ? 'ArrowRight' : 'ArrowLeft';
		const shrink = side === 'left' ? 'ArrowLeft' : 'ArrowRight';
		if (e.key !== grow && e.key !== shrink) return;
		e.preventDefault();
		const w = sidebar.sidebarWidth;
		const px = w.endsWith('px') ? parseFloat(w) : remToPx(w);
		const next = Math.min(
			remToPx(SIDEBAR_MAX_WIDTH),
			Math.max(remToPx(SIDEBAR_MIN_WIDTH), px + (e.key === grow ? step : -step))
		);
		sidebar.sidebarWidth = `${next}px`;
		sidebar.persistWidth();
	}

	function handleResizeReset() {
		sidebar.sidebarWidth = SIDEBAR_MIN_WIDTH;
		sidebar.persistWidth();
	}
</script>

{#if collapsible === 'none'}
	<div
		class={cn(
			'flex h-full w-(--sidebar-width) flex-col bg-sidebar text-sidebar-foreground',
			className
		)}
		bind:this={ref}
		{...restProps}
	>
		{@render children?.()}
	</div>
{:else}
	<div
		bind:this={ref}
		class="group peer block text-sidebar-foreground"
		data-state={sidebar.state}
		data-collapsible={sidebar.state === 'collapsed' ? collapsible : ''}
		data-variant={variant}
		data-side={side}
		data-slot="sidebar"
	>
		<!-- This is what handles the sidebar gap on desktop -->
		<div
			data-slot="sidebar-gap"
			class={cn(
				'relative bg-transparent transition-[width] duration-200 ease-linear',
				sidebar.isResizing && 'duration-0!',
				'w-0',
				variant === 'floating'
					? 'md:w-[calc(var(--sidebar-width)+0.75rem)]'
					: 'md:w-(--sidebar-width)',
				'md:group-data-[collapsible=offcanvas]:w-0',
				'group-data-[side=right]:rotate-180',
				variant === 'floating' || variant === 'inset'
					? 'group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]'
					: 'group-data-[collapsible=icon]:w-(--sidebar-width-icon)'
			)}
		></div>

		<div
			data-slot="sidebar-container"
			class={cn(
				'fixed inset-y-0 z-900 flex w-[calc(100dvw-1.5rem)] duration-200 ease-linear md:z-0 md:w-(--sidebar-width)',
				'group-data-[collapsible=offcanvas]:pointer-events-none md:group-data-[collapsible=offcanvas]:pointer-events-auto',
				sidebar.isResizing && 'duration-0!',
				variant === 'floating'
					? [
							'transition-[left,right,width,opacity]',
							side === 'left'
								? 'left-3 group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-width)*-0.775)] group-data-[collapsible=offcanvas]:opacity-0'
								: 'right-3 group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-0.775)] group-data-[collapsible=offcanvas]:opacity-0',
							'my-3 overflow-hidden rounded-3xl border border-sidebar-border shadow-md'
						]
					: [
							'h-svh transition-[left,right,width]',
							side === 'left'
								? 'left-0 group-data-[collapsible=offcanvas]:-left-(--sidebar-width)'
								: 'right-0 group-data-[collapsible=offcanvas]:-right-(--sidebar-width)',
							// Docked: a box edge between it and the page, not a shadow.
							variant === 'sidebar' &&
								(side === 'left'
									? 'md:border-r md:border-sidebar-border'
									: 'md:border-l md:border-sidebar-border')
						],
				// Adjust the padding for inset variant.
				variant === 'inset'
					? 'p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]'
					: variant === 'floating'
						? 'group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]'
						: 'group-data-[collapsible=icon]:w-(--sidebar-width-icon)',
				className
			)}
			style={variant === 'floating' ? 'height: calc(100dvh - 1.5rem);' : undefined}
			{...restProps}
		>
			<div
				data-sidebar="sidebar"
				data-slot="sidebar-inner"
				class="flex h-full w-full flex-col bg-sidebar"
			>
				{@render children?.()}
			</div>
			<!-- Resize handle -->
			{#if side === 'left'}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
				<div
					data-slot="sidebar-resize-handle"
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize the sidebar"
					tabindex="0"
					title="Drag to resize · double-click to reset"
					class="absolute inset-y-0 right-0 z-50 hidden w-1.5 cursor-ew-resize touch-none outline-none select-none hover:bg-sidebar-border/50 focus-visible:bg-primary/60 active:bg-sidebar-border md:block"
					class:bg-sidebar-border={sidebar.isResizing}
					onpointerdown={handleResizePointerDown}
					onkeydown={handleResizeKeydown}
					ondblclick={handleResizeReset}
				></div>
			{:else}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
				<div
					data-slot="sidebar-resize-handle"
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize the sidebar"
					tabindex="0"
					title="Drag to resize · double-click to reset"
					class="absolute inset-y-0 left-0 z-50 hidden w-1.5 cursor-ew-resize touch-none outline-none select-none hover:bg-sidebar-border/50 focus-visible:bg-primary/60 active:bg-sidebar-border md:block"
					class:bg-sidebar-border={sidebar.isResizing}
					onpointerdown={handleResizePointerDown}
					onkeydown={handleResizeKeydown}
					ondblclick={handleResizeReset}
				></div>
			{/if}
		</div>
	</div>
{/if}
