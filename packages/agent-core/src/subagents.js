// A Claude Code session's subagents: each runs as a conversation of its own, written next to the
// session's transcript in `<session>/subagents/agent-<id>.jsonl`, with what started it in
// `agent-<id>.meta.json`. The format is Claude Code's own and undocumented; anything unexpected
// is skipped.
import fs from 'node:fs/promises';
import path from 'node:path';
import { entriesOf } from './transcript.js';

const MAX_TEXT = 16 * 1024;
const MAX_READ = 8 * 1024 * 1024;
const MAX_ENTRIES = 500;
// The scan for nested subagents' parents reads each transcript only up to this much.
const MAX_SCAN = 32 * 1024 * 1024;
// Entries of one record get consecutive seqs after the record's byte offset times this.
const PER_RECORD = 64;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export const isSubagentId = (id) => typeof id === 'string' && ID.test(id);

/** The folder holding a session transcript's subagents. */
export function subagentsDir(transcript) {
	return path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'subagents');
}

async function readJson(file) {
	try {
		return JSON.parse(await fs.readFile(file, 'utf8'));
	} catch {
		return null;
	}
}

/** The time of a transcript's first record, or null. */
async function firstTime(file) {
	let handle;
	try {
		handle = await fs.open(file, 'r');
		const buf = Buffer.alloc(64 * 1024);
		const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
		const line = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0];
		return Date.parse(JSON.parse(line).timestamp) || null;
	} catch {
		return null;
	} finally {
		await handle?.close();
	}
}

async function contains(file, needles) {
	try {
		const handle = await fs.open(file, 'r');
		try {
			const { size } = await handle.stat();
			const buf = Buffer.alloc(Math.min(size, MAX_SCAN));
			await handle.read(buf, 0, buf.length, 0);
			const text = buf.toString('utf8');
			return needles.filter((n) => text.includes(n));
		} finally {
			await handle.close();
		}
	} catch {
		return [];
	}
}

/**
 * The session's subagents, oldest first: `{ id, parentId, toolUseId, type, description, name,
 * model, finished, background, depth, startedAt, updatedAt, size }`. `parentId` is the subagent
 * that started this one, null for the session itself; `toolUseId` the call that started it there
 * (null for a skill run in the background, which no tool call starts).
 */
