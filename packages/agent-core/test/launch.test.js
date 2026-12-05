// Starting and resuming Claude Code sessions from the phone, with a stand-in `claude`.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { HOOK_SECRET_HEADER } from '@vsremote/protocol';
import { AgentHub, createAgentServer } from '../src/index.js';
import { isWindows } from '../src/platform.js';

const token = 'test-token';
const hookSecret = 'hook-secret';
let tmp;
let root;
let uploads;
let fakeClaude;
let fakeCodex;
let server;
let hub;
let baseUrl;
// Quotes can't be in a Windows file name; cmd.exe's metacharacters can.
const PROJECT = isWindows ? "it's a (project) & 100% more" : `it's a "project"`;

before(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-launch-'));
	root = path.join(tmp, 'share');
	uploads = path.join(tmp, 'uploads');
	await fs.mkdir(path.join(root, PROJECT), { recursive: true });
	// Records where and how it was started, then stays up like Claude Code would.
	fakeClaude = path.join(tmp, 'fake claude');
	fakeCodex = path.join(tmp, 'fake codex');
	const codexHelp = ['      --no-daemon', '      --no-alt-screen'];
	if (isWindows) {
		// A batch file, like npm's claude.cmd, in front of a script doing the same.
		const script = path.join(tmp, 'fake-claude.mjs');
		const record = `[process.cwd(), 'classic=' + (process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN ?? ''), ...process.argv.slice(2)].join('\\n') + '\\n'`;
		await fs.writeFile(script, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(tmp)} + '/launched-' + process.pid, ${record});\nsetTimeout(() => {}, 30_000);\n`);
		fakeClaude += '.cmd';
		fakeCodex += '.cmd';
		for (const [file, help] of [[fakeClaude, ['Usage: codex']], [fakeCodex, codexHelp]]) {
			await fs.writeFile(file, `@if "%~1"=="--help" (\r\n${help.map((line) => `@echo ${line}`).join('\r\n')}\r\n@exit /b 0\r\n)\r\n@"${process.execPath}" "${script}" %*\r\n`);
		}
	} else {
		for (const [file, help] of [[fakeClaude, ['Usage: codex']], [fakeCodex, codexHelp]]) {
			await fs.writeFile(file, `#!/bin/sh\nif [ "$1" = --help ]; then printf '%s\\n' '${help.join('\n')}'; exit 0; fi\n{ pwd; echo "classic=$CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"; for a in "$@"; do echo "$a"; done; } > "${tmp}/launched-$$"\nexec sleep 30\n`, { mode: 0o755 });
		}
	}
	hub = new AgentHub({ startTimeout: 300, transcript: async () => [] });
	server = createAgentServer({ token, root, hookSecret, uploadsDir: uploads, claudeCommand: fakeClaude, pluginInstalled: async () => true, agents: hub });
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
	await server.killAllSessions();
	server.close();
	await fs.rm(tmp, { recursive: true, force: true });
});

async function launch(body) {
	const res = await fetch(`${baseUrl}/api/agents/sessions`, {
		method: 'POST',
		headers: { authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});
	return { status: res.status, body: await res.json() };
}

const hook = (event, terminal) =>
	fetch(`${baseUrl}/api/agents/hook?agent=claude${terminal ? `&terminal=${terminal}` : ''}`, {
		method: 'POST',
		headers: { [HOOK_SECRET_HEADER]: hookSecret },
		body: JSON.stringify(event),
	});

async function launchedArgs() {
	for (let i = 0; i < 100; i++) {
		const files = (await fs.readdir(tmp)).filter((f) => f.startsWith('launched-'));
		for (const f of files) {
			const text = await fs.readFile(path.join(tmp, f), 'utf8');
			if (text.endsWith('\n')) {
				await fs.rm(path.join(tmp, f));
				return text.trimEnd().split('\n');
			}
		}
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error('the stand-in claude never ran');
}

const until = async (check) => {
	for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 30));
	return check();
};

