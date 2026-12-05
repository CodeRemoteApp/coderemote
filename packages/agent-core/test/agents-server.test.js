// The agents routes over HTTP and WebSocket, against an in-process server.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { AGENTS_WS_PATH, HOOK_SECRET_HEADER, TERMINAL_WS_PATH } from '@vsremote/protocol';
import WebSocket from 'ws';
import { createAgentServer } from '../src/index.js';
import { isWindows } from '../src/platform.js';

const token = 'test-token';
const hookSecret = 'hook-secret';
let server;
let baseUrl;
let root;

before(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-agents-'));
	server = createAgentServer({ token, root, hookSecret, hookBin: '/opt/coderemote/bin/coderemote.js' });
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
	await server.killAllSessions();
	server.close();
	await fs.rm(root, { recursive: true, force: true });
});

const bearer = { authorization: `Bearer ${token}` };

async function api(method, route, { query, body } = {}) {
	const url = new URL(route, baseUrl);
	for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
	const res = await fetch(url, { method, headers: bearer, body: body && JSON.stringify(body) });
	const json = await res.json();
	if (!res.ok) throw Object.assign(new Error(json.error), { status: res.status });
	return json;
}

function hook(event, { query = {}, headers = { [HOOK_SECRET_HEADER]: hookSecret }, signal } = {}) {
	const url = new URL('/api/agents/hook', baseUrl);
	for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
	return fetch(url, { method: 'POST', headers, body: JSON.stringify(event), signal });
}

const ev = (session_id, hook_event_name, fields = {}) => ({ session_id, cwd: root, transcript_path: '/nope', hook_event_name, ...fields });

/** Collects the agents socket's frames. */
async function watch(origin = baseUrl) {
	const ws = new WebSocket(new URL(AGENTS_WS_PATH, origin.replace(/^http/, 'ws')), { headers: bearer });
	const frames = [];
	const waiters = [];
	ws.on('message', (data) => {
		const msg = JSON.parse(data.toString());
		frames.push(msg);
		for (const w of [...waiters]) if (w.match(msg)) {
			waiters.splice(waiters.indexOf(w), 1);
			w.resolve(msg);
		}
	});
	await new Promise((r, j) => ws.once('open', r).once('error', j));
	const next = (match, ms = 2000) =>
		new Promise((resolve, reject) => {
			const found = frames.find(match);
			if (found) return resolve(found);
			waiters.push({ match, resolve });
			setTimeout(() => reject(new Error('timed out waiting for a frame')), ms).unref();
		});
	return { ws, frames, next };
}

test('hook deliveries need the hook secret, not the bearer token', async () => {
	assert.equal((await hook(ev('a', 'SessionStart'), { headers: {} })).status, 401);
	assert.equal((await hook(ev('a', 'SessionStart'), { headers: bearer })).status, 401);
	assert.equal((await api('GET', '/api/agents/sessions')).sessions.length, 0);
	const res = await hook(ev('a', 'SessionStart'));
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), {});
	assert.equal((await api('GET', '/api/agents/sessions')).sessions[0].id, 'a');
});

test('sessions, timeline and live entries', async () => {
	const { ws, next } = await watch();
	const snapshot = await next((m) => m.type === 'snapshot');
	assert.ok(Array.isArray(snapshot.sessions));
	const sent = Date.now();
	await hook(ev('b', 'UserPromptSubmit', { prompt: 'Run the tests' }));
	await hook(ev('b', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't' }));
	const frame = await next((m) => m.type === 'entry' && m.session === 'b' && m.entry.kind === 'tool');
	assert.ok(Date.now() - sent < 1000);
	assert.equal(frame.entry.input.command, 'npm test');

	const { sessions } = await api('GET', '/api/agents/sessions');
	const b = sessions.find((s) => s.id === 'b');
	assert.deepEqual([b.title, b.state, b.agent], ['Run the tests', 'running', 'claude']);
	const page = await api('GET', '/api/agents/timeline', { query: { session: 'b', after: 1 } });
	assert.deepEqual(page.entries.map((e) => e.kind), ['tool']);
	await assert.rejects(api('GET', '/api/agents/timeline', { query: { session: 'nope' } }), { status: 404 });
	ws.close();
});

test('timeline pages back from the newest entries', async () => {
	for (let i = 0; i < 5; i++) await hook(ev('pg', 'UserPromptSubmit', { prompt: `p${i}` }));
	const all = (await api('GET', '/api/agents/timeline', { query: { session: 'pg' } })).entries.map((e) => e.seq);
	const last = await api('GET', '/api/agents/timeline', { query: { session: 'pg', limit: 2 } });
	assert.deepEqual(last.entries.map((e) => e.seq), all.slice(-2));
	assert.equal(last.more, true);
	const older = await api('GET', '/api/agents/timeline', { query: { session: 'pg', limit: 2, before: last.entries[0].seq } });
	assert.deepEqual(older.entries.map((e) => e.seq), all.slice(-4, -2));
	const oldest = await api('GET', '/api/agents/timeline', { query: { session: 'pg', limit: 50, before: older.entries[0].seq } });
	assert.equal(oldest.more, false);
	assert.equal((await api('GET', '/api/agents/timeline', { query: { session: 'pg' } })).more, false);
});

