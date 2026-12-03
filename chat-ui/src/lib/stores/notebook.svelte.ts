/**
 * The project notebook's change counter (agent-memory plan Phase 5): goes up
 * after every change made in this app (an Undo on a chat's notebook chip, a
 * page saved on the project page) and after every assistant write seen in a
 * tool result, so an open project page reloads its list. The pages themselves
 * are always fetched from Nest.
 */
class NotebookStore {
	version = $state(0);

	changed(): void {
		this.version++;
	}
}

export const notebookStore = new NotebookStore();
