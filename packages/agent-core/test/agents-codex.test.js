// Codex sessions, from hook payloads recorded with Codex 0.165 (paths shortened).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../src/agents.js';

const common = {
	session_id: '01a180e0-ec32-7dc2-a3d1-f0494c08ed5d',
	transcript_path: '/Users/me/.codex/sessions/2026/10/28/rollout-2026-10-28T11-59-46-01a180e0.jsonl',
	cwd: '/Users/me/project',
	model: 'gpt-5.6-luna',
	permission_mode: 'default',
};
const turn = { turn_id: '01a180e1-1983-71a3-91e8-36fce13ff043' };
const ev = {
	start: { ...common, hook_event_name: 'SessionStart', source: 'startup' },
	prompt: { ...common, ...turn, hook_event_name: 'UserPromptSubmit', prompt: 'Run the shell command touch spike.txt' },
	pre: { ...common, ...turn, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'touch spike.txt' }, tool_use_id: 'exec-d76a6a2e' },
	permission: {
		...common,
		...turn,
		hook_event_name: 'PermissionRequest',
		tool_name: 'Bash',
		tool_input: { command: 'touch spike.txt', description: 'May I create spike.txt in the requested folder?' },
	},
	post: { ...common, ...turn, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'touch spike.txt' }, tool_response: '', tool_use_id: 'exec-d76a6a2e' },
	stop: { ...common, ...turn, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: null },
};

function hub(opts) {
	return new AgentHub({ transcript: async () => [], ...opts });
}

const opened = (h) =>
	new Promise((resolve) => {
		const on = (m) => m.type === 'request' && (h.off('message', on), resolve(m.request));
		h.on('message', on);
	});

test('a Codex turn becomes a session with its timeline and capabilities', async () => {
	const h = hub();
	for (const e of [ev.start, ev.prompt, ev.pre, ev.post, ev.stop]) await h.handle(e, { agent: 'codex' });
	const s = h.session(common.session_id);
	assert.deepEqual([s.agent, s.title, s.state], ['codex', 'Run the shell command touch spike.txt', 'idle']);
	assert.deepEqual(s.capabilities, { approvals: 'presence', alwaysAllow: false, keys: ['interrupt', '/compact', '/model'] });
	assert.deepEqual(
		h.timeline(s.id).entries.map((e) => [e.kind, e.name ?? e.text ?? null]),
		[['prompt', 'Run the shell command touch spike.txt'], ['tool', 'Bash'], ['tool_result', 'Bash'], ['turn_end', null]],
	);
	assert.equal(h.timeline(s.id).entries[2].output, '');
	// Claude's stay as they were.
	await h.handle({ ...ev.start, session_id: 'c1' });
	assert.deepEqual([h.session('c1').capabilities.approvals, h.session('c1').capabilities.alwaysAllow], ['parallel', true]);
});

test('someone at the computer: the request is recorded and left to the terminal at once', async () => {
	const h = hub({ present: async () => true });
	const messages = [];
	h.on('message', (m) => messages.push(m));
	const output = await h.handle(ev.permission, { agent: 'codex' });
	assert.equal(output, null);
	assert.equal(h.requests().length, 0);
	const resolved = messages.find((m) => m.type === 'request_resolved');
	assert.deepEqual([resolved.outcome, resolved.by], ['deferred', 'agent']);
	assert.deepEqual(h.timeline(common.session_id).entries.map((e) => e.kind), ['request', 'request_resolved']);
});

test('nobody at the computer: held for the phone, answered with Codex’s decision shape', async () => {
	const h = hub({ present: async () => false });
	const request = opened(h);
	const output = h.handle(ev.permission, { agent: 'codex' });
	const r = await request;
	assert.equal(r.input.command, 'touch spike.txt');
	assert.throws(() => h.answer({ request: r.id, behavior: 'allow', suggestion: 0 }), { status: 400 });
	h.answer({ request: r.id, behavior: 'deny', message: 'not on main' });
	assert.deepEqual(await output, {
		hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'not on main' } },
	});
});

