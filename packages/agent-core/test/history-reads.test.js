// Reading conversations back: oversized transcript records, long transcripts, Codex replies
// reported more than once, and paging through a saved conversation.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../src/agents.js';
import { readRollout } from '../src/codex-rollout.js';
import { readTranscript, readTranscriptSince } from '../src/transcript.js';

const MB = 1024 * 1024;

async function file(lines) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-reads-'));
	const f = path.join(dir, 't.jsonl');
	await fs.writeFile(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
	return f;
}

const image = (bytes) => ({
	type: 'user',
	message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(bytes) } }] },
});
const reply = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('a record too long to read at once is skipped, and the ones after it still arrive', async () => {
	const f = await file([image(3 * MB), { type: 'ai-title', aiTitle: 'After the image' }]);
	let offset = 0;
	const kinds = [];
	for (let i = 0; i < 3; i++) {
		const read = await readTranscriptSince(f, offset);
		kinds.push(...read.entries.map((e) => e.kind));
		offset = read.end;
	}
	assert.deepEqual(kinds, ['title']);
	assert.equal(offset, (await fs.stat(f)).size);
});

test('a long record still being written is waited for, not skipped', async () => {
	const f = await file([reply('done')]);
	const start = (await fs.stat(f)).size;
	await fs.appendFile(f, JSON.stringify(image(3 * MB)));
	assert.equal((await readTranscriptSince(f, start)).end, start);
});

test('history reads further back while large records leave too few entries in the tail', async () => {
	const f = await file([reply('first'), image(5 * MB), reply('last')]);
	const entries = await readTranscript(f, 10);
	assert.deepEqual(entries.filter((e) => e.kind === 'assistant').map((e) => e.text), ['first', 'last']);
	assert.equal(entries.end, (await fs.stat(f)).size);
});

test('an unreadable rollout has no offset to follow from', async () => {
	const missing = await readRollout('/no/such/rollout.jsonl');
	assert.equal(missing.length, 0);
	assert.equal(missing.end, undefined);
});

test('a Codex reply stored as a message and as a completed item reads once', async () => {
	const t = '2026-10-28T08:00:00.000Z';
	const f = await file([
		{ timestamp: t, type: 'response_item', payload: { type: 'message', role: 'assistant', turn_id: 'u1', content: [{ type: 'output_text', text: 'Done. ' }, { type: 'output_text', text: 'Tests pass.' }] } },
		{ timestamp: t, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'u1', item: { type: 'AgentMessage', content: [{ text: 'Done. ' }, { text: 'Tests pass.' }] } } },
	]);
	const entries = await readRollout(f);
	assert.equal(entries.filter((e) => e.kind === 'assistant').length, 1);
});

test('paging through a saved conversation reads its transcript again only once it changes', async () => {
	const f = await file([{ type: 'user', message: { role: 'user', content: 'Hello' } }, reply('Hi')]);
	let reads = 0;
	const hub = new AgentHub({ transcript: async (...args) => (reads++, readTranscript(...args)) });
	const saved = { id: 's1', cwd: '/p', file: f };
	const first = await hub.savedClaudeTimeline(saved, 0, { limit: 1 });
	const older = await hub.savedClaudeTimeline(saved, 0, { before: first.entries[0].seq });
	assert.equal(reads, 1);
	assert.deepEqual([...older.entries, ...first.entries].map((e) => e.kind), ['prompt', 'assistant']);
	await fs.appendFile(f, JSON.stringify(reply('More')) + '\n');
	const again = await hub.savedClaudeTimeline(saved, 0, {});
	assert.equal(reads, 2);
	assert.equal(again.entries.at(-1).text, 'More');
	await fs.rm(f);
	await assert.rejects(hub.savedClaudeTimeline(saved, 0, {}), { status: 404 });
});

test('a restored Codex session whose rollout is gone ends with historyMissing, keeping its saved entries', async () => {
	const hub = new AgentHub();
	const now = Date.now();
	hub.restore([{
		id: 'c1', agent: 'codex', cwd: '/p', state: 'idle', startedAt: now - 5000, lastActivityAt: now,
		transcriptPath: '/no/such/rollout.jsonl', seq: 1, entries: [{ seq: 1, kind: 'assistant', time: now, text: 'Saved.' }],
	}]);
	await hub.ready('c1');
	const session = hub.session('c1');
	assert.equal(session.state, 'ended');
	assert.equal(session.historyMissing, true);
	assert.deepEqual(hub.timeline('c1').entries.map((e) => e.text), ['Saved.']);
});
