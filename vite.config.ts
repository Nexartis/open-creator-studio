// SPDX-License-Identifier: MIT
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			alias: { $lib: 'src/lib' },
			adapter: adapter({ out: 'build' })
		})
	],
	ssr: {
		external: ['better-sqlite3', 'sharp'],
		noExternal: [
			'@open-creator-studio/addon-cubicube-manager',
			'@open-creator-studio/agent-os',
			'@open-creator-studio/desktop-shell',
			'@open-creator-studio/media-engine',
			'@open-creator-studio/media-generation',
			'@open-creator-studio/media-timeline',
			'@open-creator-studio/platform-ports',
			'@open-creator-studio/plugin-sdk'
		]
	},
	server: {
		host: '127.0.0.1',
		port: 5185,
		strictPort: true
	}
});