test('a held Codex request goes back to the terminal sooner than a Claude one', async () => {
	const h = hub({ present: async () => false, sequentialTtl: 20, requestTtl: 60_000 });
	const keepAlive = setTimeout(() => {}, 1000);
	assert.equal(await h.handle(ev.permission, { agent: 'codex' }), null);
	clearTimeout(keepAlive);
	assert.equal(h.timeline(common.session_id).entries.at(-1).outcome, 'expired');
});

test('apply_patch input reads like a command; unknown agents are refused', async () => {
	const h = hub();
	await h.handle({ ...ev.pre, tool_name: 'apply_patch', tool_input: '*** Begin Patch\n*** End Patch' }, { agent: 'codex' });
	assert.equal(h.timeline(common.session_id).entries[0].input.command, '*** Begin Patch\n*** End Patch');
	await assert.rejects(h.handle(ev.start, { agent: 'gemini' }), { status: 400 });
});

test('a prompt typed into a Codex placeholder is confirmed under the session Codex reports', async () => {
	const h = hub();
	const messages = [];
	h.on('message', (m) => messages.push(m));
	const placeholder = h.launched({ id: 'ph-1', terminal: 't-1', cwd: '/Users/me/project', agent: 'codex' });
	assert.deepEqual([placeholder.state, placeholder.starting], ['idle', true]);
	h.prompted('ph-1', { id: 'p-1', text: 'Run the shell command touch spike.txt' });
	await h.handle(ev.start, { agent: 'codex', terminal: 't-1' });
	await h.handle(ev.prompt, { agent: 'codex', terminal: 't-1' });
	assert.ok(messages.some((m) => m.type === 'session_removed' && m.session === 'ph-1' && m.replacedBy === common.session_id));
	assert.ok(messages.some((m) => m.type === 'prompt_confirmed' && m.session === common.session_id && m.prompt === 'p-1'));
	assert.equal(h.session('ph-1'), null);
});

test('without a terminal from the hook, the only Codex placeholder in that folder is the one', async () => {
	const h = hub();
	const removed = [];
	h.on('message', (m) => m.type === 'session_removed' && removed.push(m));
	h.launched({ id: 'ph-a', terminal: 't-a', cwd: '/Users/me/project', agent: 'codex' });
	h.launched({ id: 'ph-b', terminal: 't-b', cwd: '/Users/me/other', agent: 'codex' });
	h.launched({ id: 'ph-c', terminal: 't-c', cwd: '/Users/me/project', agent: 'claude' });
	await h.handle(ev.start, { agent: 'codex' });
	assert.deepEqual(removed.map((m) => [m.session, m.replacedBy]), [['ph-a', common.session_id]]);
	assert.equal(h.session(common.session_id).terminal, 't-a');
	assert.ok(h.session('ph-b') && h.session('ph-c'));

	// Two candidates: no guessing.
	const g = hub();
	g.launched({ id: 'x1', terminal: 't-1', cwd: '/Users/me/project', agent: 'codex' });
	g.launched({ id: 'x2', terminal: 't-2', cwd: '/Users/me/project', agent: 'codex' });
	await g.handle(ev.start, { agent: 'codex' });
	assert.equal(g.session(common.session_id).terminal, null);
	assert.ok(g.session('x1') && g.session('x2'));
});

test('an untagged hook cannot claim a resuming Codex terminal, which can recover after a retry there', async () => {
	const h = hub();
	const id = common.session_id;
	const terminal = 'resuming-terminal';
	h.launched({ id, terminal, cwd: common.cwd, agent: 'codex', resuming: true });
	h.terminalOutput(terminal, Buffer.from('Resuming session…\n› Ask Codex to do anything'));
	await h.handle(ev.prompt, { agent: 'codex' });
	assert.equal(h.session(id).resumePending, true);
	assert.equal(h.timeline(id).entries.length, 0);

	h.terminalOutput(terminal, Buffer.from('This conversation is open in another app. Press R to continue here.'));
	assert.equal(h.session(id).resumeConflict, true);
	await h.handle({ ...ev.start, session_id: 'other-thread' }, { agent: 'codex' });
	assert.equal(h.session('other-thread').terminal, null);
	assert.equal(h.session(id).terminal, terminal);

	h.terminalOutput(terminal, Buffer.from('\x1b[2J\x1b[1m› Ask Codex to do anything\x1b[0m'));
	assert.equal(h.session(id).resumeConflict, undefined);
	assert.equal(h.session(id).resumePending, undefined);
	await h.handle({ ...ev.start, hook_event_name: 'SessionEnd' }, { agent: 'codex' });
	assert.equal(h.session(id).state, 'idle');
	await h.handle(ev.prompt, { agent: 'codex' });
	assert.equal(h.timeline(id).entries.at(-1).kind, 'prompt');
});

