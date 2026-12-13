import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { codexEntries, codexThreadOf, listCodexSubagents, readCodexSubagent } from '../src/codex-subagents.js';

const ROOT = '01a00000-0000-7000-8000-000000000001';
const SPAWNED = '01a00000-0000-7000-8000-000000000002';
const NESTED = '01a00000-0000-7000-8000-000000000003';
const GUARDIAN = '01a00000-0000-7000-8000-000000000004';
const REVIEW = '01a00000-0000-7000-8000-000000000005';
const OTHER = '01a00000-0000-7000-8000-000000000006';

let home;
let rollout;

const at = (t) => new Date(Date.UTC(2026, 11, 1, 0, 0, t)).toISOString();
const meta = (id, source, parent, t) => ({ timestamp: at(t), type: 'session_meta', payload: { id, timestamp: at(t), cwd: '/tmp', source, ...(parent ? { parent_thread_id: parent } : {}) } });
const message = (role, text, t) => ({ timestamp: at(t), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
const fnCall = (callId, name, args, t) => ({ timestamp: at(t), type: 'response_item', payload: { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) } });
const fnOutput = (callId, output, t) => ({ timestamp: at(t), type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output } });
const event = (type, t) => ({ timestamp: at(t), type: 'event_msg', payload: { type } });

async function write(id, records) {
	const folder = path.join(home, 'sessions', '2026', '12', '01');
	await fs.mkdir(folder, { recursive: true });
	const file = path.join(folder, `rollout-2026-12-01T00-00-00-${id}.jsonl`);
	await fs.writeFile(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
	return file;
}

before(async () => {
	home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-codex-subagents-')));
	rollout = await write(ROOT, [
		meta(ROOT, 'cli', null, 0),
		message('user', 'Split the work', 1),
		fnCall('call_spawn', 'spawn_agent', { message: 'Check the tests' }, 2),
		fnOutput('call_spawn', JSON.stringify({ agent_id: SPAWNED }), 3),
	]);
	await write(SPAWNED, [
		meta(SPAWNED, { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_nickname: 'Ada', agent_role: 'explorer' } } }, null, 4),
		{ timestamp: at(4), type: 'turn_context', payload: { model: 'gpt-test' } },
		event('task_started', 4),
		message('user', 'Check the tests', 4),
		fnCall('call_ls', 'exec_command', { cmd: 'npm test' }, 5),
		fnOutput('call_ls', 'ok', 6),
		fnCall('call_nested', 'spawn_agent', { message: 'Look deeper' }, 7),
		fnOutput('call_nested', `{"agent_id":"${NESTED}"}`, 8),
		message('assistant', 'Tests pass', 9),
		event('task_complete', 9),
	]);
	await write(NESTED, [
		meta(NESTED, { subagent: { thread_spawn: { parent_thread_id: SPAWNED, depth: 2 } } }, null, 8),
		event('task_started', 8),
		message('user', 'Look deeper', 8),
	]);
	await write(GUARDIAN, [meta(GUARDIAN, { subagent: { other: 'guardian' } }, ROOT, 5), message('user', 'Is this safe?', 5)]);
	await write(REVIEW, [meta(REVIEW, { subagent: 'review' }, ROOT, 10), message('user', 'Review the change', 10), event('task_complete', 11)]);
	await write(OTHER, [meta(OTHER, 'cli', null, 1), message('user', 'Something else', 1)]);
});

test('codexThreadOf: the thread a rollout is named after', () => {
	assert.equal(codexThreadOf(rollout), ROOT);
	assert.equal(codexThreadOf('/tmp/notes.jsonl'), null);
});

test('listCodexSubagents: the thread\'s subagents and theirs, without guardian reviews', async () => {
	const found = await listCodexSubagents(rollout, home);
	assert.deepEqual(found.map((a) => [a.id, a.parentId, a.toolUseId, a.type, a.name, a.depth, a.finished]), [
		[SPAWNED, null, 'call_spawn', 'explorer', 'Ada', 1, true],
		[NESTED, SPAWNED, 'call_nested', 'thread_spawn', null, 2, false],
		[REVIEW, null, null, 'review', null, 1, true],
	]);
	assert.equal(found[0].description, 'Check the tests');
	assert.equal(found[0].model, 'gpt-test');
});

test('readCodexSubagent: its conversation as timeline entries', async () => {
	const read = await readCodexSubagent(rollout, home, SPAWNED);
	assert.deepEqual(read.entries.map((e) => [e.kind, e.name ?? e.text ?? e.output]), [
		['prompt', 'Check the tests'],
		['tool', 'Bash'],
		['tool_result', 'ok'],
		['tool', 'spawn_agent'],
		['tool_result', `{"agent_id":"${NESTED}"}`],
		['assistant', 'Tests pass'],
	]);
	assert.deepEqual(read.entries[1].input, { command: 'npm test' });
	assert.equal(read.finished, true);
	const later = await readCodexSubagent(rollout, home, SPAWNED, { after: read.next });
	assert.deepEqual(later.entries, []);
	assert.equal(await readCodexSubagent(rollout, home, GUARDIAN), null);
	assert.equal(await readCodexSubagent(rollout, home, OTHER), null);
});

test('codexEntries: patches keep their text where a patch is looked for', () => {
	const [entry] = codexEntries({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c', name: 'apply_patch', input: '*** Begin Patch' } });
	assert.deepEqual(entry.input, { command: '*** Begin Patch' });
});
