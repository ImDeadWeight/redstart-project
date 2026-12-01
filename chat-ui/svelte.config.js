import { mdsvex } from 'mdsvex';
import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

// Nest and Twig both stage chat-ui/dist into their installers.
const outDir = './dist';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	// Consult https://svelte.dev/docs/kit/integrations
	// for more information about preprocessors
	preprocess: [vitePreprocess(), mdsvex()],

	kit: {
		paths: {
			relative: true
		},
		// One version per build. SvelteKit names the page's startup global
		// after it (`__sveltekit_<hash of version.name>`), and its default is
		// Date.now() taken each time the config is validated. withPwa's extra
		// build pass validated it again, so index.html and the bundle could
		// name different globals, and the app died on start with
		// "Cannot read properties of undefined (reading 'data')": a black
		// window (found 2026-11-30). The env var holds one value for this
		// process and any build it spawns.
		version: {
			name: (process.env.CHAT_UI_BUILD_VERSION ??= Date.now().toString())
		},
		router: { type: 'hash' },
		adapter: adapter({
			pages: outDir,
			assets: outDir,
			fallback: 'index.html',
			precompress: false,
			strict: true
		}),
		output: {
			bundleStrategy: 'single'
		},
		alias: {
			$styles: 'src/styles'
		}
	},

	extensions: ['.svelte', '.svx']
};

export default config;
