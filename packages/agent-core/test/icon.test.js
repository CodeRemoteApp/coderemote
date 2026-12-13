import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { IconFinder, findIcon, iconTier } from '../src/icon.js';

const roots = [];
const png = (bytes = 500) => Buffer.alloc(bytes, 1);

async function folder(files) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vsremote-icon-')));
	roots.push(root);
	for (const [rel, content] of Object.entries(files)) {
		const p = path.join(root, ...rel.split('/'));
		await fs.mkdir(path.dirname(p), { recursive: true });
		await fs.writeFile(p, content);
	}
	return root;
}

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

test('iconTier: up-front logos, then app icons, favicons, launchers, other logos', () => {
	const tier = (rel) => iconTier(rel.split('/'));
	assert.equal(tier('logo.png'), 6);
	assert.equal(tier('.github/profile/icon.png'), 6);
	assert.equal(tier('App/Assets.xcassets/AppIcon.appiconset/icon-1024.png'), 5);
	assert.equal(tier('public/favicon.ico'), 4);
	assert.equal(tier('public/apple-touch-icon.png'), 4);
	assert.equal(tier('app/src/main/res/mipmap-xxxhdpi/ic_launcher.png'), 3);
	assert.equal(tier('docs/images/logo-512.png'), 2);
	assert.equal(tier('logo.svg'), 0, 'clients cannot draw SVG');
	assert.equal(tier('src/screenshot.png'), 0);
	assert.equal(tier('logout.png'), 0);
});

test('findIcon: the best tier wins, then the shallowest, then a plain variant, then the largest', async () => {
	const root = await folder({
		'public/favicon.ico': png(),
		'docs/logo.png': png(),
		'.github/logo-dark.png': png(900),
		'.github/logo.png': png(400),
	});
	const icon = await findIcon(root);
	assert.equal(icon.path, '.github/logo.png');
	assert.equal(icon.size, 400);
	assert.equal(typeof icon.mtime, 'number');
});

test('findIcon: skips dependencies, build output, hidden folders and odd sizes', async () => {
	const root = await folder({
		'node_modules/pkg/logo.png': png(),
		'build/icon.png': png(),
		'.cache/logo.png': png(),
		'tiny/logo.png': png(10),
		'huge/logo.png': png(3 * 1024 * 1024),
	});
	assert.equal(await findIcon(root), null);
});

test('findIcon: finds an app icon deep in a repository inside the folder', async () => {
	const root = await folder({
		'app-ios/apps/ios/App/Assets.xcassets/AppIcon.appiconset/small.png': png(300),
		'app-ios/apps/ios/App/Assets.xcassets/AppIcon.appiconset/large.png': png(3000),
		'web/public/favicon.ico': png(),
	});
	assert.equal((await findIcon(root)).path, 'app-ios/apps/ios/App/Assets.xcassets/AppIcon.appiconset/large.png');
});

test('IconFinder: one walk at a time, kept until it goes stale', async () => {
	let walks = 0;
	const finder = new IconFinder('/x', {
		ttlMs: 60_000,
		find: async () => {
			walks++;
			return { path: 'logo.png', size: 500, mtime: 1 };
		},
	});
	const [a, b] = await Promise.all([finder.current(), finder.current()]);
	assert.deepEqual(a, b);
	assert.equal((await finder.current()).path, 'logo.png');
	assert.equal(walks, 1);
	finder.at -= 120_000;
	await finder.current();
	await finder.pending;
	assert.equal(walks, 2);
});

test('IconFinder: the first answer waits only so long for a slow walk', async () => {
	const finder = new IconFinder('/x', { find: () => new Promise(() => {}) });
	assert.equal(await finder.current({ waitMs: 20 }), null);
});