test('a successful inline resume can be recognized before the first hook', () => {
	const h = hub();
	h.launched({ id: common.session_id, terminal: 'inline', cwd: common.cwd, agent: 'codex', resuming: true });
	h.terminalOutput('inline', Buffer.from('Resuming session…\n› Ask Codex to do anything'));
	assert.equal(h.session(common.session_id).resumePending, true);
	h.terminalOutput('inline', Buffer.from('\x1b[2J› Ask Codex to do anything\n71% context left'));
	assert.equal(h.session(common.session_id).resumePending, undefined);
});

test('what Codex says between tools and what its patches did come from the rollout', async () => {
	let feed;
	const h = hub({ rolloutTail: (file, onItem) => ((feed = onItem), { poll: async () => {}, stop() {} }) });
	await h.handle(ev.start, { agent: 'codex' });
	await h.handle(ev.prompt, { agent: 'codex' });
	feed({ type: 'Reasoning', id: 'rs_1' });
	feed({ type: 'AgentMessage', content: [{ type: 'Text', text: 'I will ask to write a.txt.' }] });
	const patch = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: a.txt\n+message\n*** End Patch\nPATCH";
	await h.handle({ ...ev.pre, tool_input: { command: patch }, tool_use_id: 'exec-1' }, { agent: 'codex' });
	feed({ type: 'FileChange', id: 'exec-1', changes: { '/Users/me/project/a.txt': { type: 'add', content: 'message\n' } } });
	feed({ type: 'FileChange', id: 'exec-1', changes: {} });
	feed({ type: 'AgentMessage', content: [{ type: 'Text', text: 'Done.' }] });
	await h.handle({ ...ev.stop, last_assistant_message: 'Done.' }, { agent: 'codex' });
	const entries = h.timeline(common.session_id).entries;
	assert.deepEqual(
		entries.map((e) => [e.kind, e.text ?? e.output ?? e.name]),
		[
			['prompt', 'Run the shell command touch spike.txt'],
			['assistant', 'I will ask to write a.txt.'],
			['tool', 'Bash'],
			['tool_result', 'Added /Users/me/project/a.txt'],
			['assistant', 'Done.'],
			['turn_end', undefined],
		],
	);
	assert.equal(entries[3].name, 'Bash');
});

test('the rollout is followed from where it ended, across partly written lines', async () => {
	const { RolloutTail } = await import('../src/codex-rollout.js');
	const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'rollout-')), 'r.jsonl');
	const line = (text) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text }] } } });
	await fs.writeFile(file, `${line('old history')}\n`);
	const seen = [];
	const tail = new RolloutTail(file, (item) => seen.push(item.content[0].text));
	await tail.poll();
	const next = line('new');
	await fs.appendFile(file, `${next.slice(0, 20)}`);
	await tail.poll();
	await fs.appendFile(file, `${next.slice(20)}\n{"type":"session_meta"}\nnot json\n`);
	await tail.poll();
	tail.stop();
	assert.deepEqual(seen, ['new']);
});

