/**
 * The workspace pane: the docked, tabbed pane to the right of the chat.
 *
 * It grew out of the artifact panel, which was the only thing that could sit
 * beside a conversation. The pane holds tabs instead, so other views of the
 * same chat have somewhere to live:
 *
 * - `artifact`: the artifact open for this chat (artifact-panel store). The tab
 *   exists only while one is open; closing it closes the artifact, so the
 *   chat stops telling the model the person is looking at it.
 * - `branches`: every branch of the conversation as a tree, to jump between.
 * - `sources`: the passages knowledge search found for this chat, which the
 *   reply's [n] citation chips point at.
 * - `files`: this chat's workspace (attachments, run_python output, made
 *   documents and pictures).
 * - `side`: a side chat, a separate conversation for a quick question that
 *   should not land in this one.
 * - `notebook`: the notebook of the chat's project, when it is in one.
 *
 * Whether the pane is open, its tab and its width are a layout preference of
 * this device, kept in localStorage, not per conversation.
 */

import { browser } from '$app/environment';
import { persisted } from './persisted.svelte';

export type WorkspacePaneTab = 'artifact' | 'sources' | 'files' | 'branches' | 'side' | 'notebook';

/** A citation chip someone chose: the Sources tab scrolls to it. */
export interface FocusedSource {
	conversationId: string;
	/** The reply's first assistant message (utils/citations ReplySources). */
	messageId: string;
	n: number;
	/** Bumped each time, so choosing the same chip again scrolls again. */
	seq: number;
}

/** Pixels. The chat keeps at least CHAT_MIN_WIDTH beside the pane. */
export const PANE_MIN_WIDTH = 320;
export const PANE_MAX_WIDTH = 1100;
export const PANE_DEFAULT_WIDTH = 520;
export const CHAT_MIN_WIDTH = 420;

const openPref = persisted<boolean>('redstart.pane.open', false);
const tabPref = persisted<WorkspacePaneTab>('redstart.pane.tab', 'branches');
const widthPref = persisted<number>('redstart.pane.width', PANE_DEFAULT_WIDTH);

export function clampPaneWidth(px: number, viewport = browser ? window.innerWidth : 1600): number {
	const max = Math.max(PANE_MIN_WIDTH, Math.min(PANE_MAX_WIDTH, viewport - CHAT_MIN_WIDTH));
	return Math.round(Math.min(max, Math.max(PANE_MIN_WIDTH, px)));
}

class WorkspacePaneStore {
	isOpen = $state(openPref.value);
	tab = $state<WorkspacePaneTab>(tabPref.value);
	width = $state(widthPref.value);
	isResizing = $state(false);
	focusedSource = $state<FocusedSource | null>(null);
	private focusSeq = 0;

	show(tab?: WorkspacePaneTab) {
		if (tab) this.setTab(tab);
		this.isOpen = true;
		openPref.value = true;
	}

	close() {
		this.isOpen = false;
		openPref.value = false;
	}

	toggle() {
		if (this.isOpen) this.close();
		else this.show();
	}

	setTab(tab: WorkspacePaneTab) {
		this.tab = tab;
		tabPref.value = tab;
	}

	/** Live while dragging; `commit` stores it. */
	setWidth(px: number, commit = true) {
		this.width = clampPaneWidth(px);
		if (commit) widthPref.value = this.width;
	}

	/** A citation chip was chosen: open Sources on that passage. */
	focusSource(conversationId: string, messageId: string, n: number) {
		this.focusedSource = { conversationId, messageId, n, seq: ++this.focusSeq };
		this.show('sources');
	}

	resetWidth() {
		this.setWidth(PANE_DEFAULT_WIDTH);
	}
}

export const workspacePaneStore = new WorkspacePaneStore();
