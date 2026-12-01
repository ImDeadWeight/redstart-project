import { describe, expect, it } from 'vitest';
import { meaningfulAliases } from '$lib/utils/model-aliases';

describe('meaningfulAliases', () => {
	it('drops the path upstream llama-server reports as the alias', () => {
		const id = 'E:/Redstart/Models/Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf';
		expect(meaningfulAliases([id], id)).toEqual([]);
		expect(meaningfulAliases(['C:\\Users\\someone\\Models\\model.gguf'], 'other')).toEqual([]);
		expect(meaningfulAliases(['/home/someone/models/model.gguf'], 'other')).toEqual([]);
		expect(meaningfulAliases(['model-q4.gguf'], 'other')).toEqual([]);
	});

	it('keeps a real alias', () => {
		expect(meaningfulAliases(['qwen-office'], 'E:/Models/q.gguf')).toEqual(['qwen-office']);
		expect(meaningfulAliases(['gpt-oss-20b', 'E:/Models/gpt-oss.gguf'], 'x')).toEqual(['gpt-oss-20b']);
	});

	it('drops blanks and the id repeated, and copes with nothing', () => {
		expect(meaningfulAliases(['', '  ', 'same'], 'same')).toEqual([]);
		expect(meaningfulAliases(undefined, 'x')).toEqual([]);
		expect(meaningfulAliases([], 'x')).toEqual([]);
	});
});
