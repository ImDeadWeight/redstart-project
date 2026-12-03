import { describe, it, expect } from 'vitest';
import { parseToolResultWithImages } from '$lib/utils/agentic';
import {
	formatNotebookLine,
	parseNotebookLines
} from '../../../shared/agent-core/notebook-lines.mjs';

// A notebook write's last result line becomes the chip with Undo
// (agent-memory plan N6). Server side it is built by daemon/notebook-tool.mjs
// with shared/agent-core/notebook-lines.mjs and pinned by
// scripts/test-notebook.mjs; this checks the transcript's own regex agrees.

const PROJECT = '9a8b7c6d-1111-2222-3333-444455556666';

function notebookOf(line: string) {
	return parseToolResultWithImages(line)[0].notebook;
}

describe('the [notebook: …] line', () => {
	it('parses a created page and an edit, as the shared helper writes them', () => {
		expect(notebookOf(formatNotebookLine(PROJECT, 'decisions', null))).toEqual({
			projectId: PROJECT,
			page: 'decisions',
			undo: 'new'
		});
		const edit = formatNotebookLine(PROJECT, 'status', '1796274467750-2-assistant-web');
		expect(notebookOf(edit)).toEqual({
			projectId: PROJECT,
			page: 'status',
			undo: '1796274467750-2-assistant-web'
		});
		expect(parseNotebookLines(edit)[0]).toEqual(notebookOf(edit));
	});

	it('ignores anything else shaped like it', () => {
		for (const bad of [
			`[notebook: ${PROJECT} ../etc new]`,
			`[notebook: ${PROJECT} Status new]`,
			`[notebook: ${PROJECT} status 12]`,
			`[notebook: ${PROJECT} status new] trailing`,
			` [notebook: ${PROJECT} status new]`
		]) {
			expect(notebookOf(bad)).toBeUndefined();
		}
	});
});
