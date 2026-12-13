// The shared folder's icon: a logo, app icon or favicon found in it, which clients show next to
// the machine. A bounded walk (no links followed, build output and dependencies skipped) ranks
// the image files whose names and places make them likely to be the project's own icon.
import fs from 'node:fs/promises';
import path from 'node:path';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.ico', '.webp']);
const MAX_BYTES = 2 * 1024 * 1024;
const MIN_BYTES = 100;
const MAX_DEPTH = 6;
const MAX_DIRS = 3000;
const TIMEOUT_MS = 3000;
// Folders of dependencies, build output and caches: their icons belong to someone else.
const SKIPPED = new Set([
	'node_modules',
	'bower_components',
	'vendor',
	'Pods',
	'Carthage',
	'DerivedData',
	'build',
	'dist',
	'out',
	'target',
	'coverage',
	'venv',
	'__pycache__',
	'SourcePackages',
	'checkouts',
]);
const NAMED = /^(logo|icon|app[-_ ]?icon|avatar)(\b|[-_@.])/i;
const VARIANT = /(dark|tinted|mono|white|black|inverse|outline)/i;

/**
 * How likely a file is to be the project's icon: higher is better, 0 is not one.
 * @param {string[]} parts  the path relative to the root, split into its folders and name
 */
export function iconTier(parts) {
	const name = parts.at(-1);
	if (!IMAGE_EXTS.has(path.extname(name).toLowerCase())) return 0;
	const base = path.basename(name, path.extname(name));
	const dirs = parts.slice(0, -1);
	const named = NAMED.test(base);
	// A logo the project puts up front: at the top, or in its GitHub folder.
	if (named && (dirs.length === 0 || dirs[0] === '.github')) return 6;
	if (dirs.at(-1)?.toLowerCase().endsWith('.appiconset') && path.extname(name).toLowerCase() === '.png') return 5;
	if (/^(apple-touch-icon|favicon)/i.test(base)) return 4;
	if (/^ic_launcher$/i.test(base) && dirs.at(-1)?.startsWith('mipmap-')) return 3;
	if (named) return 2;
	return 0;
}

function better(a, b) {
	if (a.tier !== b.tier) return a.tier > b.tier;
	if (a.depth !== b.depth) return a.depth < b.depth;
	if (a.variant !== b.variant) return !a.variant;
	return a.size > b.size;
}

/**
 * The likeliest icon in `root`, `{ path, size, mtime }` with `path` relative and `/`-separated,
 * or null when nothing looks like one.
 */
export async function findIcon(root, { timeoutMs = TIMEOUT_MS } = {}) {
	const deadline = Date.now() + timeoutMs;
	let best = null;
	let queue = [[]];
	let dirs = 0;
	for (let depth = 0; queue.length && depth <= MAX_DEPTH; depth++) {
		const next = [];
		for (const rel of queue) {
			if (++dirs > MAX_DIRS || Date.now() > deadline) return best && publish(best);
			let entries;
			try {
				entries = await fs.readdir(path.join(root, ...rel), { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const parts = [...rel, entry.name];
				if (entry.isDirectory()) {
					if ((entry.name.startsWith('.') && entry.name !== '.github') || SKIPPED.has(entry.name)) continue;
					next.push(parts);
				} else if (entry.isFile()) {
					const tier = iconTier(parts);
					if (!tier || (best && tier < best.tier)) continue;
					let stat;
					try {
						stat = await fs.stat(path.join(root, ...parts));
					} catch {
						continue;
					}
					if (stat.size < MIN_BYTES || stat.size > MAX_BYTES) continue;
					const found = { parts, tier, depth, variant: VARIANT.test(entry.name), size: stat.size, mtime: stat.mtimeMs };
					if (!best || better(found, best)) best = found;
				}
			}
		}
		queue = next;
	}
	return best && publish(best);
}

function publish(found) {
	return { path: found.parts.join('/'), size: found.size, mtime: Math.round(found.mtime) };
}

/**
 * Keeps the icon found in `root` for `ttlMs`, then looks again on the next ask. A walk runs once
 * at a time; `current()` answers what is known without waiting longer than `waitMs` for it.
 */
export class IconFinder {
	constructor(root, { ttlMs = 5 * 60 * 1000, find = findIcon } = {}) {
		this.root = root;
		this.ttlMs = ttlMs;
		this.find = find;
		this.icon = null;
		this.at = 0;
		this.pending = null;
	}

	refresh() {
		this.pending ??= this.find(this.root)
			.catch(() => null)
			.then((icon) => {
				this.icon = icon;
				this.at = Date.now();
				this.pending = null;
				return icon;
			});
		return this.pending;
	}

	async current({ waitMs = 1500 } = {}) {
		if (this.at && Date.now() - this.at < this.ttlMs) return this.icon;
		const walk = this.refresh();
		// The first answer waits a little for the walk; later ones keep the last icon meanwhile.
		if (this.at) return this.icon;
		let timer;
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => resolve(this.icon), waitMs);
		});
		try {
			return await Promise.race([walk, timeout]);
		} finally {
			clearTimeout(timer);
		}
	}
}
