// A Codex session's subagents: each is a thread of its own, written to a rollout of its own in
// `<codex home>/sessions`, whose first record (`session_meta`) names the thread that started it
// (`parent_thread_id`) and how (`source.subagent`). The format is Codex's own and undocumented;
// anything unexpected is skipped.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { codexMessage } from './codex-rollout.js';
import { readTimeline } from './subagents.js';

const MAX_TEXT = 16 * 1024;
const MAX_HEAD = 1024 * 1024;
const TAIL = 256 * 1024;
// How far into a parent's rollout to look for the call that started a subagent.
const MAX_SCAN = 32 * 1024 * 1024;
const THREAD = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
// Guardian reviews (Codex checking a command before it runs) are subagents too, often dozens a
// session: they are Codex's approvals, not work the session handed off, so they aren't listed.
const HIDDEN = new Set(['guardian']);

/** The thread id a rollout file is named after, or null. */
export const codexThreadOf = (file) => THREAD.exec(file ?? '')?.[1]?.toLowerCase() ?? null;

// session_meta never changes once written: keyed by file, with null for a file that isn't a subagent.
const heads = new Map();

async function head(file) {
	if (heads.has(file)) return heads.get(file);
	const info = await readHead(file);
	if (heads.size > 5000) heads.clear();
	heads.set(file, info);
	return info;
}

/** What a subagent's rollout says about it up to its first prompt, or null if it isn't one. */
async function readHead(file) {
	const input = createReadStream(file, { encoding: 'utf8', end: MAX_HEAD - 1 });
	const lines = createInterface({ input, crlfDelay: Infinity });
	let info = null;
	try {
		for await (const line of lines) {
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!info) {
				const meta = record?.payload;
				const source = meta?.source?.subagent;
				const spawn = source?.thread_spawn;
				const parent = meta?.parent_thread_id ?? spawn?.parent_thread_id;
				if (record?.type !== 'session_meta' || typeof meta?.id !== 'string' || typeof parent !== 'string' || !source) return null;
				const type = typeof source === 'string' ? source : Object.keys(source)[0] ?? null;
				const kind = type === 'other' && typeof source.other === 'string' ? source.other : type;
				const str = (v) => (typeof v === 'string' && v ? v : null);
				info = {
					id: meta.id.toLowerCase(),
					parent: parent.toLowerCase(),
					type: kind,
					name: str(spawn?.agent_nickname ?? meta.agent_nickname),
					role: str(spawn?.agent_role ?? meta.agent_role),
					depth: Number.isInteger(spawn?.depth) && spawn.depth > 0 ? spawn.depth : null,
					startedAt: Date.parse(meta.timestamp ?? record.timestamp) || null,
					model: null,
					description: null,
				};
				continue;
			}
			const p = record?.payload;
			const model = record?.type === 'turn_context' ? p?.model
				: p?.type === 'thread_settings_applied' ? p.thread_settings?.model : null;
			if (typeof model === 'string' && model && !info.model) info.model = model;
			const prompt = codexMessage(record);
			if (prompt?.kind === 'prompt') {
				info.description = prompt.text.split('\n').find((l) => l.trim())?.trim().slice(0, 200) ?? null;
				break;
			}
			if (p?.type === 'item_completed' && p.item?.type === 'UserMessage') {
				const text = (p.item.content ?? []).map((c) => c?.text).filter((t) => typeof t === 'string').join('\n');
				const first = text.split('\n').find((l) => l.trim())?.trim();
				if (first) {
					info.description = first.slice(0, 200);
					break;
				}
			}
		}
	} catch {} finally {
		lines.close();
		input.destroy();
	}
	return info;
}

/** Whether the rollout's last turn is over: its last turn event ends one. */
async function lastTurnEnded(file, size) {
	let handle;
	try {
		handle = await fs.open(file, 'r');
		const start = Math.max(0, size - TAIL);
		const buf = Buffer.alloc(size - start);
		await handle.read(buf, 0, buf.length, start);
		const text = buf.toString('utf8');
		const at = (type) => text.lastIndexOf(`"type":"${type}"`);
		const started = at('task_started');
		return Math.max(at('task_complete'), at('turn_aborted')) > started;
	} catch {
		return false;
	} finally {
		await handle?.close();
	}
}

async function rolloutFiles(codexHome, since) {
	const files = [];
	const walk = async (dir, depth) => {
		let entries;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = path.join(dir, e.name);
			if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
			else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
				const stat = await fs.stat(p).catch(() => null);
				if (stat && stat.mtimeMs >= since) files.push({ file: p, stat });
			}
		}
	};
	await walk(path.join(codexHome, 'sessions'), 0);
	return files;
}