test('a restored Codex session catches up on the final reply and follows prompts and settings without hooks', async (t) => {
	const { RolloutTail } = await import('../src/codex-rollout.js');
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-sync-'));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'rollout.jsonl');
	const event = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
	const reply = (text) => ({
		type: 'response_item', timestamp: new Date(now).toISOString(),
		payload: { role: 'assistant', type: 'message', content: [{ type: 'output_text', text }] },
	});
	const now = Date.now();
	const jsonl = (...rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
	await fs.writeFile(file, jsonl(reply('Working on it.'), reply('The missed final reply.')));
	let tail;
	const h = hub({ rolloutTail: (...args) => (tail = new RolloutTail(...args)) });
	t.after(() => tail?.stop());
	const id = common.session_id;
	h.restore([{
		id, agent: 'codex', cwd: common.cwd, state: 'idle', startedAt: now - 5000, lastActivityAt: now + 1000,
		transcriptPath: file, seq: 1, entries: [{ seq: 1, kind: 'assistant', time: now, text: 'Working on it.' }],
	}]);
	await h.ready(id);
	assert.deepEqual(h.timeline(id).entries.map((entry) => entry.text), ['Working on it.', 'The missed final reply.']);

	h.prompted(id, { id: 'phone-prompt', text: 'Please continue' });
	const turnId = 'next-turn';
	await fs.appendFile(file, jsonl(
		event('thread_settings_applied', { thread_settings: { model: 'gpt-6.2-sol', reasoning_effort: 'high', active_permission_profile: { id: ':workspace' } } }),
		event('item_completed', { turn_id: turnId, item: { type: 'UserMessage', content: [{ type: 'text', text: 'Please continue' }] } }),
		reply('Finished on disk.'),
		event('task_complete', { turn_id: turnId, last_agent_message: 'Finished on disk.' }),
	));
	await Promise.all([tail.poll(), tail.poll()]);
	const session = h.session(id);
	assert.deepEqual([session.model, session.reasoningEffort, session.permissionProfile], ['gpt-6.2-sol', 'high', ':workspace']);
	await h.handle({ ...ev.prompt, transcript_path: file, turn_id: turnId, model: session.model, prompt: 'Please continue' }, { agent: 'codex' });
	await h.handle({ ...ev.stop, transcript_path: file, turn_id: turnId, model: session.model, last_assistant_message: 'Finished on disk.' }, { agent: 'codex' });
	const entries = h.timeline(id).entries;
	assert.deepEqual(entries.slice(2).map((entry) => [entry.kind, entry.text, entry.promptId]), [
		['prompt', 'Please continue', 'phone-prompt'], ['assistant', 'Finished on disk.', undefined], ['turn_end', undefined, undefined],
	]);
});

test('restart recovery keeps repeated prompt and reply text in distinct Codex turns', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-repeated-'));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'rollout.jsonl');
	const now = Date.now() - 30_000;
	const message = (offset, role, text) => ({
		timestamp: new Date(now + offset).toISOString(),
		type: 'response_item',
		payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
	});
	const start = (turnId) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
	const rows = [
		start('first'), message(0, 'user', 'Continue'), message(1000, 'assistant', 'OK'),
		start('second'), message(2000, 'user', 'Continue'), message(3000, 'assistant', 'OK'),
	];
	await fs.writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
	for (const turnId of ['first', undefined]) {
		const h = hub();
		const id = common.session_id;
		h.restore([{
			id, agent: 'codex', cwd: common.cwd, state: 'idle', terminal: 'closed-terminal',
			lastActivityAt: now + 1500, transcriptPath: file, seq: 2, entries: [
				{ seq: 1, kind: 'prompt', time: now, text: 'Continue', turnId },
				{ seq: 2, kind: 'assistant', time: now + 1000, text: 'OK', turnId },
			],
		}]);
		await h.ready(id);
		assert.deepEqual(h.timeline(id).entries.map((entry) => entry.text), ['Continue', 'OK', 'Continue', 'OK']);
	}
});

test('a late Codex rollout does not duplicate an earlier turn or end the turn now running', async () => {
	let rollout;
	let finish;
	const h = hub({
		rolloutTail: (file, onItem, onTurnEnd, { onMessage }) => {
			rollout = onMessage;
			finish = onTurnEnd;
			return { poll: async () => {}, stop() {} };
		},
	});
	await h.handle(ev.start, { agent: 'codex' });
	await h.handle({ ...ev.prompt, turn_id: 'first', prompt: 'Continue' }, { agent: 'codex' });
	await h.handle({ ...ev.stop, turn_id: 'first', last_assistant_message: 'OK' }, { agent: 'codex' });
	await h.handle({ ...ev.prompt, turn_id: 'second', prompt: 'Continue' }, { agent: 'codex' });
	rollout({ kind: 'prompt', turnId: 'first', text: 'Continue' });
	rollout({ kind: 'assistant', turnId: 'first', text: 'OK' });
	finish(null, 'OK', 'first');
	await h.handle({ ...ev.stop, turn_id: 'first', last_assistant_message: 'OK' }, { agent: 'codex' });
	const id = common.session_id;
	assert.equal(h.session(id).state, 'running');

	const opening = opened(h);
	const permission = h.handle({ ...ev.permission, turn_id: 'second' }, { agent: 'codex' });
	const request = await opening;
	await h.handle({ ...ev.prompt, turn_id: 'first', prompt: 'Continue' }, { agent: 'codex' });
	assert.equal(h.session(id).state, 'waiting');
	h.answer({ request: request.id, behavior: 'deny' });
	await permission;

	rollout({ kind: 'assistant', turnId: 'second', text: 'OK' });
	assert.deepEqual(h.timeline(id).entries.filter((e) => e.text).map((e) => [e.turnId, e.text]),
		[['first', 'Continue'], ['first', 'OK'], ['second', 'Continue'], ['second', 'OK']]);
});

