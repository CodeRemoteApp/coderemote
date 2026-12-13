import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { HOOK_SECRET_HEADER } from '@vsremote/protocol';
import { createAgentServer } from '../src/index.js';
import { isSubagentId, listSubagents, readSubagent, subagentsDir } from '../src/subagents.js';

let dir;
let transcript;

const line = (record) => `${JSON.stringify(record)}\n`;
const user = (text, time) => ({ type: 'user', isSidechain: true, timestamp: new Date(time).toISOString(), message: { role: 'user', content: text } });
const call = (id, name, input, time) => ({
	type: 'assistant',
	isSidechain: true,
	timestamp: new Date(time).toISOString(),
	message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: `Using ${name}` }, { type: 'tool_use', id, name, input }] },
});
const result = (id, output, time) => ({
	type: 'user',
	isSidechain: true,
	timestamp: new Date(time).toISOString(),
	message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] },
});

async function subagent(id, meta, records) {
	const folder = subagentsDir(transcript);
	await fs.mkdir(folder, { recursive: true });
	await fs.writeFile(path.join(folder, `agent-${id}.meta.json`), JSON.stringify(meta));
	await fs.writeFile(path.join(folder, `agent-${id}.jsonl`), records.map(line).join(''));
}

before(async () => {
	dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-subagents-')));
	transcript = path.join(dir, 'session-1.jsonl');
	await fs.writeFile(transcript, '');
	await subagent('aexplore1', { agentType: 'Explore', description: 'Find the routes', toolUseId: 'toolu_A', spawnDepth: 1, requestShape: 'foreground', model: 'claude-haiku-5-5', finished: true }, [
		user('Find the routes', 1000),
		call('toolu_N', 'Agent', { description: 'Look deeper' }, 2000),
		result('toolu_N', 'deeper answer', 3000),
	]);
	await subagent('anested2', { agentType: 'general-purpose', description: 'Look deeper', toolUseId: 'toolu_N', spawnDepth: 2 }, [
		user('Look deeper', 2100),
		call('toolu_G', 'Grep', { pattern: 'route' }, 2200),
		result('toolu_G', 'x'.repeat(20 * 1024), 2300),
	]);
	await subagent('askill3', { agentType: 'general-purpose', description: '/code-review', name: 'code-review', spawnDepth: 1, requestShape: 'background', finished: true }, [
		user('Review the diff', 500),
	]);
	await fs.writeFile(path.join(subagentsDir(transcript), 'agent-askill3.forked-skill.json'), '{}');
	await fs.writeFile(path.join(subagentsDir(transcript), 'agent-broken.meta.json'), 'not json');
});

