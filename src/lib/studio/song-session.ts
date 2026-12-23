// SPDX-License-Identifier: MIT
import { createContext } from 'svelte';

// The studio page owns the outstanding operation across station changes.
// Never store a credential, quote, or lyrics in this session.
export interface SongSession {
	submitting: boolean;
	polling: boolean;
	unconfirmed: boolean;
	job: {
		id: string;
		projectId: string;
		sceneId: string;
		title: string;
		prompt: string;
	} | null;
}

export const [getSongSession, setSongSession] = createContext<SongSession>();
