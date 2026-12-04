import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * When an attachment is saved to the chat's workspace (utils/workspace-upload).
 *
 * Unified-files plan, Phase 0: on 2026-12-03 a PDF attached from the phone
 * was never saved, because only run_python turned uploads on and Python was
 * off. The model was offered read_document (now read_file), whose description says it reads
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

const { workspaceAvailable, acceptsWorkspaceOnlyFile, uploadToWorkspace } = await import(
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

	it.each(['run_python', 'read_file', 'view_image'])('is on when %s is served', (tool) => {
		served.add(tool);
		expect(workspaceAvailable()).toBe(true);
	});
});

describe('acceptsWorkspaceOnlyFile', () => {
	it('takes an .xlsx when read_file alone is served (it reads workbooks)', () => {
		served.add('read_file');
		expect(acceptsWorkspaceOnlyFile('Budget.XLSX')).toBe(true);
	});

	it('needs run_python for the data files only code reads', () => {
		served.add('read_file');
		expect(acceptsWorkspaceOnlyFile('table.parquet')).toBe(false);
		served.add('run_python');
		expect(acceptsWorkspaceOnlyFile('table.parquet')).toBe(true);
	});

	it('takes nothing with no tool that opens a chat file', () => {
		expect(acceptsWorkspaceOnlyFile('budget.xlsx')).toBe(false);
	});

	it('is false for a file that is not workspace-only', () => {
		served.add('run_python');
		expect(acceptsWorkspaceOnlyFile('notes.txt')).toBe(false);
	});
});

describe('uploadToWorkspace with read_file but no run_python', () => {
	it('saves the file and tells the model to open it by name with read_file', async () => {
		served.add('read_file');
		const file = new File(['%PDF-1.4'], 'phone-attach-test.pdf', { type: 'application/pdf' });

		const note = await uploadToWorkspace('conv-1', [file]);

		expect(upload).toHaveBeenCalledWith('documents', 'chats/conv-1', file);
		expect(note).toContain("[Attached file saved to this chat's workspace: phone-attach-test.pdf");
		expect(note).toContain('read_file("phone-attach-test.pdf")');
		expect(note).not.toContain('run_python');
	});
});
