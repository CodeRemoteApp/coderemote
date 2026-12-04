import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listHistory, listRecentConversations } from '../src/history.js';
import { isWindows } from '../src/platform.js';
import { Sandbox } from '../src/sandbox.js';

const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

async function write(file, text, mtime) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, text);
	if (mtime) await fs.utimes(file, mtime / 1000, mtime / 1000);
}

test('Claude Code: conversations of the folder, newest first, titled by the agent', async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-'));
	// Claude Code names the folder's directory after its absolute path, the drive included on Windows.
	const cwd = isWindows ? 'C:\\Users\\me\\My Project+1' : '/Users/me/My Project+1';
	const dir = path.join(home, '.claude', 'projects', isWindows ? 'C--Users-me-My-Project-1' : '-Users-me-My-Project-1');
	const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, gitBranch: 'main', ...extra });
	await write(path.join(dir, 'a.jsonl'), jsonl(
		user('<local-command-caveat>x</local-command-caveat>', { isMeta: true }),
		user('Fix the login crash\nmore'),
		{ type: 'ai-title', aiTitle: 'Old title' },
		{ type: 'ai-title', aiTitle: 'Login crash' },
		{ type: 'assistant', gitBranch: 'fix/login' },
	), 2_000_000);
	await write(path.join(dir, 'b.jsonl'), jsonl(user([{ type: 'text', text: 'Add dark mode' }]), { type: 'custom-title', customTitle: 'Dark mode' }, { type: 'ai-title', aiTitle: 'Theme' }), 3_000_000);
	await write(path.join(dir, 'c.jsonl'), jsonl(user('Untitled prompt')), 1_000_000);
	await write(path.join(dir, 'empty.jsonl'), jsonl({ type: 'system' }, user('<command-name>/clear</command-name>')), 4_000_000);
	await write(path.join(home, '.claude', 'projects', '-Users-me-other', 'x.jsonl'), jsonl(user('elsewhere')));

	const list = await listHistory({ agent: 'claude', cwd, home });
	assert.deepEqual(list.map((h) => [h.id, h.title, h.branch, h.updatedAt]), [
		['b', 'Dark mode', 'main', 3_000_000],
		['a', 'Login crash', 'fix/login', 2_000_000],
		['c', 'Untitled prompt', 'main', 1_000_000],
	]);
	assert.ok(list[0].size > 0);
	assert.deepEqual(await listHistory({ agent: 'claude', cwd: '/nowhere', home }), []);
});

test('Codex: rollouts of the folder, named from the session index or the first prompt', async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-'));
	const codexHome = path.join(home, '.codex');
	const meta = (id, cwd, git = {}) => ({ type: 'session_meta', payload: { id, cwd, git, base_instructions: 'x'.repeat(30_000) } });
	const said = (text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
	const day = path.join(codexHome, 'sessions', '2026', '10', '31');
	await write(path.join(day, 'rollout-2026-10-31T10-00-00-c1.jsonl'), jsonl(meta('c1', '/p', { branch: 'main' }), said('# AGENTS.md instructions\n' + 'x'.repeat(200_000)), said('<environment_context/>'), said('Ship the release')), 2_000_000);
	await write(path.join(day, 'rollout-2026-10-31T11-00-00-c2.jsonl'), jsonl(meta('c2', '/p'), said('Named elsewhere')), 3_000_000);
	await write(path.join(day, 'rollout-2026-10-31T12-00-00-c3.jsonl'), jsonl(meta('c3', '/p')), 4_000_000);
	await write(path.join(day, 'rollout-2026-10-31T13-00-00-c4.jsonl'), jsonl(meta('c4', '/other'), said('Not here')), 5_000_000);
	await write(path.join(codexHome, 'session_index.jsonl'), jsonl({ id: 'c2', thread_name: 'Old' }, { id: 'c2', thread_name: 'Index name' }));

	const list = await listHistory({ agent: 'codex', cwd: '/p', home, codexHome });
	assert.deepEqual(list.map((h) => [h.id, h.title, h.branch]), [
		['c2', 'Index name', null],
		['c1', 'Ship the release', 'main'],
	]);
});

test('recent history filters the shared folder, open sessions and internal threads before taking five per provider', async (t) => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-'));
	t.after(() => fs.rm(home, { recursive: true, force: true }));
	const root = path.join(home, 'project');
	const child = path.join(root, 'app');
	const outside = path.join(home, 'project-app'); // Encodes exactly like `child`.
	const link = path.join(root, 'link');
	await fs.mkdir(child, { recursive: true });
	await fs.mkdir(outside);
	await fs.symlink(outside, link, isWindows ? 'junction' : 'dir');
	const claudeHome = path.join(home, 'claude-config');
	const codexHome = path.join(home, 'codex-config');
	const sandbox = new Sandbox(root);
	const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
	const claude = (n, cwd) => write(
		path.join(claudeHome, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id(n)}.jsonl`),
		jsonl({ type: 'user', cwd, message: { content: `Claude ${n}` } }), 1000 * n,
	);
	const codex = (n, cwd, source = 'vscode') => write(
		path.join(codexHome, 'sessions', '2026', '10', '31', `rollout-${id(n)}.jsonl`),
		jsonl(
			{ type: 'session_meta', payload: { id: id(n), cwd, source } },
			{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Codex ${n}` }] } },
		), 1000 * n,
	);
	for (let n = 1; n <= 12; n++) {
		if (n % 2 === 0) await claude(n, child);
		else await codex(n, root);
	}
	await claude(13, outside);
	await codex(14, link);
	await codex(15, path.join(root, 'missing'));
	await codex(16, root, { subagent: { other: 'guardian' } });
	await codex(17, root, 'exec');
	await claude(18, child);
	await write(path.join(codexHome, 'session_index.jsonl'), jsonl({ id: id(16), thread_name: 'Guardian review' }));

	const entries = await listRecentConversations({ sandbox, claudeHome, codexHome, canResume: (value) => value !== id(12) });
	assert.deepEqual(entries.map(({ id: value }) => value), [18, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(id));
	assert.deepEqual(entries.slice(0, 2).map(({ agent, cwd, title }) => [agent, cwd, title]), [
		['claude', child, 'Claude 18'], ['codex', root, 'Codex 11'],
	]);
});