test('starts Claude Code in a folder of the share, quoted safely, with its own session id', async () => {
	const dir = path.join(root, PROJECT);
	const { status, body } = await launch({ cwd: dir, model: 'sonnet', permissionMode: 'acceptEdits' });
	assert.equal(status, 200);
	const [cwd, classic, ...args] = await launchedArgs();
	assert.equal(await fs.realpath(cwd), await fs.realpath(dir));
	assert.equal(classic, 'classic=1');
	assert.deepEqual(args, ['--session-id', body.session.id, '--model', 'sonnet', '--permission-mode', 'acceptEdits', '--add-dir', uploads]);
	assert.deepEqual([body.session.state, body.session.starting, body.session.terminal], ['running', true, body.terminal]);
	assert.ok((await fs.stat(uploads)).isDirectory());

	// Its first hook event, from that terminal, settles it.
	await hook({ session_id: body.session.id, cwd: dir, transcript_path: '/x', hook_event_name: 'SessionStart', source: 'startup' }, body.terminal);
	assert.equal(hub.session(body.session.id).starting, false);
	assert.equal(hub.session(body.session.id).terminal, body.terminal);
});

test('refuses folders outside the share and bad options', async () => {
	assert.equal((await launch({ cwd: os.tmpdir() })).status, 400);
	assert.equal((await launch({ cwd: path.join(root, 'missing') })).status, 400);
	assert.equal((await launch({ permissionMode: 'bypassPermissions' })).status, 400);
	assert.equal((await launch({ model: 'x; rm -rf ~' })).status, 400);
	assert.equal((await launch({ resume: '../../etc' })).status, 400);
});