after(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

test('isSubagentId: ids only, never a path', () => {
	assert.ok(isSubagentId('a722262655bbcba82'));
	assert.ok(!isSubagentId('../agent-x'));
	assert.ok(!isSubagentId(''));
	assert.ok(!isSubagentId(null));
});

test('listSubagents: oldest first, nested ones under the subagent whose call started them', async () => {
	const list = await listSubagents(transcript);
	assert.deepEqual(
		list.map((a) => [a.id, a.parentId, a.toolUseId, a.depth]),
		[
			['askill3', null, null, 1],
			['aexplore1', null, 'toolu_A', 1],
			['anested2', 'aexplore1', 'toolu_N', 2],
		],
	);
	const [skill, explore, nested] = list;
	assert.equal(skill.background, true);
	assert.equal(skill.name, 'code-review');
	assert.equal(explore.type, 'Explore');
	assert.equal(explore.finished, true);
	assert.equal(nested.finished, false, 'still running');
	assert.equal(explore.startedAt, 1000);
	assert.ok(explore.size > 0);
});

test('listSubagents: none for a session without subagents or a transcript', async () => {
	assert.deepEqual(await listSubagents(path.join(dir, 'other.jsonl')), []);
	assert.deepEqual(await listSubagents(null), []);
});

test('readSubagent: its own conversation as timeline entries, then only what comes next', async () => {
	const read = await readSubagent(transcript, 'anested2');
	assert.deepEqual(read.entries.map((e) => e.kind), ['prompt', 'assistant', 'tool', 'tool_result']);
	assert.equal(read.entries[0].text, 'Look deeper');
	const output = read.entries[3];
	assert.equal(output.toolUseId, 'toolu_G');
	assert.equal(output.output.length, 16 * 1024);
	assert.equal(output.truncated, true);
	const seqs = read.entries.map((e) => e.seq);
	assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
	assert.equal(new Set(seqs).size, seqs.length);

	assert.deepEqual((await readSubagent(transcript, 'anested2', { after: read.next })).entries, []);
	const file = path.join(subagentsDir(transcript), 'agent-anested2.jsonl');
	await fs.appendFile(file, line({ type: 'assistant', isSidechain: true, timestamp: new Date(2400).toISOString(), message: { content: [{ type: 'text', text: 'Found it' }] } }) + '{"partial');
	const more = await readSubagent(transcript, 'anested2', { after: read.next });
	assert.deepEqual(more.entries.map((e) => e.text), ['Found it']);
	assert.ok(more.entries[0].seq > seqs.at(-1));
	assert.equal((await readSubagent(transcript, 'anested2', { after: more.next })).entries.length, 0, 'the unfinished line waits');
});

test('readSubagent: pages back from the newest without splitting a record', async () => {
	await subagent('along4', { agentType: 'Explore', toolUseId: 'toolu_L', spawnDepth: 1 }, [
		user('Start', 1000),
		...Array.from({ length: 40 }, (_, i) => call(`toolu_${i}`, 'Read', { file_path: `f${i}` }, 2000 + i)),
	]);
	// Each call record holds two entries (its text and the call).
	const newest = await readSubagent(transcript, 'along4', { limit: 31 });
	assert.equal(newest.entries.length, 32, 'the first record of the page is kept whole');
	assert.equal(newest.more, true);
	assert.equal(newest.entries.at(-1).input.file_path, 'f39');
	let held = newest.entries;
	for (let page; (page = await readSubagent(transcript, 'along4', { before: held[0].seq, limit: 30 })); ) {
		assert.ok(page.entries.every((e) => e.seq < held[0].seq));
		held = [...page.entries, ...held];
		if (!page.more) break;
	}
	assert.equal(held[0].text, 'Start');
	assert.equal(held.length, 81);
	assert.equal(new Set(held.map((e) => e.seq)).size, 81);
});

test('readSubagent: null for an unknown or invalid id', async () => {
	assert.equal(await readSubagent(transcript, 'nope'), null);
	assert.equal(await readSubagent(transcript, '../session-1'), null);
});

test('routes: a Claude session lists its subagents and reads one', async () => {
	const token = 't';
	const hookSecret = 'h';
	const server = createAgentServer({ token, root: dir, hookSecret, hookBin: '/x' });
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		await fetch(`${base}/api/agents/hook?agent=claude`, {
			method: 'POST',
			headers: { [HOOK_SECRET_HEADER]: hookSecret },
			body: JSON.stringify({ session_id: 'session-1', cwd: dir, transcript_path: transcript, hook_event_name: 'SessionStart' }),
		});
		const get = async (route, query) => {
			const res = await fetch(`${base}${route}?${new URLSearchParams(query)}`, { headers: { authorization: `Bearer ${token}` } });
			return { status: res.status, body: await res.json() };
		};
		const list = await get('/api/agents/subagents', { session: 'session-1' });
		assert.equal(list.status, 200);
		assert.equal(list.body.subagents.length, 4);
		const one = await get('/api/agents/subagent', { session: 'session-1', agent: 'aexplore1' });
		assert.equal(one.body.finished, true);
		assert.equal(one.body.entries[0].text, 'Find the routes');
		assert.equal((await get('/api/agents/subagent', { session: 'session-1', agent: '../x' })).status, 400);
		assert.equal((await get('/api/agents/subagent', { session: 'session-1', agent: 'nope' })).status, 404);
		assert.equal((await get('/api/agents/subagents', { session: 'unknown' })).status, 404);
	} finally {
		await server.killAllSessions();
		server.close();
	}
});
