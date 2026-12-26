// SPDX-License-Identifier: MIT
// Assemble & self-verify the self-contained StudioRuntime for Open Creator Studio.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'desktop', 'package', 'runtime');
const VERIFY = process.argv.includes('--verify');
const NATIVE_PACKAGES = ['better-sqlite3', 'sharp', 'drizzle-orm', 'zod'];

console.log('== 1. Building Human Creativity Studio (adapter-node) ==');
const build = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['run', 'build'], {
	cwd: REPO,
	stdio: 'inherit',
	shell: process.platform === 'win32'
});
if (build.status !== 0) process.exit(build.status ?? 1);

console.log(`== 2. Staging self-contained StudioRuntime -> ${OUT} ==`);
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(join(REPO, 'build'), join(OUT, 'build'), { recursive: true });
renameSync(join(OUT, 'build', 'index.js'), join(OUT, 'build', 'server.js'));
writeFileSync(
	join(OUT, 'build', 'index.js'),
	"process.env.BODY_SIZE_LIMIT ??= 'Infinity';\nawait import('./server.js');\n"
);
const linuxShellSrc = join(REPO, 'scripts', 'studio-linux-shell.mjs');
if (existsSync(linuxShellSrc)) {
	cpSync(linuxShellSrc, join(OUT, 'studio-linux-shell.mjs'));
}
const shadersSrc = join(REPO, 'src', 'lib', 'server', 'shaders');
if (existsSync(shadersSrc)) {
	const shadersOut = join(OUT, 'shaders');
	mkdirSync(shadersOut, { recursive: true });
	for (const file of ['lunar-v5.glsl', 'boiler-cyber-v3.glsl', 'noir-warmth-35mm.glsl', 'vhs-16mm-skate.glsl', 'gold-cel.glsl', 'monochrome-spot.glsl']) {
		const srcFile = join(shadersSrc, file);
		if (existsSync(srcFile)) cpSync(srcFile, join(shadersOut, file));
	}
}
const scriptsOut = join(OUT, 'scripts');
mkdirSync(scriptsOut, { recursive: true });
for (const scriptName of ['kokoro-tts.py', 'audio-pro-master.py', 'v5-kinetic-compositor.mjs']) {
	const srcScript = join(REPO, 'scripts', scriptName);
	if (existsSync(srcScript)) cpSync(srcScript, join(scriptsOut, scriptName));
}
const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
writeFileSync(
	join(OUT, 'package.json'),
	`${JSON.stringify(
		{
			name: pkg.name,
			version: pkg.version,
			license: pkg.license ?? 'MIT',
			type: pkg.type ?? 'module'
		},
		null,
		2
	)}\n`,
	'utf8'
);
for (const dir of ['static/fonts', 'static/assets', 'static/brand', 'drizzle']) {
	const src = join(REPO, dir);
	if (existsSync(src)) cpSync(src, join(OUT, dir), { recursive: true });
}

const MODULES = join(OUT, 'node_modules');
mkdirSync(MODULES, { recursive: true });
const seen = new Set();

function packageDir(fromDir, name) {
	const req = createRequire(join(fromDir, 'package.json'));
	for (const sub of ['package.json', 'package']) {
		try {
			return dirname(req.resolve(`${name}/${sub}`));
		} catch {
			// next
		}
	}
	try {
		let dir = dirname(req.resolve(name));
		while (dir !== dirname(dir)) {
			if (existsSync(join(dir, 'package.json'))) return dir;
			dir = dirname(dir);
		}
	} catch {
		return null;
	}
	return null;
}

function copyPackage(name, fromDir) {
	if (seen.has(name)) return;
	seen.add(name);
	cpSync(fromDir, join(MODULES, name), { recursive: true, dereference: true });
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(join(fromDir, 'package.json'), 'utf8'));
	} catch {
		return;
	}
	for (const dep of [
		...Object.keys(pkg.dependencies ?? {}),
		...Object.keys(pkg.optionalDependencies ?? {})
	]) {
		const depDir = packageDir(fromDir, dep);
		if (depDir) copyPackage(dep, depDir);
	}
}

for (const name of NATIVE_PACKAGES) {
	const dir = packageDir(REPO, name);
	if (!dir) throw new Error(`native_package_missing: ${name}`);
	copyPackage(name, dir);
}

console.log(`staged ${seen.size} native runtime packages`);

if (VERIFY) {
	const port = await new Promise((res, rej) => {
		const srv = createServer();
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			srv.close(() => res(addr.port));
		});
		srv.on('error', rej);
	});
	const scratch = join(tmpdir(), `open-creator-verify-${process.pid}`);
	mkdirSync(scratch, { recursive: true });
	const origin = `http://127.0.0.1:${port}`;
	const stagedNode = join(OUT, process.platform === 'win32' ? 'node.exe' : 'node');
	const verifyNode = existsSync(stagedNode) ? stagedNode : process.execPath;
	const child = spawn(verifyNode, [join(OUT, 'build', 'index.js')], {
		cwd: scratch,
		env: {
			...process.env,
			PORT: String(port),
			HOST: '127.0.0.1',
			ORIGIN: origin,
			OPEN_CREATOR_RUNTIME_ROOT: OUT,
			OPEN_CREATOR_DATA_DIR: scratch,
			OPEN_CREATOR_MEDIA_ROOT: join(scratch, 'media')
		},
		stdio: 'inherit'
	});
	try {
		let ok = false;
		for (let i = 0; i < 40; i++) {
			try {
				const h = await fetch(`${origin}/api/health`);
				const p = await fetch(`${origin}/api/projects`);
				const s = await fetch(`${origin}/api/shaders`);
				if (h.ok && p.ok && s.ok) {
					const health = await h.json();
					const projects = await p.json();
					const shaders = await s.json();
					const availableShaders = (shaders.shaders ?? []).filter((sh) => sh.available).length;
					if (availableShaders < 6) {
						throw new Error(`packaged_shaders_missing: expected 6, got ${availableShaders}`);
					}
					if (health.version !== pkg.version) {
						throw new Error(`packaged_version_mismatch: expected ${pkg.version}, got ${health.version}`);
					}
					console.log(
						`verified: ${origin} healthy v${health.version} (${health.platform}/${health.arch} ${health.hardwareAcceleration}, projects=${projects.projects.length}, shaders=${availableShaders}/6)`
					);
					ok = true;
					break;
				}
			} catch (err) {
				if (err instanceof Error && err.message.startsWith('packaged_shaders_missing')) throw err;
				// wait
			}
			await setTimeout(250);
		}
		if (!ok) throw new Error('runtime_verification_failed');
	} finally {
		const closed = new Promise((resolveClose) => {
			if (child.exitCode !== null || child.killed) {
				resolveClose(undefined);
				return;
			}
			child.once('close', () => resolveClose(undefined));
			globalThis.setTimeout(() => resolveClose(undefined), 3000);
		});
		child.kill('SIGTERM');
		await closed;
		try {
			rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
		} catch {
			// best-effort temp cleanup on Windows file locks
		}
	}
}
