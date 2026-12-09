// SPDX-License-Identifier: MIT
// Bounded Command History / Undo-Redo Stack for Studio Timelines.

export interface HistoryCommand<T> {
	id: string;
	label: string;
	before: T;
	after: T;
	createdAt: string;
}

export class UndoRedoManager<T> {
	private undoStack: HistoryCommand<T>[] = [];
	private redoStack: HistoryCommand<T>[] = [];
	private readonly maxDepth: number;

	constructor(maxDepth = 50) {
		this.maxDepth = Math.max(5, Math.min(500, maxDepth));
	}

	push(entry: Omit<HistoryCommand<T>, 'createdAt'> & { createdAt?: string }): HistoryCommand<T> {
		const cmd: HistoryCommand<T> = {
			...entry,
			createdAt: entry.createdAt ?? new Date().toISOString()
		};
		this.undoStack.push(cmd);
		if (this.undoStack.length > this.maxDepth) {
			this.undoStack.shift();
		}
		this.redoStack = [];
		return cmd;
	}

	undo(): HistoryCommand<T> | null {
		const cmd = this.undoStack.pop();
		if (!cmd) return null;
		this.redoStack.push(cmd);
		return cmd;
	}

	redo(): HistoryCommand<T> | null {
		const cmd = this.redoStack.pop();
		if (!cmd) return null;
		this.undoStack.push(cmd);
		return cmd;
	}

	canUndo(): boolean {
		return this.undoStack.length > 0;
	}

	canRedo(): boolean {
		return this.redoStack.length > 0;
	}

	getState(): { undoDepth: number; redoDepth: number; lastUndoLabel: string | null; lastRedoLabel: string | null } {
		return {
			undoDepth: this.undoStack.length,
			redoDepth: this.redoStack.length,
			lastUndoLabel: this.undoStack.at(-1)?.label ?? null,
			lastRedoLabel: this.redoStack.at(-1)?.label ?? null
		};
	}

	clear(): void {
		this.undoStack = [];
		this.redoStack = [];
	}
}
