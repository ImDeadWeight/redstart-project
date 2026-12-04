import { CONFIG_LOCALSTORAGE_KEY } from '$lib/constants/storage';
import { SETTINGS_KEYS } from '$lib/constants/settings-keys';
import { inTwig } from './twig';

/**
 * Returns the user-configured server base URL when running inside Redstart Twig
 * (desktop or Android), where relative fetch paths resolve to Twig's own `twig`
 * origin rather than to Nest.
 * On plain web the function returns '' so existing relative-path behaviour is
 * preserved.
 *
 * Reads directly from localStorage to avoid a circular dependency with the
 * settings store (which itself calls services that use apiFetch).
 */
export function getServerBaseUrl(): string {
	if (!inTwig()) return '';
	try {
		const raw = localStorage.getItem(CONFIG_LOCALSTORAGE_KEY);
		const cfg = JSON.parse(raw || '{}') as Record<string, unknown>;
		const url = cfg[SETTINGS_KEYS.SERVER_URL];
		if (typeof url === 'string' && url.trim()) {
			const trimmed = url.trim().replace(/\/$/, '');
			// 0.0.0.0 is a server bind address, not a valid client destination —
			// treat it as unconfigured so auto-discovery runs on next launch.
			if (trimmed.includes('0.0.0.0')) return '';
			return trimmed;
		}
	} catch {
		// fall through
	}
	return '';
}
