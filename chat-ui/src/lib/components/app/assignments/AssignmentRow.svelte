<script lang="ts">
	/**
	 * One task in a list (tasks plan Phase 1): the title and what it is about —
	 * project, who has it, when it is due — with Complete (Reopen once done)
	 * and Delete beside it. The rest of the row opens the editor. Nest's `can`
	 * decides which buttons show. Delete is answered with Undo rather than a
	 * question first: a deleted task can be restored for 30 days.
	 */
	import {
		CalendarDays,
		FolderKanban,
		User,
		Users,
		AlertTriangle,
		MessageSquare,
		Bot,
		Check,
		RotateCcw,
		Trash2
	} from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { authStore } from '$lib/stores/auth.svelte';
	import { assignmentsStore } from '$lib/stores/assignments.svelte';
	import {
		AssignmentService,
		isOverdue,
		localToday,
		statusLabel,
		type Assignment
	} from '$lib/services/assignment.service';

	interface Props {
		task: Assignment;
		/** Hide the project name (the list is already one project's). */
		hideProject?: boolean;
		/** Hide who has it when it is the viewer (a list of their own tasks). */
		hideOwnAssignee?: boolean;
		/** Hide the status word (the list is already grouped by status). */
		hideStatus?: boolean;
		/** Came to the viewer since they last looked (My tasks, Phase 3). */
		isNew?: boolean;
		onOpen: (task: Assignment) => void;
		onToggleDone: (task: Assignment, done: boolean) => void;
	}

	let {
		task,
		hideProject = false,
		hideOwnAssignee = false,
		hideStatus = false,
		isNew = false,
		onOpen,
		onToggleDone
	}: Props = $props();

	const isMe = $derived(
		task.assignee?.type === 'account' && !!authStore.user && task.assignee.id === authStore.user.id
	);

	const done = $derived(task.status === 'done');
	const overdue = $derived(isOverdue(task));
	// A row in "Recently deleted" offers neither: the editor restores it.
	const deleted = $derived(!!task.deletedAt);
	let busy = $state(false);

	async function remove() {
		busy = true;
		try {
			await AssignmentService.remove(task.id);
			assignmentsStore.changed();
			const { id, title } = task;
			toast.success(`Deleted "${title}"`, {
				action: {
					label: 'Undo',
					onClick: async () => {
						try {
							await AssignmentService.restore(id);
							assignmentsStore.changed();
						} catch (e) {
							toast.error(e instanceof Error ? e.message : 'Could not restore the task');
						}
					}
				}
			});
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not delete the task');
		} finally {
			busy = false;
		}
	}

	function formatDue(date: string): string {
		const today = localToday();
		if (date === today) return 'Today';
		const [y, m, d] = date.split('-').map(Number);
		const when = new Date(y, m - 1, d);
		const sameYear = y === new Date().getFullYear();
		return when.toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
			...(sameYear ? {} : { year: 'numeric' })
		});
	}
</script>

<li class="group flex items-start gap-3 px-3 py-2 text-sm hover:bg-accent/50">
	<button class="min-w-0 flex-1 text-left" onclick={() => onOpen(task)}>
		<div class="flex items-center gap-2">
			<span class="truncate {done ? 'text-muted-foreground line-through' : ''}">{task.title}</span>
			{#if isNew && !done}
				<span
					class="shrink-0 rounded-full bg-primary/15 px-1.5 text-[10px] font-medium text-primary"
					>New</span
				>
			{/if}
		</div>
		<div class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
			{#if !hideStatus && (task.status === 'in_progress' || task.status === 'blocked')}
				<span class={task.status === 'blocked' ? 'text-destructive' : ''}
					>{statusLabel(task.status)}</span
				>
			{/if}
			{#if !hideProject && task.projectName}
				<span class="flex items-center gap-1"
					><FolderKanban class="h-3 w-3" />{task.projectName}</span
				>
			{/if}
			{#if task.assignee && !(isMe && hideOwnAssignee && !task.assigneeLeft)}
				<span class="flex items-center gap-1">
					{#if task.assignee.type === 'agent'}<Bot
							class="h-3 w-3"
						/>{:else if task.assignee.type === 'group'}<Users class="h-3 w-3" />{:else}<User
							class="h-3 w-3"
						/>{/if}
					{isMe ? 'you' : (task.assigneeName ?? 'someone')}
					{#if task.assigneeLeft}
						<span class="flex items-center gap-0.5 text-amber-600 dark:text-amber-400"
							><AlertTriangle class="h-3 w-3" /> left the project</span
						>
					{/if}
				</span>
			{:else if task.formerAssignee}
				<span>Unassigned (was {task.formerAssignee.name ?? 'removed'})</span>
			{/if}
			{#if task.dueDate}
				<span class="flex items-center gap-1 {overdue ? 'font-medium text-destructive' : ''}">
					<CalendarDays class="h-3 w-3" />{formatDue(task.dueDate)}
				</span>
			{/if}
			{#if task.commentCount}
				<span class="flex items-center gap-1" title="{task.commentCount} comments"
					><MessageSquare class="h-3 w-3" />{task.commentCount}</span
				>
			{/if}
		</div>
	</button>
	{#if !deleted && (task.can.status || task.can.delete)}
		<div class="flex shrink-0 items-center gap-1">
			{#if task.can.status}
				<button
					type="button"
					class="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs hover:bg-accent {done
						? 'text-muted-foreground'
						: ''}"
					onclick={() => onToggleDone(task, !done)}
					aria-label={done ? `Reopen "${task.title}"` : `Complete "${task.title}"`}
				>
					{#if done}<RotateCcw class="h-3 w-3" /> Reopen{:else}<Check class="h-3 w-3" /> Complete{/if}
				</button>
			{/if}
			{#if task.can.delete}
				<button
					type="button"
					class="rounded-md p-1 text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent hover:text-destructive focus-visible:opacity-100 disabled:opacity-50 max-md:opacity-100"
					onclick={remove}
					disabled={busy}
					aria-label={`Delete "${task.title}"`}
					title="Delete"
				>
					<Trash2 class="h-3.5 w-3.5" />
				</button>
			{/if}
		</div>
	{/if}
</li>