test('resumes only sessions no process runs any more', async () => {
	const id = '0f0e0d0c-1111-2222-3333-444455556666';
	await hook({ session_id: id, cwd: root, transcript_path: '/x', hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
	const open = await launch({ resume: id });
	assert.equal(open.status, 409);
	await hook({ session_id: id, cwd: root, transcript_path: '/x', hook_event_name: 'SessionEnd', reason: 'other' });
	const { status, body } = await launch({ resume: id });
	assert.equal(status, 200);
	assert.equal(body.session.id, id);
	assert.deepEqual([body.session.state, body.session.starting, body.session.turnStartedAt], ['idle', true, null]);
	const [, , ...args] = await launchedArgs();
	assert.deepEqual(args.slice(0, 2), ['--resume', id]);
	assert.ok(await until(() => hub.session(id)?.error?.includes('taking longer to resume')));
	assert.equal(hub.session(id).terminal, body.terminal);
	assert.equal((await launch({ resume: id })).status, 409, 'retry cannot spawn a second Claude while the first is opening');
	const prompt = await fetch(`${baseUrl}/api/agents/prompt`, {
		method: 'POST', headers: { authorization: `Bearer ${token}` },
		body: JSON.stringify({ session: id, text: 'Do not type into a startup dialog' }),
	});
	assert.equal(prompt.status, 409);
	await hook({ session_id: id, cwd: root, hook_event_name: 'SessionStart', source: 'resume' }, body.terminal);
	assert.deepEqual([hub.session(id).state, hub.session(id).starting, hub.session(id).error], ['idle', false, null]);
	await hook({ session_id: id, cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'Continue' }, body.terminal);
	assert.equal(hub.session(id).state, 'running');
	assert.ok(hub.session(id).turnStartedAt > 0);
});

test('shows saved Claude history before launch and keeps it when resuming', async (t) => {
	const claudeHome = path.join(tmp, 'recent-claude');
	const project = path.join(claudeHome, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
	const id = '746e3fc9-6a35-4494-b536-6d4af9608205';
	const stale = '9acb85cb-4a70-446e-a572-480d53f27ee0';
	await fs.mkdir(project, { recursive: true });
	const transcript = path.join(project, `${id}.jsonl`);
	await fs.writeFile(transcript, [
		{ type: 'user', cwd: root, message: { content: 'Continue with Claude' } },
		{ type: 'assistant', message: { content: [{ type: 'text', text: 'The previous reply' }] } },
	].map((record) => JSON.stringify(record) + '\n').join(''));
	const local = createAgentServer({
		token, root, hookSecret, claudeHome, codexHome: path.join(tmp, 'empty-codex'),
		claudeCommand: fakeClaude, pluginInstalled: async () => true,
		sessionStore: {
			load: () => [{ id: stale, agent: 'claude', cwd: root, title: 'Missing history', state: 'idle', transcriptPath: path.join(project, `${stale}.jsonl`) }],
			save() {},
		},
	});
	await new Promise((r) => local.listen(0, '127.0.0.1', r));
	t.after(async () => { await local.killAllSessions(); local.close(); });
	const url = `http://127.0.0.1:${local.address().port}/api/agents`;
	const headers = { authorization: `Bearer ${token}` };
	const get = (route, params = {}) => fetch(`${url}/${route}?${new URLSearchParams(params)}`, { headers });
	const query = { session: id, savedClaudeDirectory: root, limit: 1 };
	const recent = await (await get('recent')).json();
	assert.equal(recent.sessions[0]?.id, id);
	const page = await (await get('timeline', query)).json();
	assert.deepEqual(page.entries.map((entry) => entry.text), ['The previous reply']);
	assert.equal(page.more, true);
	const older = await (await get('timeline', { ...query, before: page.entries[0].seq })).json();
	assert.deepEqual(older.entries.map((entry) => entry.text), ['Continue with Claude']);
	assert.equal(older.more, false);
	assert.equal((await get('timeline', { ...query, savedClaudeDirectory: tmp })).status, 403);
	assert.equal((await get('timeline', { ...query, session: stale })).status, 404);
	await get('timeline', { session: stale });
	const before = await (await get('sessions')).json();
	assert.deepEqual(before.sessions.map((session) => [session.id, session.state, session.historyMissing]), [[stale, 'ended', true]]);

	const resume = (session) => fetch(`${url}/sessions`, { method: 'POST', headers, body: JSON.stringify({ agent: 'claude', cwd: root, resume: session }) });
	assert.equal((await resume(stale)).status, 404);
	const response = await resume(id);
	assert.equal(response.status, 200);
	const { session } = await response.json();
	assert.equal(session.title, 'Continue with Claude');
	assert.deepEqual((await launchedArgs()).slice(2, 4), ['--resume', id]);
	const live = await (await get('timeline', { session: id })).json();
	assert.deepEqual(live.entries.map((entry) => entry.text), ['Continue with Claude', 'The previous reply']);

	await fetch(`${url}/hook?agent=claude`, {
		method: 'POST', headers: { [HOOK_SECRET_HEADER]: hookSecret },
		body: JSON.stringify({ session_id: id, hook_event_name: 'SessionEnd', reason: 'other' }),
	});
	await fs.appendFile(transcript, JSON.stringify({ type: 'user', cwd: root, message: { content: 'Later prompt' } }) + '\n');
	assert.equal((await resume(id)).status, 200);
	await launchedArgs();
	const resumed = await (await get('timeline', { session: id })).json();
	assert.deepEqual(resumed.entries.map((entry) => entry.text), ['Continue with Claude', 'The previous reply', 'Later prompt']);
	assert.ok(resumed.entries[0].seq > live.next);
});

test('finds a previous Codex conversation without hooks and resumes it just once', async (t) => {
	const codexHome = path.join(tmp, 'recent-codex');
	const dir = path.join(root, PROJECT);
	const store = path.join(codexHome, 'sessions', '2026', '10', '31');
	const id = '85d61c43-30ea-4069-aeab-61010e3ac934';
	await fs.mkdir(store, { recursive: true });
	await fs.writeFile(path.join(store, `rollout-${id}.jsonl`), [
		{ type: 'session_meta', payload: { id, cwd: dir, source: 'vscode' } },
		{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context/>'.padEnd(200_000, 'x') }] } },
		{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue this' }] } },
		{ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'This answer was saved.' }] } },
	].map((r) => JSON.stringify(r)).join('\n') + '\n');
	const codexHub = new AgentHub();
	const other = createAgentServer({
		token, root, hookSecret, codexHome, claudeHome: path.join(tmp, 'empty-claude'),
		codexCommand: fakeCodex, pluginInstalled: async () => true, agents: codexHub,
	});
	await new Promise((r) => other.listen(0, '127.0.0.1', r));
	t.after(async () => {
		await other.killAllSessions();
		other.close();
	});
	const url = `http://127.0.0.1:${other.address().port}/api/agents`;
	const headers = { authorization: `Bearer ${token}` };
	const sessions = async (route) => (await (await fetch(`${url}/${route}`, { headers })).json()).sessions;
	assert.deepEqual(await sessions('sessions'), []);
	const [recent] = await sessions('recent');
	assert.deepEqual([recent.id, recent.agent, recent.cwd, recent.title], [id, 'codex', dir, 'Continue this']);
	const resume = (replaceTerminal) => fetch(`${url}/sessions`, {
		method: 'POST', headers, body: JSON.stringify({ agent: recent.agent, cwd: recent.cwd, resume: recent.id, replaceTerminal }),
	});
	const results = await Promise.all([resume(), resume()]);
	assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
	const launched = await results.find((res) => res.ok).json();
	assert.equal(launched.session.title, recent.title);
	assert.equal(launched.session.resumePending, true);
	const prompt = () => fetch(`${url}/prompt`, {
		method: 'POST', headers, body: JSON.stringify({ session: id, text: 'Continue here' }),
	});
	assert.equal((await prompt()).status, 409);
	const timeline = await (await fetch(`${url}/timeline?session=${id}`, { headers })).json();
	assert.deepEqual(timeline.entries.map(({ kind, text }) => [kind, text]), [
		['prompt', 'Continue this'], ['assistant', 'This answer was saved.'],
	]);
	const [cwd, , ...args] = await launchedArgs();
	assert.equal(await fs.realpath(cwd), await fs.realpath(dir));
	assert.deepEqual(args, ['--no-daemon', 'resume', id, '--no-alt-screen', '-a', 'on-request']);
	assert.deepEqual(await sessions('recent'), []);

	// Ratatui can split the banner across writes and use cursor movement instead of spaces.
	codexHub.terminalOutput(launched.terminal, Buffer.from('\x1b[1mThis conversation is open in another app\x1b[0m'));
	codexHub.terminalOutput(launched.terminal, Buffer.from('\x1b[3;4HClose it there and press R\x1b[1Cto continue here.'));
	assert.equal((await sessions('sessions'))[0].resumeConflict, true);
	assert.equal((await prompt()).status, 409);
	assert.equal((await resume('1a1a1a1a-1111-4222-8333-444455556666')).status, 409);
	assert.equal(codexHub.session(id).terminal, launched.terminal);

	const retries = await Promise.all([resume(launched.terminal), resume(launched.terminal)]);
	assert.deepEqual(retries.map((res) => res.status).sort(), [200, 409]);
	const retried = await retries.find((res) => res.ok).json();
	assert.notEqual(retried.terminal, launched.terminal);
	assert.equal(retried.session.id, id);
	assert.equal(retried.session.resumeConflict, undefined);
	assert.equal(retried.session.resumePending, true);
	await launchedArgs();
	const terminals = await (await fetch(url.replace('/agents', '/term'), { headers })).json();
	assert.deepEqual(terminals.sessions.map((term) => term.id), [retried.terminal]);
	const report = (pid) => fetch(`${url}/hook?agent=codex&pid=${pid}`, {
		method: 'POST', headers: { [HOOK_SECRET_HEADER]: hookSecret },
		body: JSON.stringify({ cwd: dir, session_id: id, hook_event_name: 'SessionStart', source: 'resume' }),
	});
	assert.equal((await report(process.pid)).status, 200);
	assert.equal((await sessions('sessions'))[0].resumePending, true);
	assert.equal((await report(terminals.sessions[0].pid)).status, 200);
	assert.equal((await sessions('sessions'))[0].resumePending, undefined);
	assert.equal((await prompt()).status, 200);
});

test('a resume that comes back under a new id replaces its placeholder', async () => {
	const old = '1a1a1a1a-1111-2222-3333-444455556666';
	await hook({ session_id: old, cwd: root, transcript_path: '/x', hook_event_name: 'SessionEnd' });
	const removed = [];
	hub.on('message', (m) => m.type === 'session_removed' && removed.push(m.session));
	const { body } = await launch({ resume: old });
	// Reported at once: a slow machine can take longer than the short start timeout to run the stand-in.
	await hook({ session_id: 'new-id-2222', cwd: root, transcript_path: '/x', hook_event_name: 'SessionStart', source: 'resume' }, body.terminal);
	await launchedArgs();
	assert.deepEqual(removed, [old]);
	assert.equal(hub.session(old), null);
	assert.equal(hub.session('new-id-2222').terminal, body.terminal);
});

test('a session that never reports ends with an error, and ends with its terminal', async () => {
	const { body } = await launch({});
	await launchedArgs();
	assert.ok(await until(() => hub.session(body.session.id).state === 'ended'));
	assert.match(hub.session(body.session.id).error, /Claude Code didn't report back.*setup claude/);

	// A start timeout that can't fire first, however slow the machine is to start and stop the stand-in.
	const patient = new AgentHub({ startTimeout: 60_000, transcript: async () => [] });
	const other = createAgentServer({ token, root, hookSecret, claudeCommand: fakeClaude, pluginInstalled: async () => true, agents: patient });
	await new Promise((r) => other.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${other.address().port}`;
	const auth = { authorization: `Bearer ${token}` };
	const second = await (await fetch(`${url}/api/agents/sessions`, { method: 'POST', headers: auth, body: '{}' })).json();
	await launchedArgs();
	await fetch(`${url}/api/term?id=${second.terminal}`, { method: 'DELETE', headers: auth });
	assert.ok(await until(() => patient.session(second.session.id).state === 'ended'));
	assert.match(patient.session(second.session.id).error, /exited before it started/);
	await other.killAllSessions();
	other.close();
});

test('says when Claude Code is not installed', async () => {
	const other = createAgentServer({ token, root, hookSecret, claudeCommand: path.join(tmp, 'no-such-claude') });
	await new Promise((r) => other.listen(0, '127.0.0.1', r));
	const res = await fetch(`http://127.0.0.1:${other.address().port}/api/agents/sessions`, {
		method: 'POST',
		headers: { authorization: `Bearer ${token}` },
		body: '{}',
	});
	const body = await res.json();
	other.close();
	assert.equal(res.status, 400);
	assert.equal(body.code, 'ENOCLAUDE');
});

test('without the plugin, says how to set it up instead of starting a session that never shows', async () => {
	let checks = 0;
	const other = createAgentServer({ token, root, hookSecret, claudeCommand: fakeClaude, pluginInstalled: async () => (checks++, false) });
	await new Promise((r) => other.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${other.address().port}`;
	const auth = { authorization: `Bearer ${token}` };
	const res = await fetch(`${url}/api/agents/sessions`, { method: 'POST', headers: auth, body: '{}' });
	const body = await res.json();
	assert.equal(res.status, 400);
	assert.equal(body.code, 'ENOPLUGIN');
	assert.match(body.error, /coderemote setup claude/);
	const setup = await (await fetch(`${url}/api/agents/setup`, { headers: auth })).json();
	assert.deepEqual([setup.claude, setup.plugin], [true, false]);
	assert.equal(checks, setup.codex ? 2 : 1, 'one check per agent, kept a while');

	// A hook event proves the plugin is there.
	await fetch(`${url}/api/agents/hook`, {
		method: 'POST',
		headers: { [HOOK_SECRET_HEADER]: hookSecret },
		body: JSON.stringify({ session_id: 's', cwd: root, transcript_path: '/x', hook_event_name: 'SessionStart' }),
	});
	assert.equal((await (await fetch(`${url}/api/agents/setup`, { headers: auth })).json()).plugin, true);
	other.close();
});

test('starts a new Codex session inline when Codex supports it', async (t) => {
	const codex = createAgentServer({ token, root, hookSecret, codexCommand: fakeCodex, pluginInstalled: async () => true });
	await new Promise((r) => codex.listen(0, '127.0.0.1', r));
	t.after(async () => { await codex.killAllSessions(); codex.close(); });
	const res = await fetch(`http://127.0.0.1:${codex.address().port}/api/agents/sessions`, {
		method: 'POST', headers: { authorization: `Bearer ${token}` },
		body: JSON.stringify({ agent: 'codex', model: 'test-model' }),
	});
	assert.equal(res.status, 200);
	const [, , ...args] = await launchedArgs();
	assert.deepEqual(args, ['--no-daemon', '--no-alt-screen', '-m', 'test-model', '-a', 'on-request']);
});

test('starts older Codex without unsupported terminal flags; its first event replaces the placeholder', async () => {
	const codex = createAgentServer({ token, root, hookSecret, codexCommand: fakeClaude, pluginInstalled: async () => true, agents: hub });
	await new Promise((r) => codex.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${codex.address().port}`;
	const auth = { authorization: `Bearer ${token}` };
	const res = await fetch(`${url}/api/agents/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ agent: 'codex', model: 'gpt-5.6-luna', permissionMode: 'plan' }) });
	const body = await res.json();
	assert.equal(res.status, 200);
	const [, classic, ...args] = await launchedArgs();
	assert.deepEqual(args, ['-m', 'gpt-5.6-luna', '-a', 'on-request'], 'asks for approval, no Claude-only flags');
	assert.equal(classic, 'classic=');
	assert.equal(body.session.agent, 'codex');

	// Codex reports nothing until its first prompt: no start timeout, ready to be typed into.
	assert.deepEqual([body.session.state, body.session.starting], ['idle', true]);
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(hub.session(body.session.id).error, null);
	const removed = new Promise((r) => hub.on('message', (m) => m.type === 'session_removed' && m.session === body.session.id && r(m)));
	await fetch(`${url}/api/agents/hook?agent=codex&terminal=${body.terminal}`, {
		method: 'POST',
		headers: { [HOOK_SECRET_HEADER]: hookSecret },
		body: JSON.stringify({ session_id: '01a180e0-codex', cwd: root, transcript_path: '/x', hook_event_name: 'SessionStart', source: 'startup' }),
	});
	assert.equal((await removed).replacedBy, '01a180e0-codex');
	const real = hub.session('01a180e0-codex');
	assert.deepEqual([real.agent, real.terminal, real.capabilities.approvals], ['codex', body.terminal, 'presence']);

	// Codex has no Shift+Tab mode cycling, and none of Claude Code's own commands.
	const key = (b) => fetch(`${url}/api/agents/keys`, { method: 'POST', headers: auth, body: JSON.stringify({ session: real.id, ...b }) });
	assert.equal((await key({ action: 'cycle_mode' })).status, 400);
	assert.equal((await key({ action: 'command', command: '/context' })).status, 400);
	assert.equal((await key({ action: 'interrupt' })).status, 200);
	assert.equal((await fetch(`${url}/api/agents/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ agent: 'gemini' }) })).status, 400);
	await codex.killAllSessions();
	codex.close();
});

test("lists the models Codex's own picker shows, in its order", async () => {
	const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-home-'));
	await fs.writeFile(path.join(codexHome, 'models_cache.json'), JSON.stringify({
		models: [
			{ slug: 'b', display_name: 'B', description: 'second', visibility: 'list', priority: 9 },
			{ slug: 'hidden', display_name: 'Hidden', visibility: 'hide', priority: 1 },
			{ slug: 'a', display_name: 'A', description: 'first', visibility: 'list', priority: 5 },
		],
	}));
	const other = createAgentServer({ token, root, hookSecret, codexCommand: fakeClaude, codexHome, pluginInstalled: async () => true });
	await new Promise((r) => other.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${other.address().port}`;
	const setup = await (await fetch(`${url}/api/agents/setup`, { headers: { authorization: `Bearer ${token}` } })).json();
	other.close();
	assert.deepEqual(setup.codexModels, [
		{ id: 'a', name: 'A', description: 'first' },
		{ id: 'b', name: 'B', description: 'second' },
	]);
});

const post = (route, body) =>
	fetch(`${baseUrl}/api/agents/${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

test('stops a session by closing its terminal, then forgets it', async () => {
	const { body } = await launch({});
	const id = body.session.id;
	await hook({ session_id: id, cwd: root, transcript_path: '/x', hook_event_name: 'SessionStart', source: 'startup' }, body.terminal);
	await launchedArgs();
	assert.equal((await post('forget', { session: id })).status, 409);
	assert.equal((await post('stop', { session: id })).status, 200);
	assert.ok(await until(() => hub.session(id)?.state === 'ended'));
	assert.equal((await post('stop', { session: id })).status, 409);

	const removed = new Promise((r) => hub.on('message', (m) => m.type === 'session_removed' && m.session === id && r(m)));
	assert.equal((await post('forget', { session: id })).status, 200);
	assert.equal((await removed).replacedBy, null);
	assert.equal(hub.session(id), null);
	assert.equal((await post('forget', { session: id })).status, 404);
});

test('forgets a session started outside Code Remote, which only stops where it runs', async () => {
	const id = '2b2b2b2b-1111-2222-3333-444455556666';
	await hook({ session_id: id, cwd: root, transcript_path: '/x', hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
	assert.equal((await post('stop', { session: id })).status, 409);
	assert.equal((await post('forget', { session: id })).status, 200);
	assert.equal(hub.session(id), null);
});
