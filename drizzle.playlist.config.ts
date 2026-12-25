// SPDX-License-Identifier: MIT
import { defineConfig } from 'drizzle-kit';

// The operator's review ledger has a separate replay domain and migration history.
export default defineConfig({
	schema: './src/lib/server/db/playlist-review-schema.ts',
	out: './drizzle/playlist-review',
	dialect: 'sqlite',
	strict: true,
	verbose: true
});