/** The calls in `file` whose output names one of `ids`: id → call_id. */
async function startingCalls(file, ids) {
	const found = new Map();
	if (!ids.length) return found;
	let handle;
	try {
		handle = await fs.open(file, 'r');
		const { size } = await handle.stat();
		const buf = Buffer.alloc(Math.min(size, MAX_SCAN));
		await handle.read(buf, 0, buf.length, 0);
		for (const line of buf.toString('utf8').split('\n')) {
			if (!line.includes('_output"')) continue;
			const id = ids.find((i) => !found.has(i) && line.includes(i));
			if (!id) continue;
			try {
				const p = JSON.parse(line).payload;
				if (/_call_output$/.test(p?.type ?? '') && typeof p.call_id === 'string') found.set(id, p.call_id);
			} catch {}
		}
	} catch {} finally {
		await handle?.close();
	}
	return found;
}

/**
 * The subagents of the Codex session whose rollout is `rollout`, with theirs, oldest first, in the
 * same shape as Claude Code's (see listSubagents). `id` is the subagent's thread id.
 */
export async function listCodexSubagents(rollout, codexHome) {
	const root = codexThreadOf(rollout);
	if (!root) return [];
	const since = (await fs.stat(rollout).catch(() => null))?.birthtimeMs ?? 0;
	const children = new Map();
	for (const { file, stat } of await rolloutFiles(codexHome, since - 60_000)) {
		const info = await head(file);
		if (!info || HIDDEN.has(info.type)) continue;
		children.set(info.id, { info, file, stat });
	}
	// The session's own subagents and theirs, however deep.
	const found = [];
	const files = new Map([[root, rollout]]);
	const depths = new Map([[root, 0]]);
	for (let added = true; added; ) {
		added = false;
		for (const [id, child] of children) {
			if (!depths.has(child.info.parent) || depths.has(id)) continue;
			depths.set(id, depths.get(child.info.parent) + 1);
			files.set(id, child.file);
			found.push(child);
			added = true;
		}
	}
	const calls = new Map();
	for (const [parent, file] of files) {
		const ids = found.filter((c) => c.info.parent === parent).map((c) => c.info.id);
		for (const [id, call] of await startingCalls(file, ids)) calls.set(id, call);
	}
	const out = [];
	for (const { info, file, stat } of found) {
		out.push({
			id: info.id,
			parentId: info.parent === root ? null : info.parent,
			toolUseId: calls.get(info.id) ?? null,
			type: info.role ?? info.type,
			description: info.description,
			name: info.name,
			model: info.model,
			finished: await lastTurnEnded(file, stat.size),
			background: false,
			depth: info.depth ?? depths.get(info.id),
			startedAt: info.startedAt ?? Math.round(stat.birthtimeMs || stat.mtimeMs),
			updatedAt: Math.round(stat.mtimeMs),
			size: stat.size,
		});
	}
	return out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

const textOf = (output) => {
	if (typeof output === 'string') return output;
	if (Array.isArray(output)) return output.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
	if (typeof output?.content === 'string') return output.content;
	return output == null ? '' : JSON.stringify(output);
};

/** A Codex tool call's name and input, in the shapes the timeline shows Claude Code's. */
function codexTool(p) {
	let input = p.input ?? p.arguments ?? null;
	if (typeof input === 'string' && p.type === 'function_call') {
		try {
			input = JSON.parse(input);
		} catch {}
	}
	const name = typeof p.name === 'string' ? p.name : null;
	if (['exec_command', 'shell', 'shell_command', 'local_shell'].includes(name ?? p.type) && input && typeof input === 'object') {
		const command = input.cmd ?? input.command ?? p.action?.command;
		return { name: 'Bash', input: { command: Array.isArray(command) ? command.join(' ') : String(command ?? '') } };
	}
	if (name === 'apply_patch' && typeof input === 'string') return { name, input: { command: input } };
	if (typeof input === 'string') return { name, input: { input } };
	return { name, input: input && typeof input === 'object' ? input : null };
}

/** Timeline entries of one record of a Codex rollout. */
export function* codexEntries(record) {
	const message = codexMessage(record);
	if (message) {
		yield message;
		return;
	}
	if (record?.type !== 'response_item') return;
	const p = record.payload;
	const time = Date.parse(record.timestamp) || 0;
	if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(p?.type)) {
		yield { time, kind: 'tool', toolUseId: p.call_id ?? p.id ?? null, ...codexTool(p) };
	} else if (['function_call_output', 'custom_tool_call_output'].includes(p?.type)) {
		let output = textOf(p.output);
		const truncated = output.length > MAX_TEXT;
		if (truncated) output = output.slice(0, MAX_TEXT);
		yield { time, kind: 'tool_result', toolUseId: p.call_id ?? null, name: null, output, error: false, truncated, duration: null };
	}
}

/** A page of a Codex subagent's timeline (see readSubagent); null if it isn't one of the session's. */
export async function readCodexSubagent(rollout, codexHome, id, options = {}) {
	const found = (await listCodexSubagents(rollout, codexHome)).find((a) => a.id === id?.toLowerCase());
	if (!found) return null;
	const file = [...heads].find(([, info]) => info?.id === found.id)?.[0];
	const read = file && await readTimeline(file, codexEntries, options);
	return read ? { ...read, finished: found.finished } : null;
}