test('a permission held by the hook is answered from the phone', async () => {
	const { ws, next } = await watch();
	const held = hook(ev('c', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }));
	const { request } = await next((m) => m.type === 'request' && m.request.session === 'c');
	await api('POST', '/api/agents/answer', { body: { request: request.id, behavior: 'allow' } });
	const res = await held;
	assert.deepEqual(await res.json(), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
	await assert.rejects(api('POST', '/api/agents/answer', { body: { request: request.id, behavior: 'deny' } }), { status: 409 });
	ws.close();
});

test('a Codex approval stays answerable when another Bash command in the turn finishes', { timeout: 5000 }, async (t) => {
	const session = 'parallel-bash';
	const { ws, frames, next } = await watch();
	const abort = new AbortController();
	t.after(() => { abort.abort(); ws.terminate(); });
	ws.send(JSON.stringify({ type: 'presence', foreground: true, session }));
	for (let i = 0; i < 100 && !server.clientShows({ session }); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(server.clientShows({ session }), true);

	const query = { agent: 'codex' };
	const tool = { turn_id: 'turn', tool_name: 'Bash' };
	const held = hook(ev(session, 'PermissionRequest', { ...tool, tool_input: { command: 'pwd' } }), { query, signal: abort.signal }).catch(() => null);
	const { request } = await next((m) => m.type === 'request' && m.request.session === session);
	for (const name of ['PostToolUse', 'PostToolUseFailure']) {
		await hook(ev(session, name, { ...tool, tool_use_id: name, tool_input: { command: 'ls' } }), { query });
	}
	await next((m) => m.type === 'entry' && m.session === session && m.entry.toolUseId === 'PostToolUseFailure');
	assert.equal(frames.some((m) => m.type === 'request_resolved' && m.request === request.id), false);
	const { sessions } = await api('GET', '/api/agents/sessions');
	assert.equal(sessions.find((s) => s.id === session).state, 'waiting');

	await api('POST', '/api/agents/answer', { body: { request: request.id, behavior: 'deny' } });
	assert.deepEqual(await (await held).json(), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } });
});

test('the hook going away withdraws the request', async () => {
	const { ws, next } = await watch();
	const abort = new AbortController();
	const held = hook(ev('d', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }), { signal: abort.signal });
	const { request } = await next((m) => m.type === 'request' && m.request.session === 'd');
	abort.abort();
	await held.catch(() => {});
	const resolved = await next((m) => m.type === 'request_resolved' && m.request === request.id);
	assert.deepEqual([resolved.outcome, resolved.by], ['withdrawn', 'computer']);
	ws.close();
});

