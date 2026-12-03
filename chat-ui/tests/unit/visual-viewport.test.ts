import { describe, it, expect } from 'vitest';
import { trackVisualViewport } from '$lib/utils/visual-viewport';

/**
 * The app shell follows the visible viewport, so the on-screen keyboard pushes
 * the composer up instead of covering it (iOS Safari keeps 100dvh at the full
 * screen height). A fake window stands in for a phone.
 */

function fakeWindow({ height = 800, scale = 1 } = {}) {
	const listeners = new Map<string, Set<() => void>>();
	const props = new Map<string, string>();
	const vv = {
		height,
		scale,
		addEventListener: (t: string, fn: () => void) => {
			if (!listeners.has(t)) listeners.set(t, new Set());
			listeners.get(t)!.add(fn);
		},
		removeEventListener: (t: string, fn: () => void) => listeners.get(t)?.delete(fn)
	};
	const win = {
		visualViewport: vv,
		scrollY: 0,
		scrolledTo: null as null | [number, number],
		scrollTo(x: number, y: number) {
			this.scrolledTo = [x, y];
			this.scrollY = y;
		},
		requestAnimationFrame: (fn: () => void) => {
			fn();
			return 0;
		},
		cancelAnimationFrame: () => {},
		document: {
			documentElement: {
				style: {
					setProperty: (k: string, v: string) => props.set(k, v),
					removeProperty: (k: string) => props.delete(k)
				}
			}
		}
	};
	const fire = (t: string) => listeners.get(t)?.forEach((fn) => fn());
	return { win, vv, props, fire, listeners };
}

describe('trackVisualViewport', () => {
	it('sets --app-height to the visible height, and follows the keyboard', () => {
		const { win, vv, props, fire } = fakeWindow({ height: 800 });
		trackVisualViewport(win as unknown as Window);
		expect(props.get('--app-height')).toBe('800px');
		vv.height = 460; // the keyboard opens
		fire('resize');
		expect(props.get('--app-height')).toBe('460px');
		vv.height = 800; // and closes
		fire('resize');
		expect(props.get('--app-height')).toBe('800px');
	});

	it('a pinch zoom does not shrink the shell', () => {
		const { win, vv, props, fire } = fakeWindow({ height: 800 });
		trackVisualViewport(win as unknown as Window);
		vv.scale = 2;
		vv.height = 400;
		fire('resize');
		expect(props.get('--app-height')).toBe('800px');
	});

	it('puts back the scroll iOS adds when an input near the bottom is focused', () => {
		const { win, fire } = fakeWindow();
		trackVisualViewport(win as unknown as Window);
		win.scrollY = 300;
		fire('scroll');
		expect(win.scrolledTo).toEqual([0, 0]);
	});

	it('leaves a zoomed page free to pan', () => {
		const { win, vv, fire } = fakeWindow();
		trackVisualViewport(win as unknown as Window);
		vv.scale = 2;
		win.scrollY = 300;
		win.scrolledTo = null;
		fire('scroll');
		expect(win.scrolledTo).toBeNull();
	});

	it('stopping removes the listeners and the variable', () => {
		const { win, props, listeners } = fakeWindow();
		const stop = trackVisualViewport(win as unknown as Window);
		stop();
		expect(props.has('--app-height')).toBe(false);
		expect([...listeners.values()].every((s) => s.size === 0)).toBe(true);
	});

	it('without visualViewport it does nothing', () => {
		const stop = trackVisualViewport({} as unknown as Window);
		expect(typeof stop).toBe('function');
		stop();
	});
});
