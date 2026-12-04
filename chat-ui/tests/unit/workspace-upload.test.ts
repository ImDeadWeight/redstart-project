import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * When an attachment is saved to the chat's workspace (utils/workspace-upload).
 *
 * Unified-files plan, Phase 0: on 2026-12-03 a PDF attached from the phone
 * was never saved, because only run_python turned uploads on and Python was
 * off. The model was offered read_document, whose description says it reads
 * attached files, and called it five times on a file that was not there.
 */

const served = new Set<string>();
vi.mock('$lib/stores/mcp.svelte', () => ({
	mcpStore: {
		hasTool: (name: string) => served.has(name),
		getNestDeferredToolNames: () => new Set<string>(),
		getNestToolNamesForCapability: () => new Set<string>()
	}
}));

const upload = vi.fn();
vi.mock('$lib/services/files.service', () => ({
	FilesService: { upload: (...a: unknown[]) => upload(...a) }
}));

const { workspaceAvailable, codeWorkspaceAvailable, uploadToWorkspace } = await import(
	'$lib/utils/workspace-upload'
);

beforeEach(() => {
	served.clear();
	upload.mockReset();
	upload.mockResolvedValue(undefined);
});

describe('workspaceAvailable', () => {
	it('is off when no tool opens a chat file', () => {
		served.add('web_search');
		expect(workspaceAvailable()).toBe(false);
	});

	it.each(['run_python', 'read_document', 'view_image'])('is on when %s is served', (tool) => {
		served.add(tool);
		expect(workspaceAvailable()).toBe(true);
	});
});

describe('codeWorkspaceAvailable', () => {
	it('needs run_python: read_document alone does not accept code-only data files', () => {
		served.add('read_document');
		expect(codeWorkspaceAvailable()).toBe(false);
		served.add('run_python');
		expect(codeWorkspaceAvailable()).toBe(true);
	});
});

describe('uploadToWorkspace with read_document but no run_python', () => {
	it('saves the file and tells the model to open it by name with read_document', async () => {
		served.add('read_document');
		const file = new File(['%PDF-1.4'], 'phone-attach-test.pdf', { type: 'application/pdf' });

		const note = await uploadToWorkspace('conv-1', [file]);

		expect(upload).toHaveBeenCalledWith('documents', 'chats/conv-1', file);
		expect(note).toContain("[Attached file saved to this chat's workspace: phone-attach-test.pdf");
		expect(note).toContain('read_document("phone-attach-test.pdf")');
		expect(note).not.toContain('run_python');
	});
});
