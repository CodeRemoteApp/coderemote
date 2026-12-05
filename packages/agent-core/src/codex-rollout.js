// Codex's hooks report the prompt, tools and final reply, but not what Codex says in between or
// what a patch did, nor a turn that failed (Stop doesn't run then). Its rollout file (the hook's
// `transcript_path`) has them, as `item_completed` and `task_complete` events. The format is
// Codex's own and undocumented, so this follows only those and ignores anything else.
import fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { readTranscriptTail } from './transcript.js';

const POLL = 1000;
const READ_SIZE = 1024 * 1024;

/** User-facing text from Codex's stored messages, excluding injected instructions and context. */
export function codexMessage(record) {
	const p = record?.payload;
	if (record?.type !== 'response_item' || p?.type !== 'message' || !Array.isArray(p.content)) return null;
	if (p.role !== 'user' && p.role !== 'assistant') return null;
	const isUser = p.role === 'user';
	const text = p.content.filter((part) => part?.type === (isUser ? 'input_text' : 'output_text') && typeof part.text === 'string')
		.map((part) => part.text.trim())
		.filter((part) => part && (!isUser || (!part.startsWith('<') && !part.startsWith('# AGENTS.md'))))
		.join('\n');
	return text ? { time: Date.parse(record.timestamp) || 0, kind: isUser ? 'prompt' : 'assistant', text } : null;
}

function rolloutTurnId(record, current) {
	const payload = record?.payload;
	return typeof payload?.turn_id === 'string' ? payload.turn_id : current;
}

/**
 * The same reply as Codex's rollout, hooks and stored messages each give it: they join and trim
 * a message's parts differently.
 */
export function sameReply(a, b) {
	return a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
}

/**
 * Codex stores messages alongside potentially large tool payloads. Read a bounded tail. `end` is
 * missing when the file can't be read, so nothing follows it from an offset it never had.
 */
export async function readRollout(file, limit = 500) {
	const tail = await readTranscriptTail(file, 8 * 1024 * 1024);
	const entries = [];
	const settings = {};
	let turnId;
	for (const line of (tail?.text ?? '').split('\n')) {
		try {
			const record = JSON.parse(line);
			turnId = rolloutTurnId(record, turnId);
			Object.assign(settings, codexSettings(record));
			const entry = codexMessage(record) ?? storedCodexReply(record);
			const previous = entries.at(-1);
			if (entry && !(entry.kind === 'assistant' && previous?.kind === 'assistant' &&
				sameReply(entry.text, previous.text) && previous.turnId === turnId)) {
				entries.push(turnId ? { ...entry, turnId } : entry);
			}
		} catch {}
	}
	const partial = tail?.text.slice(tail.text.lastIndexOf('\n') + 1) ?? '';
	return Object.assign(entries.slice(-limit), {
		...(tail ? { end: Math.max(0, tail.end - Buffer.byteLength(partial)) } : {}),
		settings,
		turnId,
	});
}

function storedCodexReply(record) {
	if (record?.type !== 'event_msg') return null;
	const p = record.payload;
	const text = p?.type === 'item_completed' && p.item?.type === 'AgentMessage' ? codexItem(p.item)?.text
		: p?.type === 'task_complete' ? p.last_agent_message : null;
	return typeof text === 'string' && text.trim()
		? { time: Date.parse(record.timestamp) || 0, kind: 'assistant', text: text.trim() } : null;
}

function codexSettings(record) {
	const p = record?.payload;
	const config = record?.type === 'turn_context' ? p
		: record?.type === 'event_msg' && p?.type === 'thread_settings_applied' ? p.thread_settings : null;
	if (!config) return null;
	const fields = {};
	for (const [key, value] of Object.entries({
		model: config.model,
		reasoningEffort: config.reasoning_effort ?? config.effort,
		permissionProfile: config.active_permission_profile?.id ?? config.sandbox_policy?.type,
	})) {
		if (typeof value === 'string' && value) fields[key] = value;
	}
	return fields;
}

