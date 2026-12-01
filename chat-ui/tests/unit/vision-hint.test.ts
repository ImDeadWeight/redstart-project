import { describe, it, expect } from 'vitest';
import { visionUnavailableText } from '$lib/utils/vision-hint';
import { filterFilesByModalities } from '$lib/utils/modality-file-validation';

// 2026-11-30: the owner had two models that can see, loaded without their
// vision projectors, and the chat said only "Images require a vision-capable
// model". It now says how to fix it, to the person who can.
describe('an image the loaded model cannot read', () => {
	it('an admin is told where to add vision; anyone else whom to ask', () => {
		expect(visionUnavailableText(true)).toMatch(/Look for vision/);
		expect(visionUnavailableText(true)).toMatch(/Model page/);
		expect(visionUnavailableText(false)).toMatch(/Ask whoever runs this Redstart server/);
	});

	it('a dropped or pasted image is refused with that reason; text still goes through', () => {
		const img = new File(['x'], 'photo.png', { type: 'image/png' });
		const txt = new File(['x'], 'notes.txt', { type: 'text/plain' });
		const reason = visionUnavailableText(true);
		const r = filterFilesByModalities([img, txt], { hasVision: false, hasAudio: false, hasVideo: false }, reason);
		expect(r.supportedFiles.map((f) => f.name)).toEqual(['notes.txt']);
		expect(r.unsupportedFiles.map((f) => f.name)).toEqual(['photo.png']);
		expect(Object.values(r.modalityReasons)).toEqual([reason]);
	});

	it('with vision, images go through', () => {
		const img = new File(['x'], 'photo.png', { type: 'image/png' });
		const r = filterFilesByModalities([img], { hasVision: true, hasAudio: false, hasVideo: false }, 'unused');
		expect(r.supportedFiles).toHaveLength(1);
	});
});
