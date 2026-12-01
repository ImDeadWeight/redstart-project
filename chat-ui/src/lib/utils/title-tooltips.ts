/**
 * Native `title` tooltips, drawn in the app's own tooltip style.
 *
 * A `title` attribute's tooltip is drawn by the browser engine (WebView2 in
 * Twig, the browser on the web) in the SYSTEM theme: a light box on a dark app
 * whenever the OS is in light mode. The app has ~80 of them, mostly on icon
 * buttons, so instead of converting each one, this takes over all of them:
 *
 * - While the mouse is over an element with a title, the attribute is moved
 *   aside (so the engine has nothing to show) and a tooltip styled like
 *   components/ui/tooltip (bg-primary, text-xs, rounded-md) shows after the
 *   same delay. When the mouse leaves, the title goes back. Keyboard and
 *   screen-reader users never lose it: it is only away while hovered.
 * - If Svelte re-sets the title while hovered (a reactive title), the observer
 *   takes the new text and puts the tooltip in step.
 * - Mouse only. Touch never shows title tooltips anyway.
 *
 * Content inside iframes (artifacts) is its own document and keeps the
 * engine's tooltips.
 */
import { TOOLTIP_DELAY_DURATION } from '$lib/constants';

const GAP = 6;
const MARGIN = 8;

export function installTitleTooltips(): () => void {
	if (typeof document === 'undefined') return () => {};

	let target: HTMLElement | SVGElement | null = null;
	let text = '';
	let timer: ReturnType<typeof setTimeout> | null = null;
	let tip: HTMLDivElement | null = null;

	const observer = new MutationObserver(() => {
		if (!target) return;
		const next = target.getAttribute('title');
		if (next === null) return;
		// The page set a new title while it was taken: take that one instead.
		target.removeAttribute('title');
		text = next;
		if (!text.trim()) return hide();
		if (tip) {
			tip.textContent = text;
			place();
		}
	});

	function element(): HTMLDivElement {
		const el = document.createElement('div');
		el.setAttribute('role', 'tooltip');
		el.dataset.slot = 'title-tooltip';
		Object.assign(el.style, {
			position: 'fixed',
			zIndex: '2147483647',
			pointerEvents: 'none',
			maxWidth: '20rem',
			padding: '0.375rem 0.75rem',
			borderRadius: 'calc(var(--radius, 0.5rem) - 2px)',
			background: 'var(--primary)',
			color: 'var(--primary-foreground)',
			fontSize: '0.75rem',
			lineHeight: '1rem',
			whiteSpace: 'pre-line',
			overflowWrap: 'anywhere',
			textWrap: 'balance',
			left: '0px',
			top: '0px',
			visibility: 'hidden'
		} satisfies Partial<CSSStyleDeclaration>);
		return el;
	}

	function place() {
		if (!tip || !target) return;
		const r = target.getBoundingClientRect();
		const t = tip.getBoundingClientRect();
		const vw = document.documentElement.clientWidth;
		const vh = document.documentElement.clientHeight;
		// Above, like the app's tooltips; below when there is no room.
		let top = r.top - t.height - GAP;
		if (top < MARGIN) top = Math.min(r.bottom + GAP, vh - t.height - MARGIN);
		let left = r.left + r.width / 2 - t.width / 2;
		left = Math.max(MARGIN, Math.min(left, vw - t.width - MARGIN));
		tip.style.left = `${Math.round(left)}px`;
		tip.style.top = `${Math.round(Math.max(MARGIN, top))}px`;
		tip.style.visibility = 'visible';
	}

	function show() {
		timer = null;
		if (!target || !target.isConnected || !text.trim()) return;
		tip ??= element();
		tip.textContent = text;
		tip.style.visibility = 'hidden';
		document.body.appendChild(tip);
		place();
	}

	function hide() {
		if (timer) clearTimeout(timer);
		timer = null;
		tip?.remove();
	}

	/** Put the title back and forget the element. */
	function release() {
		hide();
		observer.disconnect();
		if (target && target.getAttribute('title') === null) target.setAttribute('title', text);
		target = null;
		text = '';
	}

	function onOver(e: PointerEvent) {
		if (e.pointerType !== 'mouse') return;
		const from = e.target instanceof Element ? e.target : null;
		// Not frames: an iframe's title names it for screen readers (the
		// artifact viewer's frame carries the artifact's title, already on the
		// page), and it flashed as a tooltip as the mouse crossed into it.
		const el = from?.closest<HTMLElement | SVGElement>('[title]:not(iframe, frame, object, embed)') ?? null;
		// The hovered element's own title is taken, so closest() skips it.
		// Within it, only a titled child of its own takes over, as it would
		// natively; anywhere else in it keeps its tooltip.
		if (target && from && target.contains(from) && !(el && el !== target && target.contains(el))) return;
		if (!el) {
			release();
			return;
		}
		release();
		const title = el.getAttribute('title') ?? '';
		if (!title.trim()) return;
		target = el;
		text = title;
		el.removeAttribute('title');
		observer.observe(el, { attributes: true, attributeFilter: ['title'] });
		timer = setTimeout(show, TOOLTIP_DELAY_DURATION);
	}

	function onOut(e: PointerEvent) {
		if (!target) return;
		const to = e.relatedTarget instanceof Node ? e.relatedTarget : null;
		if (to && target.contains(to)) return;
		release();
	}

	// Clicking, typing or scrolling dismisses it, as the engine's does.
	const dismiss = () => hide();

	document.addEventListener('pointerover', onOver, true);
	document.addEventListener('pointerout', onOut, true);
	document.addEventListener('pointerdown', dismiss, true);
	document.addEventListener('keydown', dismiss, true);
	window.addEventListener('scroll', dismiss, true);
	window.addEventListener('blur', release);

	return () => {
		release();
		document.removeEventListener('pointerover', onOver, true);
		document.removeEventListener('pointerout', onOut, true);
		document.removeEventListener('pointerdown', dismiss, true);
		document.removeEventListener('keydown', dismiss, true);
		window.removeEventListener('scroll', dismiss, true);
		window.removeEventListener('blur', release);
	};
}