test('presence frames say what a client shows', async (t) => {
	const { ws } = await watch();
	t.after(() => ws.close());
	// Waits (on a loaded machine too) for the server to show what the frame says.
	const until = async (shown) => {
		for (const end = Date.now() + 5000; !shown() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
	};
	const say = (frame, shown) => {
		ws.send(JSON.stringify({ type: 'presence', ...frame }));
		return until(shown);
	};
	assert.equal(server.clientInForeground(), false);
	await say({ foreground: true }, () => server.clientInForeground());
	assert.equal(server.clientShows({ session: 'any' }), true, 'an older app shows everything');
	await say({ foreground: true, session: 's1', builds: false }, () => !server.clientShows({ session: 's2' }));
	assert.equal(server.clientShows({ session: 's1' }), true);
	assert.equal(server.clientShows({ session: 's2' }), false);
	assert.equal(server.clientShows({ builds: true }), false);
	await say({ foreground: true, session: null, builds: true }, () => server.clientShows({ builds: true }));
	assert.equal(server.clientShows({ session: 's1' }), false);
	assert.equal(server.clientShows({ builds: true }), true);
	await say({ foreground: false }, () => !server.clientInForeground());
	assert.equal(server.clientInForeground(), false);
	await say({ foreground: true, session: 's1' }, () => server.clientShows({ session: 's1' }));
	ws.close();
	await until(() => !server.clientShows({ session: 's1' }));
	assert.equal(server.clientShows({ session: 's1' }), false, 'a closed socket shows nothing');
});

test('Codex approval stays on the phone when it opens during the computer activity check', { timeout: 5000 }, async (t) => {
	const probeStarted = Promise.withResolvers();
	const computerActive = Promise.withResolvers();
	const local = createAgentServer({
		token, root, hookSecret,
		pushOptions: { userActive: () => { probeStarted.resolve(); return computerActive.promise; } },
	});
	await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
	const origin = `http://127.0.0.1:${local.address().port}`;
	const { ws, next } = await watch(origin);
	const abort = new AbortController();
	t.after(() => { abort.abort(); computerActive.resolve(true); ws.terminate(); local.close(); });
	const held = fetch(`${origin}/api/agents/hook?agent=codex`, {
		method: 'POST', headers: { [HOOK_SECRET_HEADER]: hookSecret }, signal: abort.signal,
		body: JSON.stringify(ev('approval', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pwd' } })),
	}).catch(() => null);
	await probeStarted.promise;
	ws.send(JSON.stringify({ type: 'presence', foreground: true, session: 'approval' }));
	for (let i = 0; i < 100 && !local.clientInForeground(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(local.clientInForeground(), true);
	computerActive.resolve(true);
	const { request } = await next((frame) => frame.type === 'request' && frame.request.session === 'approval');
	assert.equal((await fetch(`${origin}/api/agents/answer`, {
		method: 'POST', headers: bearer, body: JSON.stringify({ request: request.id, behavior: 'deny' }),
	})).status, 200);
	assert.equal((await held).status, 200);
});

test('terminals tell coding agents where they run, and link sessions to them', async () => {
	const url = new URL(TERMINAL_WS_PATH, baseUrl.replace(/^http/, 'ws'));
	url.searchParams.set('cwd', root);
	const term = new WebSocket(url, { headers: bearer });
	let id;
	let output = '';
	term.on('message', (data, isBinary) => {
		if (isBinary) output += data.toString();
		else if (JSON.parse(data.toString()).type === 'session') id = JSON.parse(data.toString()).id;
	});
	await new Promise((r) => term.once('open', r));
	// Terminals run PowerShell on Windows, which reads the environment as $env:NAME.
	const env = isWindows ? '$env:' : '$';
	term.send(JSON.stringify({ type: 'input', data: `echo "bin=${env}CODEREMOTE_HOOK_BIN port=${env}CODEREMOTE_AGENT_PORT term=${env}CODEREMOTE_TERM_ID"\r` }));
	const deadline = Date.now() + 5000;
	while (!/port=\d+ term=[0-9a-f-]{36}/.test(output) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	const [, port, termId] = output.match(/port=(\d+) term=([0-9a-f-]{36})/);
	assert.match(output, /bin=\/opt\/coderemote\/bin\/coderemote\.js port=/);
	assert.equal(Number(port), server.address().port);
	assert.equal(termId, id);

	await hook(ev('e', 'SessionStart'), { query: { terminal: termId } });
	assert.equal((await api('GET', '/api/agents/sessions')).sessions.find((s) => s.id === 'e').terminal, termId);
	// An unknown terminal id is not trusted.
	await hook(ev('f', 'SessionStart'), { query: { terminal: 'bogus' } });
	assert.equal((await api('GET', '/api/agents/sessions')).sessions.find((s) => s.id === 'f').terminal, null);

	await api('DELETE', '/api/term', { query: { id: termId } });
	const until = Date.now() + 5000;
	while ((await api('GET', '/api/agents/sessions')).sessions.find((s) => s.id === 'e').state !== 'ended' && Date.now() < until) {
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.equal((await api('GET', '/api/agents/sessions')).sessions.find((s) => s.id === 'e').state, 'ended');
	term.close();
});

test('the session list is saved as it changes and read back when the agent starts again', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-saved-'));
	let saved = null;
	const store = { load: () => saved ?? [], save: (s) => (saved = s) };
	const first = createAgentServer({ token, root: dir, hookSecret, sessionStore: store });
	await new Promise((r) => first.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${first.address().port}`;
	await fetch(`${url}/api/agents/hook`, {
		method: 'POST',
		headers: { [HOOK_SECRET_HEADER]: hookSecret },
		body: JSON.stringify({ session_id: 'kept', cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: 'Remember me' }),
	});
	// Saved shortly after it changes, or on the way out.
	first.saveAgentSessions();
	first.close();
	assert.deepEqual(saved.map((s) => [s.id, s.title]), [['kept', 'Remember me']]);

	const second = createAgentServer({ token, root: dir, hookSecret, sessionStore: store });
	await new Promise((r) => second.listen(0, '127.0.0.1', r));
	const res = await fetch(`http://127.0.0.1:${second.address().port}/api/agents/sessions`, { headers: { authorization: `Bearer ${token}` } });
	assert.deepEqual((await res.json()).sessions.map((s) => [s.id, s.title, s.state]), [['kept', 'Remember me', 'idle']]);
	second.close();
	await fs.rm(dir, { recursive: true, force: true });
});