/** The timeline fields an `item_completed` item stands for, or null. */
export function codexItem(item) {
	if (!item || typeof item !== 'object') return null;
	if (item.type === 'AgentMessage') {
		const text = (item.content ?? []).filter((c) => typeof c?.text === 'string').map((c) => c.text).join('\n').trim();
		return text ? { kind: 'assistant', text } : null;
	}
	if (item.type === 'FileChange' && item.changes && typeof item.changes === 'object') {
		const verbs = { add: 'Added', update: 'Updated', delete: 'Deleted' };
		const lines = Object.entries(item.changes).map(([file, change]) => `${verbs[change?.type] ?? 'Changed'} ${file}`);
		return { kind: 'tool_result', toolUseId: item.id ?? null, output: lines.join('\n'), error: false };
	}
	// Commands report their output under one of these, depending on the Codex version.
	const output = item.aggregated_output ?? item.aggregatedOutput ?? item.output;
	if (typeof item.id === 'string' && typeof output === 'string') {
		const code = item.exit_code ?? item.exitCode;
		return { kind: 'tool_result', toolUseId: item.id, output, error: typeof code === 'number' && code !== 0 };
	}
	return null;
}

/**
 * Follows a rollout file from its current end, calling `onItem` with each completed item and
 * `onTurnEnd` with the error message of each turn that ends (null when it ended normally).
 */
export class RolloutTail {
	#file;
	#offset = null;
	#partial = '';
	#decoder = new StringDecoder('utf8');
	#reading = null;
	#timer = null;
	#onItem;
	#onTurnEnd;
	#onMessage;
	#onSettings;
	#turnId;

	constructor(file, onItem, onTurnEnd = () => {}, { offset = null, turnId, onMessage = () => {}, onSettings = () => {} } = {}) {
		this.#file = file;
		this.#offset = offset;
		this.#turnId = turnId;
		this.#onItem = onItem;
		this.#onTurnEnd = onTurnEnd;
		this.#onMessage = onMessage;
		this.#onSettings = onSettings;
		this.#timer = setInterval(() => this.poll().catch(() => {}), POLL);
		this.#timer.unref?.();
	}

	poll() {
		return this.#reading ??= this.#read().finally(() => { this.#reading = null; });
	}

	async catchUp() {
		// An outstanding poll can have captured the file size before the latest hook.
		if (this.#reading) await this.#reading;
		await this.poll();
	}

	async #read() {
		const handle = await fs.open(this.#file, 'r');
		try {
			const { size } = await handle.stat();
			// The first look only notes where the file ends: what came before is history.
			if (this.#offset === null || size < this.#offset) {
				this.#offset = size;
				this.#partial = '';
				this.#decoder = new StringDecoder('utf8');
				this.#turnId = undefined;
				return;
			}
			if (size === this.#offset) return;
			const buffer = Buffer.alloc(Math.min(READ_SIZE, size - this.#offset));
			while (this.#offset < size) {
				const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - this.#offset), this.#offset);
				if (!bytesRead || this.#timer === null) break;
				this.#offset += bytesRead;
				const lines = (this.#partial + this.#decoder.write(buffer.subarray(0, bytesRead))).split('\n');
				this.#partial = lines.pop();
				for (const line of lines) this.#record(line);
			}
		} finally {
			await handle.close();
		}
	}

	#record(line) {
		let record;
		try { record = JSON.parse(line); } catch { return; }
		this.#turnId = rolloutTurnId(record, this.#turnId);
		const settings = codexSettings(record);
		if (settings) this.#onSettings(settings);
		const message = codexMessage(record);
		if (message?.kind === 'assistant') this.#onMessage({ ...message, turnId: this.#turnId });
		if (record?.type !== 'event_msg') return;
		const p = record.payload;
		if (p?.type === 'item_completed') {
			if (p.item?.type === 'UserMessage' && Array.isArray(p.item.content)) {
				const text = p.item.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
				this.#onMessage({ kind: 'prompt', text, turnId: this.#turnId });
			} else this.#onItem(p.item, this.#turnId);
		} else if (p?.type === 'task_complete') {
			const error = typeof p.error?.message === 'string' ? p.error.message.trim() : '';
			const last = typeof p.last_agent_message === 'string' ? p.last_agent_message.trim() : '';
			this.#onTurnEnd(error || null, last, this.#turnId);
		}
	}

	stop() {
		clearInterval(this.#timer);
		this.#timer = null;
	}
}
