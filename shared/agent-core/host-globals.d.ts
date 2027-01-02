/**
 * The globals the loop core may use: the ones every host has (a browser,
 * Node, the daemon). redstart-nest/tsconfig.agent-core.json loads no DOM and
 * no Node types, so anything else the core reaches for is a type error there.
 * Widen this list only with a global all three hosts provide.
 *
 * Nothing imports this file; only the Nest-side typecheck includes it, so it
 * never meets chat-ui's DOM declarations.
 */

declare function setTimeout(handler: () => void, timeout?: number): unknown;

/** image-tokens.mjs reads a picture's size from its data URL. */
declare function atob(data: string): string;

declare const performance: { now(): number };

interface AbortSignal {
	readonly aborted: boolean;
	addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}

/** The loop gives each watched turn its own signal (loop.mjs watchedStream). */
declare class AbortController {
	readonly signal: AbortSignal;
	abort(): void;
}

declare class DOMException extends Error {}

declare class URLSearchParams {
	constructor(init?: string);
	get(name: string): string | null;
}

declare class TextDecoder {
	decode(input?: unknown, options?: { stream?: boolean }): string;
}

/** The slice of fetch's Response that chat-stream.mjs reads. */
interface Response {
	readonly ok: boolean;
	readonly status: number;
	text(): Promise<string>;
	readonly body: {
		getReader(): {
			read(): Promise<{ done: boolean; value?: unknown }>;
			releaseLock(): void;
		};
	} | null;
}
