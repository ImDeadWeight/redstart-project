/**
 * A message to bring into view once its chat is open: a search hit chosen in
 * the sidebar. The chat layout consumes it, switching branches first when the
 * message is not on the one the chat shows.
 */

interface Jump {
	conversationId: string;
	messageId: string;
}

class MessageJumpStore {
	pending = $state<Jump | null>(null);
	request(conversationId: string, messageId: string) {
		this.pending = { conversationId, messageId };
	}

	take(conversationId: string): Jump | null {
		const j = this.pending;
		if (!j || j.conversationId !== conversationId) return null;
		this.pending = null;
		return j;
	}
}

export const messageJumpStore = new MessageJumpStore();
