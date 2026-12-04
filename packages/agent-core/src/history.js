// Earlier conversations of a coding agent in a folder, for a client to pick one to resume: read
// from the agent's own session files, which are undocumented, so anything unexpected is skipped.
// See PROTOCOL.md, "History".
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { HttpError } from './sandbox.js';
import { codexMessage } from './codex-rollout.js';

const LIMIT = 50;
const RECENT_LIMIT = 5;
const HEAD_BYTES = 128 * 1024;
const CODEX_PREVIEW_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 64 * 1024;
const MAX_TITLE = 80;

/** `length` bytes of `file` from `position` (negative: from the end), as text. */
async function slice(file, position, length) {
	let handle;
	try {
		handle = await fs.open(file, 'r');
		const { size } = await handle.stat();
		const start = position < 0 ? Math.max(0, size + position) : position;
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(length, size)), 0, Math.min(length, size), start);
		return buffer.subarray(0, bytesRead).toString('utf8');
	} catch {
		return '';
	} finally {
		await handle?.close();
	}
}

/** The JSON records among `text`'s lines; a line cut off at either end is skipped. */
function records(text) {
	const out = [];
	for (const line of text.split('\n')) {
		try {
			const record = JSON.parse(line);
			if (record && typeof record === 'object') out.push(record);
		} catch {}
	}
	return out;
}

function titleOf(text) {
	const line = String(text).trim().split('\n')[0].trim();
	return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
}

/** A prompt typed by the user, not a record Claude Code adds around slash commands. */
function typedPrompt(record) {
	if (record.type !== 'user' || record.isMeta || record.isSidechain) return null;
	const content = record.message?.content;
	const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find((c) => c?.type === 'text')?.text : null;
	if (typeof text !== 'string') return null;
	const t = text.trim();
	return t && !t.startsWith('<') && !t.startsWith('[Request interrupted') ? t : null;
}

const claudeFolder = (cwd) => path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
const hasClaudeCwd = (r) => !r.isSidechain && typeof r.cwd === 'string' && path.isAbsolute(r.cwd);

async function directoryEntries(dir) {
	try {
		return await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

async function transcriptFile(file) {
	try {
		const { mtimeMs, size } = await fs.stat(file);
		return { file, mtimeMs, size };
	} catch {
		return null;
	}
}

/** Claude Code keeps a folder's conversations in `~/.claude/projects/<encoded path>`. */
async function claudeHistory(claudeHome, cwd, recent) {
	const projects = path.join(claudeHome, 'projects');
	const folder = claudeFolder(cwd);
	const prefixes = recent ? [folder, claudeFolder(recent.realRoot)] : [];
	const folders = recent
		? (await directoryEntries(projects)).filter((entry) => entry.isDirectory() && prefixes.some((prefix) =>
			entry.name === prefix || entry.name.startsWith(`${prefix}-`))).map((entry) => entry.name)
		: [folder];
	const entries = await Promise.all(folders.map(async (name) => {
		const dir = path.join(projects, name);
		return (await directoryEntries(dir)).filter((entry) => entry.name.endsWith('.jsonl') &&
			(entry.isFile() || (!recent && entry.isSymbolicLink())))
			.map((entry) => path.join(dir, entry.name));
	}));
	const files = [];
	for (const file of entries.flat()) {
		const stat = await transcriptFile(file);
		if (stat) files.push(stat);
	}
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const out = [];
	for (const f of files) {
		if (out.length >= (recent ? RECENT_LIMIT : LIMIT)) break;
		const id = path.basename(f.file, '.jsonl');
		if (recent && (!recent.accepts(id) || out.some((entry) => entry.id === id))) continue;
		const tail = records(await slice(f.file, -TAIL_BYTES, TAIL_BYTES));
		// A name given with /rename wins over the one Claude Code made up.
		const named = tail.findLast((r) => r.type === 'custom-title' && r.customTitle)?.customTitle
			?? tail.findLast((r) => r.type === 'ai-title' && r.aiTitle)?.aiTitle;
		const head = !named || recent ? records(await slice(f.file, 0, HEAD_BYTES)) : [];
		const prompt = named ? null : head.map(typedPrompt).find(Boolean);
		// Nothing was ever asked in it: not worth resuming.
		if (!named && !prompt) continue;
		// The encoded directory is lossy. Only the transcript can identify its actual project.
		const originalCwd = recent && (head.find(hasClaudeCwd)?.cwd ?? tail.find(hasClaudeCwd)?.cwd);
		const resolvedCwd = recent ? await recent.resolveDirectory(originalCwd) : null;
		if (recent && !resolvedCwd) continue;
		out.push({
			id,
			title: titleOf(named ?? prompt),
			updatedAt: Math.round(f.mtimeMs),
			branch: tail.findLast((r) => typeof r.gitBranch === 'string')?.gitBranch ?? null,
			size: f.size,
			...(resolvedCwd ? { cwd: resolvedCwd } : {}),
		});
	}
	return out;
}

async function codexNames(codexHome) {
	const names = new Map();
	try {
		for (const r of records(await fs.readFile(path.join(codexHome, 'session_index.jsonl'), 'utf8'))) {
			if (typeof r.id === 'string' && typeof r.thread_name === 'string') names.set(r.id, r.thread_name);
		}
	} catch {}
	return names;
}

/** Codex keeps rollouts in `~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`. */
async function rolloutFiles(codexHome, id) {
	const files = [];
	const walk = async (dir, depth) => {
		for (const e of await directoryEntries(dir)) {
			const p = path.join(dir, e.name);
			if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
			else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
				if (id && !e.name.endsWith(`-${id}.jsonl`)) continue;
				const stat = await transcriptFile(p);
				if (stat) files.push(stat);
			}
		}
	};
	await walk(path.join(codexHome, 'sessions'), 0);
	return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function* rolloutHead(file) {
	// Context files and images can push the first prompt far past the metadata. Read lines until
	// we find it, with a limit for damaged files and conversations with no user messages.
	const input = createReadStream(file, { encoding: 'utf8', end: CODEX_PREVIEW_BYTES - 1 });
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			const [record] = records(line);
			if (record) yield record;
		}
	} catch {} finally {
		lines.close();
		input.destroy();
	}
}

