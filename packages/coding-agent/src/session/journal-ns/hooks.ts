/**
 * Test hooks of the journal namespace module: named points where a test stops a child process, and factories a test
 * counts. Production code never sets them; each hook defaults to doing nothing.
 */
import type { Transform } from "node:stream";

export interface JournalNsHooks {
	/** The private stage ID of the next `createStage` (a test forces a collision with it). */
	stageId?(): string;
	/** The gunzip stream that sealing with `decode: "gzip"` streams through (a test counts its calls). */
	gunzip?(): Transform;
}

let current: JournalNsHooks = {};

export function journalNsHooks(): JournalNsHooks {
	return current;
}

/** Tests only: replace the hooks; `undefined` removes them all. */
export function __setJournalNsHooksForTests(hooks: JournalNsHooks | undefined): void {
	current = hooks ?? {};
}
