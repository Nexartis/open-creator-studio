// SPDX-License-Identifier: MIT
export {};

declare global {
	namespace Deno {
		interface BrowserWindowOptions {
			title?: string;
			width?: number;
			height?: number;
		}

		class BrowserWindow extends EventTarget {
			constructor(options?: BrowserWindowOptions);
			navigate(url: string | URL): Promise<void>;
			executeJs(js: string): Promise<unknown>;
			close(): void;
		}
	}
}