function interactiveCodex(meta) {
	// Guardian review and other subagents have their own rollouts, often with a title and
	// synthetic user messages. Codex's own picker defaults to interactive CLI and editor threads.
	return !meta.parent_thread_id && (meta.source == null || meta.source === 'cli' || meta.source === 'vscode');
}

async function codexPreview(file, names, directory) {
	let meta;
	let cwd;
	for await (const record of rolloutHead(file)) {
		if (!meta) {
			meta = record.payload;
			if (record.type !== 'session_meta' || typeof meta?.id !== 'string' || typeof meta.cwd !== 'string') return null;
			cwd = await directory(meta);
			if (!cwd) return null;
			continue;
		}
		const message = codexMessage(record);
		if (message?.kind === 'prompt') return { meta, cwd, title: titleOf(names.get(meta.id) || message.text) };
	}
	return meta && cwd ? { meta, cwd, title: titleOf(names.get(meta.id) ?? '') } : null;
}

async function codexHistory(codexHome, cwd, recent) {
	const [files, names] = await Promise.all([rolloutFiles(codexHome), codexNames(codexHome)]);
	const want = path.resolve(cwd);
	const out = [];
	for (const f of files) {
		if (out.length >= (recent ? RECENT_LIMIT : LIMIT)) break;
		const preview = await codexPreview(f.file, names, (meta) => {
			if (!interactiveCodex(meta)) return null;
			if (!recent) return path.resolve(meta.cwd) === want ? want : null;
			if (!recent.accepts(meta.id) || out.some((entry) => entry.id === meta.id)) return null;
			return recent.resolveDirectory(meta.cwd);
		});
		if (!preview?.title) continue;
		const { meta, title } = preview;
		out.push({
			id: meta.id,
			title,
			updatedAt: Math.round(f.mtimeMs),
			branch: typeof meta.git?.branch === 'string' ? meta.git.branch : null,
			size: f.size,
			...(recent ? { cwd: preview.cwd } : {}),
		});
	}
	return out;
}

/** Finds a transcript in the launch directory before the resumed agent sends its first hook. */
export async function resumeTranscript({ agent, cwd, id, claudeHome, codexHome }) {
	if (agent === 'claude') {
		const file = path.join(claudeHome, 'projects', claudeFolder(cwd), `${id}.jsonl`);
		const stored = await fs.lstat(file).catch(() => null);
		if (!stored?.isFile()) return null;
		const head = records(await slice(file, 0, HEAD_BYTES));
		const tail = records(await slice(file, -TAIL_BYTES, TAIL_BYTES));
		const recordedCwd = head.find(hasClaudeCwd)?.cwd ?? tail.find(hasClaudeCwd)?.cwd;
		const recorded = recordedCwd && await fs.realpath(recordedCwd).catch(() => null);
		if (!recorded || recorded !== await fs.realpath(cwd).catch(() => null)) return null;
		const named = tail.findLast((r) => r.type === 'custom-title' && r.customTitle)?.customTitle
			?? tail.findLast((r) => r.type === 'ai-title' && r.aiTitle)?.aiTitle;
		return { file, title: titleOf(named ?? head.map(typedPrompt).find(Boolean) ?? '') };
	}
	const [files, names] = await Promise.all([rolloutFiles(codexHome, id), codexNames(codexHome)]);
	for (const { file } of files) {
		const preview = await codexPreview(file, names, (meta) => meta.id === id && path.resolve(meta.cwd) === cwd ? cwd : null);
		if (!preview) continue;
		if (!interactiveCodex(preview.meta)) throw new HttpError(400, 'This Codex session is an internal or non-interactive thread.');
		return { file, title: preview.title };
	}
	return null;
}

/**
 * Up to 50 earlier conversations of `agent` in `cwd`, most recent first:
 * `{ id, title, updatedAt, branch, size }`, `id` being what launching with `resume` takes.
 */
export async function listHistory({ agent, cwd, home, claudeHome = path.join(home, '.claude'), codexHome = path.join(home, '.codex') }) {
	return agent === 'codex' ? codexHistory(codexHome, cwd) : claudeHistory(claudeHome, cwd);
}

/** The most recent resumable conversations of both agents in the shared folder and its descendants. */
export async function listRecentConversations({ sandbox, claudeHome, codexHome, canResume }) {
	const resolved = new Map();
	const resolveDirectory = (cwd) => {
		if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
		if (!resolved.has(cwd)) {
			const directory = sandbox.resolve(cwd).then(async (dir) => (await fs.stat(dir)).isDirectory() ? dir : null);
			resolved.set(cwd, directory.catch(() => null));
		}
		return resolved.get(cwd);
	};
	const recent = {
		realRoot: sandbox.realRoot,
		resolveDirectory,
		accepts: (id) => isResumeId(id) && canResume(id),
	};
	const [claude, codex] = await Promise.all([
		claudeHistory(claudeHome, sandbox.root, recent),
		codexHistory(codexHome, sandbox.root, recent),
	]);
	return [
		...claude.map((entry) => ({ ...entry, agent: 'claude' })),
		...codex.map((entry) => ({ ...entry, agent: 'codex' })),
	].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function isResumeId(id) {
	return typeof id === 'string' && /^[0-9a-f-]{8,64}$/i.test(id);
}
