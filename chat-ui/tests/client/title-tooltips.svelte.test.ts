import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTitleTooltips } from '$lib/utils/title-tooltips';
import { TOOLTIP_DELAY_DURATION } from '$lib/constants';

const tip = () => document.querySelector<HTMLElement>('[data-slot="title-tooltip"]');

function over(el: Element, from: Element | null = null) {
	el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: from }));
}
function out(el: Element, to: Element | null) {
	el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: to }));
}

describe('title tooltips', () => {
	let uninstall: () => void;
	let root: HTMLDivElement;

	beforeEach(() => {
		vi.useFakeTimers();
		root = document.createElement('div');
		root.innerHTML = `
			<button id="a" title="Reload"><svg id="icon"></svg></button>
			<div id="p" title="Parent"><span id="c" title="Child"></span><span id="u"></span></div>
			<span id="plain"></span>`;
		document.body.appendChild(root);
		uninstall = installTitleTooltips();
	});

	afterEach(() => {
		uninstall();
		root.remove();
		vi.useRealTimers();
	});

	const byId = (id: string) => root.querySelector<HTMLElement>(`#${id}`)!;

	it('takes the title while hovered, shows it themed after the delay, and gives it back', () => {
		over(byId('a'));
		expect(byId('a').hasAttribute('title')).toBe(false);
		expect(tip()).toBeNull();
		vi.advanceTimersByTime(TOOLTIP_DELAY_DURATION);
		expect(tip()?.textContent).toBe('Reload');
		expect(tip()?.style.background).toContain('var(--primary)');
		out(byId('a'), byId('plain'));
		over(byId('plain'), byId('a'));
		expect(tip()).toBeNull();
		expect(byId('a').getAttribute('title')).toBe('Reload');
	});

	it('keeps the tooltip over an untitled child, and lets a titled child take over', () => {
		over(byId('p'));
		over(byId('u'), byId('p'));
		expect(byId('p').hasAttribute('title')).toBe(false);
		over(byId('c'), byId('u'));
		expect(byId('p').getAttribute('title')).toBe('Parent');
		expect(byId('c').hasAttribute('title')).toBe(false);
		vi.advanceTimersByTime(TOOLTIP_DELAY_DURATION);
		expect(tip()?.textContent).toBe('Child');
	});

	it('follows a title the page changes while hovered', async () => {
		over(byId('a'));
		vi.advanceTimersByTime(TOOLTIP_DELAY_DURATION);
		byId('a').setAttribute('title', 'Reloading');
		await vi.waitFor(() => expect(tip()?.textContent).toBe('Reloading'));
		expect(byId('a').hasAttribute('title')).toBe(false);
		uninstall();
		expect(byId('a').getAttribute('title')).toBe('Reloading');
		uninstall = () => {};
	});

	it('leaves touch alone and hides on click', () => {
		byId('a').dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
		expect(byId('a').getAttribute('title')).toBe('Reload');
		over(byId('a'));
		vi.advanceTimersByTime(TOOLTIP_DELAY_DURATION);
		byId('a').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
		expect(tip()).toBeNull();
	});

	it('never shows a frame title (the artifact viewer names its frame for screen readers)', () => {
		const frame = document.createElement('iframe');
		frame.title = 'Phoenix Game Manager';
		root.appendChild(frame);
		over(frame);
		vi.advanceTimersByTime(TOOLTIP_DELAY_DURATION);
		expect(tip()).toBeNull();
		expect(frame.getAttribute('title')).toBe('Phoenix Game Manager');
	});
});
