#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Reproducible Source Code .zip Packager for Open Creator Studio.
// Runs the MIT open-source hygiene audit first, builds versioned + stable
// source ZIPs + SHA-256 checksums, and verifies expected/forbidden entries.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	createReadStream,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(REPO, 'dist');

const EXCLUDED_DIR_NAMES = new Set([
	'.git',
	'node_modules',
	'build',
	'dist',
	'.svelte-kit',
	'test-results',
	'playwright-report',
	'.ozzydev'
]);

const EXCLUDED_REL_DIRS = new Set([
	'desktop/package',
	'desktop/dist',
	'desktop/Open-Creator-Studio'
]);

const EXCLUDED_FILE_RE = /^(?:\.DS_Store|\.env(?:\.(?!example$)[^/]+)?|.*\.db(?:-shm|-wal)?)$/iu;

function run(cmd, args, options = {}) {
	const res = spawnSync(cmd, args, { cwd: REPO, encoding: 'utf8', ...options });
	if (res.error) throw res.error;
	if (res.status !== 0) {
		const detail = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
		throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status})${detail ? `: ${detail}` : ''}`);
	}
	return res;
}

function sha256File(filePath) {
	return new Promise((res, rej) => {
		const hash = createHash('sha256');
		const stream = createReadStream(filePath);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('error', rej);
		stream.on('end', () => res(hash.digest('hex')));
	});
}

function isCleanGitTree() {
	const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
	if (head.status !== 0) return false;
	const status = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' });
	if (status.status !== 0) return false;
	return status.stdout.trim().length === 0;
}

function copyCleanTree(srcDir, destDir) {
	mkdirSync(destDir, { recursive: true });
	for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
		const fullSrc = join(srcDir, entry.name);
		const rel = relative(REPO, fullSrc).split('\\').join('/');
		const fullDest = join(destDir, entry.name);

		if (entry.isDirectory()) {
			if (EXCLUDED_DIR_NAMES.has(entry.name) || EXCLUDED_REL_DIRS.has(rel)) continue;
			copyCleanTree(fullSrc, fullDest);
			continue;
		}
		if (EXCLUDED_FILE_RE.test(entry.name)) continue;

		const stat = lstatSync(fullSrc);
		if (stat.isSymbolicLink()) {
			symlinkSync(readlinkSync(fullSrc), fullDest);
		} else if (stat.isFile()) {
			copyFileSync(fullSrc, fullDest);
		}
	}
}

function zipDirectoryFallback(prefixName, outZipPath) {
	const stageRoot = join(tmpdir(), `ocs-source-zip-${process.pid}-${Date.now()}`);
	const stageTree = join(stageRoot, prefixName);
	try {
		copyCleanTree(REPO, stageTree);
		const hasZip = spawnSync('which', ['zip'], { encoding: 'utf8' }).status === 0;
		if (hasZip) {
			run('zip', ['-rq', '-y', outZipPath, prefixName], { cwd: stageRoot });
		} else {
			const pyScript = [
				'import os, sys, zipfile',
				'root, prefix, out_zip = sys.argv[1], sys.argv[2], sys.argv[3]',
				'with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as zf:',
				'    for dirpath, dirnames, filenames in os.walk(os.path.join(root, prefix)):',
				'        dirnames.sort()',
				'        for fn in sorted(filenames):',
				'            full = os.path.join(dirpath, fn)',
				'            arc = os.path.relpath(full, root)',
				'            zf.write(full, arc)'
			].join('\n');
			run('python3', ['-c', pyScript, stageRoot, prefixName, outZipPath], { cwd: stageRoot });
		}
	} finally {
		rmSync(stageRoot, { recursive: true, force: true });
	}
}

function listZipEntries(zipPath) {
	const unzip = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
	if (unzip.status === 0) {
		return unzip.stdout
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean);
	}
	const py = run('python3', [
		'-c',
		'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print("\\n".join(z.namelist()))',
		zipPath
	]);
	return py.stdout
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
}

async function main() {
	console.log('== 1. Running Open-Source License & Hygiene Audit ==');
	run(process.execPath, [join(REPO, 'scripts', 'audit-open-source.mjs')], { stdio: 'inherit' });

	const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
	const version = String(pkg.version || '').trim();
	if (!version) {
		throw new Error('package.json is missing a valid version');
	}

	const prefixName = `open-creator-studio-${version}`;
	const prefixSlash = `${prefixName}/`;
	const versionedZip = join(DIST_DIR, `open-creator-studio-${version}-source.zip`);
	const stableZip = join(DIST_DIR, 'open-creator-studio-source.zip');
	const versionedShaPath = `${versionedZip}.sha256`;
	const stableShaPath = `${stableZip}.sha256`;

	mkdirSync(DIST_DIR, { recursive: true });
	rmSync(versionedZip, { force: true });
	rmSync(stableZip, { force: true });

	console.log(`== 2. Packaging reproducible source ZIP (v${version}) ==`);
	if (isCleanGitTree()) {
		console.log(`[package-source-zip] Clean git tree detected; using git archive HEAD -> ${basename(versionedZip)}`);
		run('git', ['archive', '--format=zip', `--prefix=${prefixSlash}`, '-o', versionedZip, 'HEAD']);
	} else {
		console.log('[package-source-zip] Working tree is uncommitted or outside git; using clean fallback packager');
		zipDirectoryFallback(prefixName, versionedZip);
	}

	console.log('== 3. Verifying ZIP integrity & hygiene ==');
	const entries = listZipEntries(versionedZip);
	const entrySet = new Set(entries);

	const requiredRootFiles = ['package.json', 'install-studio.sh', 'README.md', 'LICENSE'];
	const missing = requiredRootFiles.filter((file) => !entrySet.has(`${prefixSlash}${file}`));
	if (missing.length > 0) {
		rmSync(versionedZip, { force: true });
		throw new Error(`Source ZIP missing required root files: ${missing.join(', ')}`);
	}

	const forbiddenChecks = [
		{ name: 'node_modules', re: /(?:^|\/)node_modules(?:\/|$)/u },
		{ name: '.git', re: /(?:^|\/)\.git(?:\/|$)/u },
		{ name: '.env', re: /(?:^|\/)\.env(?:\.(?!example$)[^/]+)?$/u },
		{ name: '.svelte-kit', re: /(?:^|\/)\.svelte-kit(?:\/|$)/u },
		{ name: 'root_build', re: new RegExp(`^${prefixSlash.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}build/`, 'u') },
		{ name: 'root_dist', re: new RegExp(`^${prefixSlash.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}dist/`, 'u') },
		{ name: 'desktop_package', re: new RegExp(`^${prefixSlash.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}desktop/package/`, 'u') },
		{ name: 'test_results', re: new RegExp(`^${prefixSlash.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}test-results/`, 'u') },
		{ name: 'sqlite_db', re: /\.db(?:-shm|-wal)?$/iu }
	];

	const forbiddenHits = [];
	for (const entry of entries) {
		for (const check of forbiddenChecks) {
			if (check.re.test(entry)) {
				forbiddenHits.push(`${check.name}: ${entry}`);
			}
		}
	}
	if (forbiddenHits.length > 0) {
		rmSync(versionedZip, { force: true });
		throw new Error(`Source ZIP contains forbidden paths:\n  - ${forbiddenHits.slice(0, 10).join('\n  - ')}`);
	}

	copyFileSync(versionedZip, stableZip);

	const digest = await sha256File(versionedZip);
	writeFileSync(versionedShaPath, `${digest}  ${basename(versionedZip)}\n`, 'utf8');
	writeFileSync(stableShaPath, `${digest}  ${basename(stableZip)}\n`, 'utf8');

	const sizeBytes = lstatSync(versionedZip).size;
	const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
	console.log(`✓ Source ZIP verified (${entries.length} entries, ${sizeMb} MiB)`);
	console.log(`  Versioned: ${versionedZip}`);
	console.log(`  Stable:    ${stableZip}`);
	console.log(`  SHA-256:   ${digest}`);
	if (!existsSync(versionedShaPath) || !existsSync(stableShaPath)) {
		throw new Error('Failed to write SHA-256 checksum files');
	}
}

main().catch((err) => {
	console.error(`❌ package-source-zip failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