export async function listSubagents(transcript) {
	if (!transcript) return [];
	const dir = subagentsDir(transcript);
	let names;
	try {
		names = await fs.readdir(dir);
	} catch {
		return [];
	}
	const found = [];
	for (const name of names) {
		const match = /^agent-([A-Za-z0-9_-]{1,64})\.meta\.json$/.exec(name);
		if (!match) continue;
		const id = match[1];
		const meta = await readJson(path.join(dir, name));
		if (!meta || typeof meta !== 'object') continue;
		const file = path.join(dir, `agent-${id}.jsonl`);
		const stat = await fs.stat(file).catch(() => null);
		const str = (v) => (typeof v === 'string' && v ? v : null);
		found.push({
			id,
			parentId: null,
			toolUseId: str(meta.toolUseId),
			type: str(meta.agentType),
			description: str(meta.description),
			name: str(meta.name),
			model: str(meta.model),
			finished: meta.finished === true,
			background: meta.requestShape === 'background',
			depth: Number.isInteger(meta.spawnDepth) && meta.spawnDepth > 0 ? meta.spawnDepth : 1,
			startedAt: (stat && (await firstTime(file))) ?? (stat ? Math.round(stat.birthtimeMs || stat.mtimeMs) : null),
			updatedAt: stat ? Math.round(stat.mtimeMs) : null,
			size: stat?.size ?? 0,
		});
	}
	// A nested subagent's call is in the transcript of the subagent that made it.
	const nested = found.filter((a) => a.depth > 1 && a.toolUseId);
	if (nested.length) {
		for (const candidate of found) {
			const needles = nested.filter((n) => n !== candidate && !n.parentId).map((n) => `"id":"${n.toolUseId}"`);
			if (!needles.length) continue;
			const hits = new Set(await contains(path.join(dir, `agent-${candidate.id}.jsonl`), needles));
			for (const n of nested) if (hits.has(`"id":"${n.toolUseId}"`)) n.parentId = candidate.id;
		}
	}
	return found.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

const claudeEntries = (record) => entriesOf(record, { sidechain: true });

/**
 * Timeline entries of the whole records in `buf` (read at file offset `start`) from `from` to
 * `end`, as `entriesFrom` gives them for each record.
 */
function parseRecords(buf, start, from, end, entriesFrom) {
	const entries = [];
	for (let at = from; at < end; ) {
		const nl = buf.indexOf(0x0a, at);
		const line = buf.subarray(at, nl).toString('utf8');
		const offset = start + at;
		at = nl + 1;
		if (!line.trim()) continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		let i = 0;
		for (const entry of entriesFrom(record)) {
			if (entry.kind === 'title' || entry.kind === 'model') continue;
			const { images, ...rest } = entry;
			if (rest.kind === 'tool_result' && rest.output.length > MAX_TEXT) {
				rest.output = rest.output.slice(0, MAX_TEXT);
				rest.truncated = true;
			}
			entries.push({ seq: offset * PER_RECORD + Math.min(i++, PER_RECORD - 1), ...rest });
		}
	}
	return entries;
}

const recordOf = (seq) => Math.floor(seq / PER_RECORD);

/**
 * The newest `limit` entries of the records that end by byte `endAt` (a record boundary, or the
 * file's size: a record still being written is left out), reading back as far as it takes.
 * A page never splits a record. `more` says whether older entries are left.
 */
async function readBack(handle, endAt, limit, entriesFrom) {
	for (let window = 256 * 1024; ; window *= 4) {
		const start = Math.max(0, endAt - window);
		const buf = Buffer.alloc(endAt - start);
		await handle.read(buf, 0, buf.length, start);
		// Starting mid-file lands inside a record; drop it.
		const from = start > 0 ? buf.indexOf(0x0a) + 1 : 0;
		const last = buf.lastIndexOf(0x0a);
		const end = last + 1 < from ? from : last + 1;
		const whole = start === 0 || window >= MAX_SCAN;
		if (from === 0 && start > 0 && !whole) continue;
		const all = parseRecords(buf, start, from, end, entriesFrom);
		if (all.length < limit && !whole) continue;
		let first = Math.max(0, all.length - limit);
		while (first > 0 && recordOf(all[first - 1].seq) === recordOf(all[first].seq)) first--;
		return { entries: all.slice(first), more: first > 0 || start > 0, end: start + end };
	}
}

/**
 * A subagent's timeline, in pages: the newest `limit` entries (at most 500); with `before` (the
 * `seq` of the oldest entry held) the page before it; with `after` (the `next` of an earlier
 * answer) only those written since. Entries are as in the session's timeline; `seq` grows with
 * the record's place in the file. `more` says whether older entries are left. Null when the
 * subagent isn't there.
 */
export async function readSubagent(transcript, id, options = {}) {
	if (!transcript || !isSubagentId(id)) return null;
	return readTimeline(path.join(subagentsDir(transcript), `agent-${id}.jsonl`), claudeEntries, options);
}

/** A page of the timeline in `file` (see readSubagent), with `entriesFrom` reading each record. */
export async function readTimeline(file, entriesFrom, { after = null, before = null, limit = MAX_ENTRIES } = {}) {
	limit = Math.min(Math.max(1, limit || MAX_ENTRIES), MAX_ENTRIES);
	let handle;
	try {
		handle = await fs.open(file, 'r');
	} catch {
		return null;
	}
	try {
		const { size } = await handle.stat();
		if (after !== null) {
			const start = Math.min(after, size);
			const buf = Buffer.alloc(Math.min(size - start, MAX_READ));
			await handle.read(buf, 0, buf.length, start);
			const end = buf.lastIndexOf(0x0a) + 1;
			// A record longer than one read (a pasted image) is skipped, so the ones after it still come.
			if (end === 0 && buf.length === MAX_READ) {
				const rest = await readBack(handle, size, 1, entriesFrom);
				return { entries: [], next: rest.end > start ? rest.end : start, more: false };
			}
			return { entries: parseRecords(buf, start, 0, end, entriesFrom), next: start + end, more: false };
		}
		if (before !== null) {
			const page = await readBack(handle, Math.min(recordOf(before), size), limit, entriesFrom);
			return { entries: page.entries, next: null, more: page.more };
		}
		const page = await readBack(handle, size, limit, entriesFrom);
		return { entries: page.entries, next: page.end, more: page.more };
	} finally {
		await handle.close();
	}
}
