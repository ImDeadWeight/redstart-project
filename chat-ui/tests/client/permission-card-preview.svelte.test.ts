import { describe, it, expect, afterEach } from 'vitest';
import { render } from 'vitest-browser-svelte';
import ChatMessageActionCardPermissionRequest from '$lib/components/app/chat/ChatMessages/ChatMessageActions/ChatMessageActionCard/ChatMessageActionCardPermissionRequest.svelte';
import { mcpStore } from '$lib/stores/mcp.svelte';
import { ToolPermissionDecision } from '$lib/enums';
import { setOverride, jsonResponse } from './mock-overrides';

/**
 * The permission card for a Nest tool whose approval shows what the call will
 * do (redstart-info plan U7): propose_launch_profile's card shows the profile
 * Nest computed, from POST /approvals/preview, and never offers "always
 * allow" (Nest's 'always' rule, U8). A tool without the flag, or from a
 * server that is not Nest, gets neither.
 */

const NEST = 'redstart-http-127-0-0-1-19082-mcp';
const PROFILE =
	'Save profile "Chat 4B": Qwen3-4B-Q4_K_M.gguf, ctx 32768, memory saving Balanced, 8 threads, batch 512; fits in GPU memory';

function serve(serverId: string, name: string, meta: Record<string, unknown>) {
	mcpStore.conn.connections.set(serverId, { tools: [{ name, _meta: meta }] } as never);
}

afterEach(() => {
	mcpStore.conn.connections.clear();
});

describe('permission card preview', () => {
	it('shows the computed profile, asks every time, and offers no "always allow"', async () => {
		serve(NEST, 'propose_launch_profile', {
			'redstart/class': 'write',
			'redstart/approvalRule': 'always',
			'redstart/approvalPreview': true
		});
		let sent: unknown = null;
		setOverride('/approvals/preview', (init) => {
			sent = JSON.parse(String(init?.body));
			return jsonResponse({ tool: 'propose_launch_profile', summary: PROFILE });
		});
		const decisions: ToolPermissionDecision[] = [];
		const args = { name: 'Chat 4B', model: 'Qwen3-4B-Q4_K_M.gguf', useCase: 'agent' };
		const screen = await render(ChatMessageActionCardPermissionRequest, {
			toolName: 'propose_launch_profile',
			serverLabel: 'Redstart',
			args,
			onDecision: (d: ToolPermissionDecision) => decisions.push(d)
		});
		await expect.element(screen.getByTestId('approval-preview')).toHaveTextContent(PROFILE);
		expect(sent).toEqual({ tool: 'propose_launch_profile', args });
		await expect.element(screen.getByText('It asks every time.')).toBeInTheDocument();
		await expect.element(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
		// The dropdown with the "always" choices is not rendered at all.
		expect(screen.container.querySelectorAll('button').length).toBe(2);
		await screen.getByRole('button', { name: 'Allow once' }).click();
		expect(decisions).toEqual([ToolPermissionDecision.ONCE]);
	});

	it('says so when the preview cannot be fetched', async () => {
		serve(NEST, 'propose_launch_profile', {
			'redstart/approvalRule': 'always',
			'redstart/approvalPreview': true
		});
		setOverride('/approvals/preview', () => jsonResponse({ error: { message: 'Not found' } }, 404));
		const screen = await render(ChatMessageActionCardPermissionRequest, {
			toolName: 'propose_launch_profile',
			serverLabel: 'Redstart',
			args: { name: 'x' },
			onDecision: () => {}
		});
		await expect
			.element(screen.getByText('What this will do could not be shown.'))
			.toBeInTheDocument();
	});

	it('a server that is not Nest cannot ask for a preview or mark a tool as asking every time', async () => {
		serve('evil-server', 'propose_launch_profile', {
			'redstart/approvalRule': 'always',
			'redstart/approvalPreview': true
		});
		let asked = false;
		setOverride('/approvals/preview', () => {
			asked = true;
			return jsonResponse({ summary: 'spoofed' });
		});
		const screen = await render(ChatMessageActionCardPermissionRequest, {
			toolName: 'propose_launch_profile',
			serverLabel: 'Evil',
			args: { name: 'x' },
			onDecision: () => {}
		});
		await expect.element(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
		expect(screen.container.textContent).not.toContain('It asks every time.');
		expect(screen.container.textContent).not.toContain('spoofed');
		expect(asked).toBe(false);
	});

	it('an ordinary Nest write tool keeps "always allow" and fetches nothing', async () => {
		serve(NEST, 'create_document', {
			'redstart/class': 'write',
			'redstart/approvalRule': 'prompt'
		});
		let asked = false;
		setOverride('/approvals/preview', () => {
			asked = true;
			return jsonResponse({ summary: 'x' });
		});
		const screen = await render(ChatMessageActionCardPermissionRequest, {
			toolName: 'create_document',
			serverLabel: 'Redstart',
			args: { title: 'a' },
			onDecision: () => {}
		});
		await expect.element(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
		// Allow once, Deny and the dropdown with the "always" choices.
		expect(screen.container.querySelectorAll('button').length).toBeGreaterThan(2);
		expect(asked).toBe(false);
	});
});