test('a turn that failed ends from the rollout, with its error; Stop does not end it twice', async () => {
	let turnEnd;
	const h = hub({ rolloutTail: (file, onItem, onTurnEnd) => ((turnEnd = onTurnEnd), { poll: async () => {}, stop() {} }) });
	await h.handle(ev.start, { agent: 'codex' });
	await h.handle(ev.prompt, { agent: 'codex' });
	assert.equal(h.session(common.session_id).state, 'running');
	turnEnd("The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.");
	assert.equal(h.session(common.session_id).state, 'idle');
	await h.handle(ev.stop, { agent: 'codex' });
	const ends = h.timeline(common.session_id).entries.filter((e) => e.kind === 'turn_end');
	assert.equal(ends.length, 1);
	assert.equal(ends[0].error, true);
	assert.match(ends[0].text, /not supported/);
});

test('a turn that ended normally waits for Stop, and ends without it if it never comes', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let turnEnd;
	const h = hub({ rolloutTail: (file, onItem, onTurnEnd) => ((turnEnd = onTurnEnd), { poll: async () => {}, stop() {} }) });
	await h.handle(ev.start, { agent: 'codex' });
	await h.handle(ev.prompt, { agent: 'codex' });
	turnEnd(null);
	assert.equal(h.session(common.session_id).state, 'running');
	t.mock.timers.tick(3000);
	assert.equal(h.session(common.session_id).state, 'idle');
	const ends = h.timeline(common.session_id).entries.filter((e) => e.kind === 'turn_end');
	assert.deepEqual(ends.map((e) => e.error), [undefined]);
	// Stop in time: the rollout's end gives way to it.
	await h.handle({ ...ev.prompt, turn_id: 'second-turn' }, { agent: 'codex' });
	turnEnd(null);
	await h.handle({ ...ev.stop, turn_id: 'second-turn' }, { agent: 'codex' });
	t.mock.timers.tick(3000);
	assert.equal(h.timeline(common.session_id).entries.filter((e) => e.kind === 'turn_end').length, 2);
});

test('the rollout reports how turns end', async () => {
	const { RolloutTail } = await import('../src/codex-rollout.js');
	const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'rollout-')), 'r.jsonl');
	await fs.writeFile(file, '');
	const ends = [];
	const tail = new RolloutTail(file, () => {}, (error) => ends.push(error));
	await tail.poll();
	const done = (payload) => JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: null, ...payload } });
	await fs.appendFile(file, `${done({ error: { message: 'Model not supported' } })}\n${done({})}\n`);
	await tail.poll();
	tail.stop();
	assert.deepEqual(ends, ['Model not supported', null]);
});

test('the model a Codex placeholder started with stays with the session Codex reports', async () => {
	const h = hub();
	const placeholder = h.launched({ id: 'ph-m', terminal: 't-m', cwd: '/Users/me/project', agent: 'codex', model: 'gpt-test' });
	assert.equal(placeholder.model, 'gpt-test');
	const { model, ...unnamed } = ev.start;
	await h.handle(unnamed, { agent: 'codex', terminal: 't-m' });
	assert.equal(h.session(common.session_id).model, 'gpt-test');
	// Once Codex names the model answering, that one shows.
	await h.handle(ev.prompt, { agent: 'codex', terminal: 't-m' });
	assert.equal(h.session(common.session_id).model, model);
});
