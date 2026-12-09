// SPDX-License-Identifier: MIT
// Hexagonal architecture & monorepo boundary guardrails enforced by dependency-cruiser.

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
	forbidden: [
		{
			name: 'no-client-to-server-imports',
			comment:
				'Browser UI modules (components, studio, skins) must never import from $lib/server/*; use client-safe DTOs in $lib/studio/dto.ts instead.',
			severity: 'error',
			from: {
				path: '^src/lib/(components|studio|skins)/'
			},
			to: {
				path: '^src/lib/server/'
			}
		},
		{
			name: 'no-browser-node-builtins',
			comment: 'Client-safe src/lib/studio/* and src/lib/skins/* modules must never import node:* built-ins.',
			severity: 'error',
			from: {
				path: '^src/lib/(studio|skins)/'
			},
			to: {
				dependencyTypes: ['core']
			}
		},
		{
			name: 'no-packages-importing-app',
			comment: 'Workspace packages/* must remain independent of src/ (app layer).',
			severity: 'error',
			from: {
				path: '^packages/'
			},
			to: {
				path: '^src/'
			}
		},
		{
			name: 'no-circular-in-packages',
			comment: 'Workspace packages/* must stay acyclic.',
			severity: 'error',
			from: {
				path: '^packages/'
			},
			to: {
				circular: true
			}
		}
	],
	options: {
		tsPreCompilationDeps: false,
		tsConfig: {
			fileName: 'tsconfig.json'
		},
		doNotFollow: {
			path: ['node_modules', '\\.svelte-kit', 'build', 'dist', 'desktop/package']
		},
		exclude: {
			path: ['\\.svelte$', 'node_modules', '\\.svelte-kit', 'build', 'dist']
		},
		enhancedResolveOptions: {
			exportsFields: ['exports'],
			conditionNames: ['import', 'node', 'default']
		}
	}
};
