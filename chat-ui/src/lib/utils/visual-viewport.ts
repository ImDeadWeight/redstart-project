/**
 * Keep the app shell the height of what the person can actually see.
 *
 * On a phone, the on-screen keyboard covers the bottom of the page. Android
 * Chrome and Firefox shrink the page for it because app.html's viewport meta
 * asks them to (`interactive-widget=resizes-content`). iOS Safari ignores
 * that, and `100dvh` there stays the full screen height, so the composer at
 * the bottom of the chat ends up behind the keyboard.
 *
 * `window.visualViewport` reports the visible area on every current browser.
 * This writes its height to `--app-height` on <html>, which `.app-shell`
 * (app.css) uses in place of `100dvh`. A pinch zoom shrinks the visual
 * viewport too, so the height is scaled back (height x scale): only the
 * keyboard, not zooming, makes the shell shorter.
 *
 * With the shell exactly as tall as the visible area there is nothing to
 * scroll, but iOS still nudges the page up when an input near the bottom is
 * focused. That offset is put back to 0 so the top of the app is not cut off.
 *
 * Returns a function that stops listening. Does nothing without
 * visualViewport (old browsers keep `100dvh`).
 */
export function trackVisualViewport(win: Window = window): () => void {
	const vv = win.visualViewport;
	if (!vv) return () => {};
	const root = win.document.documentElement;

	let frame = 0;
	const update = () => {
		frame = 0;
		const height = Math.round(vv.height * (vv.scale || 1));
		if (height > 0) root.style.setProperty('--app-height', `${height}px`);
		// Only when not zoomed: a zoomed page is meant to pan.
		if ((vv.scale || 1) <= 1.01 && win.scrollY !== 0) win.scrollTo(0, 0);
	};
	const schedule = () => {
		if (!frame) frame = win.requestAnimationFrame(update);
	};

	update();
	vv.addEventListener('resize', schedule);
	vv.addEventListener('scroll', schedule);
	return () => {
		if (frame) win.cancelAnimationFrame(frame);
		vv.removeEventListener('resize', schedule);
		vv.removeEventListener('scroll', schedule);
		root.style.removeProperty('--app-height');
	};
}
