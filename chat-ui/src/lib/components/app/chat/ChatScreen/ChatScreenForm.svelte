<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { ChatForm } from '$lib/components/app';
	import ChatFormTwigFolder from '$lib/components/app/chat/ChatForm/ChatFormTwigFolder.svelte';
	import ChatFormProject from '$lib/components/app/chat/ChatForm/ChatFormProject.svelte';
	import ChatFormMemorySuggestions from '$lib/components/app/chat/ChatForm/ChatFormMemorySuggestions.svelte';
	import ChatFormPlan from '$lib/components/app/chat/ChatForm/ChatFormPlan.svelte';
	import ChatFormQuestion from '$lib/components/app/chat/ChatForm/ChatFormQuestion.svelte';
	import { onMount } from 'svelte';
	import { composerMayFocus } from '$lib/utils/twig';
	import { NEW_CHAT_PARAM } from '$lib/constants/routes';
	import { useDraftMessages } from '$lib/hooks/use-draft-messages.svelte';

	interface Props {
		class?: string;
		disabled?: boolean;
		initialMessage?: string;
		isLoading?: boolean;
		onFileRemove?: (fileId: string) => void;
		onFileUpload?: (files: File[]) => void;
		onSend?: (message: string, files?: ChatUploadedFile[]) => Promise<boolean>;
		onStop?: () => void;
		onSystemPromptAdd?: (draft: { message: string; files: ChatUploadedFile[] }) => void;
		uploadedFiles?: ChatUploadedFile[];
	}

	let {
		class: className,
		disabled = false,
		initialMessage = '',
		isLoading = false,
		onFileRemove,
		onFileUpload,
		onSend,
		onStop,
		onSystemPromptAdd,
		uploadedFiles = $bindable([])
	}: Props = $props();

	let chatFormRef: ChatForm | undefined = $state(undefined);
	let chatId = $derived(page.params.id as string | undefined);
	let hasLoadingAttachments = $derived(uploadedFiles.some((f) => f.isLoading));
	let message = $derived(initialMessage);
	let previousIsLoading = $derived(isLoading);
	let previousInitialMessage = $derived(initialMessage);

	const { clearDraft } = useDraftMessages({
		getChatId: () => chatId,
		getMessage: () => message,
		getFiles: () => uploadedFiles,
		setMessage: (m) => (message = m),
		setFiles: (f) => (uploadedFiles = f),
		getInitialMessage: () => initialMessage
	});

	function handleFilesAdd(files: File[]) {
		onFileUpload?.(files);
	}

	async function handleSubmit() {
		if ((!message.trim() && uploadedFiles.length === 0) || disabled || hasLoadingAttachments)
			return;

		if (!chatFormRef?.checkModelSelected()) return;

		const messageToSend = message.trim();
		const filesToSend = [...uploadedFiles];

		message = '';
		uploadedFiles = [];
		clearDraft();

		chatFormRef?.resetTextareaHeight();

		const success = await onSend?.(messageToSend, filesToSend);

		if (!success) {
			message = messageToSend;
			uploadedFiles = filesToSend;
		}
	}

	function handleSystemPromptClick() {
		onSystemPromptAdd?.({ message, files: uploadedFiles });
	}

	function handleUploadedFileRemove(fileId: string) {
		onFileRemove?.(fileId);
	}

	// On Android only a New chat focuses the composer (composerMayFocus): the
	// keyboard it opens would otherwise pop up on app start and on every chat.
	onMount(() => {
		if (composerMayFocus(page.url.searchParams.has(NEW_CHAT_PARAM))) {
			setTimeout(() => chatFormRef?.focus(), 10);
		}
	});

	afterNavigate((navigation) => {
		if (
			navigation?.from != null &&
			composerMayFocus(navigation.to?.url.searchParams.has(NEW_CHAT_PARAM) ?? false)
		) {
			setTimeout(() => chatFormRef?.focus(), 10);
		}
	});

	$effect(() => {
		if (initialMessage !== previousInitialMessage) {
			message = initialMessage;
			previousInitialMessage = initialMessage;
		}
	});

	$effect(() => {
		if (previousIsLoading && !isLoading && composerMayFocus()) {
			setTimeout(() => chatFormRef?.focus(), 10);
		}

		previousIsLoading = isLoading;
	});
</script>

<div class="relative mx-auto max-w-3xl">
	<!-- What automatic memory found in this chat (projects-plan Phase 3) -->
	<ChatFormMemorySuggestions />
	<!-- The model's update_plan checklist (agent-runtime plan §4, 1.2) -->
	<ChatFormPlan />
	<!-- The question the assistant is waiting on, from this chat or its background task -->
	<ChatFormQuestion />
	<ChatForm
		bind:this={chatFormRef}
		bind:value={message}
		bind:uploadedFiles
		class={className}
		{disabled}
		{isLoading}
		showMcpPromptButton
		onFilesAdd={handleFilesAdd}
		{onStop}
		onSubmit={handleSubmit}
		onSystemPromptClick={handleSystemPromptClick}
		onUploadedFileRemove={handleUploadedFileRemove}
	/>
	<!-- The chat's project, when it is in one (projects-plan Phase 2) -->
	<ChatFormProject />
	<!-- Twig desktop: current local-files folder + change button (no-op elsewhere) -->
	<ChatFormTwigFolder />
</div>
