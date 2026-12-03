import { apiFetch } from '$lib/utils';

/**
 * Client for a project's notebook (agent-memory plan Phase 5), served by
 * Nest's /projects/:id/notebook routes: pages of notes kept for the project,
 * Markdown files in its folder. People read, write, delete and restore here;
 * the assistant only reads and writes through its notebook tools, and never
 * sees the history.
 *
 * The server decides access as for the project: 404 for one the caller may
 * not read, 403 for a viewer's write.
 */

export interface NotebookPage {
	name: string;
	summary?: string;
	text?: string;
	chars?: number;
	updatedAt: number;
	/** Who wrote the text on disk now. A person's edit in the file explorer makes it 'user'. */
	by: 'user' | 'assistant';
	/** Written by the assistant and not changed by a person since. */
	unconfirmed: boolean;
	/** Written by the assistant in a chat that had read the web. */
	fromWebTurn: boolean;
}

export interface NotebookVersion {
	id: string;
	at: number;
	by: 'user' | 'assistant';
	fromWebTurn: boolean;
	chars: number;
}

export interface NotebookList {
	pages: NotebookPage[];
	/** Whether the assistant has the notebook in this profile. */
	enabled: boolean;
	canWrite: boolean;
	limits: { maxPageChars: number; maxPages: number; maxVersions: number };
}

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/notebook`;
const pagePath = (projectId: string, page: string) =>
	`${base(projectId)}/${encodeURIComponent(page)}`;

/** A typed name as a page name, the way the server stores it (notebook-storage normalizePageName). */
export function pageNameFrom(input: string): string {
	return input
		.trim()
		.replace(/\.md$/i, '')
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48)
		.replace(/-+$/g, '');
}

export class NotebookService {
	static async list(projectId: string): Promise<NotebookList> {
		const list = await apiFetch<NotebookList>(base(projectId));
		// A server without the notebook routes may answer with something else
		// (an older Nest's project object, say): treat it as no notebook.
		if (!list || !Array.isArray(list.pages)) throw new Error('This Nest has no notebook');
		return list;
	}

	static read(projectId: string, page: string): Promise<NotebookPage & { text: string }> {
		return apiFetch(pagePath(projectId, page));
	}

	static save(
		projectId: string,
		page: string,
		text: string
	): Promise<{ page: NotebookPage; previous: string | null }> {
		return apiFetch(pagePath(projectId, page), { method: 'PUT', body: JSON.stringify({ text }) });
	}

	static remove(projectId: string, page: string): Promise<{ deleted: true; previous: string }> {
		return apiFetch(pagePath(projectId, page), { method: 'DELETE' });
	}

	static async history(projectId: string, page: string): Promise<NotebookVersion[]> {
		return (await apiFetch<{ versions: NotebookVersion[] }>(`${pagePath(projectId, page)}/history`))
			.versions;
	}

	static version(
		projectId: string,
		page: string,
		id: string
	): Promise<NotebookVersion & { text: string }> {
		return apiFetch(`${pagePath(projectId, page)}/history/${encodeURIComponent(id)}`);
	}

	static restore(
		projectId: string,
		page: string,
		version: string
	): Promise<{ page: NotebookPage; previous: string | null }> {
		return apiFetch(`${pagePath(projectId, page)}/restore`, {
			method: 'POST',
			body: JSON.stringify({ version })
		});
	}

	/**
	 * Undo one of the assistant's writes (the chat's chip, agent-memory N6):
	 * `undo` is the history version from the tool's `[notebook: …]` line, or
	 * 'new' when the write created the page, which undo deletes.
	 */
	static async undo(projectId: string, page: string, undo: string): Promise<void> {
		if (undo === 'new') await NotebookService.remove(projectId, page);
		else await NotebookService.restore(projectId, page, undo);
	}
}
