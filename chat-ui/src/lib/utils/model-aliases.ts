/**
 * The aliases worth showing for a model. Upstream llama-server (bundled since
 * Nest's llama.cpp switch) lists the path it loaded the model from as the
 * model's one alias, and a single alias wins over the parsed name in the
 * model chip. That drew `E:/Redstart/Models/…` squeezed down to "E", and put
 * the machine's own folders on screen. A path, or the id repeated, is not a
 * name: drop it, and the chip falls back to the parsed model name.
 */
export function meaningfulAliases(aliases: readonly string[] | undefined, ...ids: (string | undefined)[]): string[] {
	if (!aliases?.length) return [];
	const own = new Set(ids.filter((id): id is string => typeof id === 'string'));
	return aliases.filter(
		(alias) =>
			typeof alias === 'string' &&
			alias.trim() !== '' &&
			!own.has(alias) &&
			!/[\\/]/.test(alias) &&
			!/^[A-Za-z]:/.test(alias) &&
			!/\.gguf$/i.test(alias)
	);
}
