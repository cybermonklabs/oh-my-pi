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
	/** After a publication's create intent is committed, before the kernel publication. */
	afterIntent?(path: string): void;
	/** After the kernel publication, before its verification and settlement. */
	afterRename?(path: string): void;
	/** After `updateBindingDecision` commits, before it returns to its caller. */
	afterDecisionCommit?(path: string): void;
	/** The longest wait for the reservation anchor's gate, in milliseconds (a test shortens it). */
	anchorGateWaitMs?(): number;
	/** A step of a gated commit under its gates: a ready view read and checked, or a gate-only recheck (in order). */
	gatedStep?(step: "view" | "gate-only-recheck", dir: string): void;
	/** A domain read without its gate (resolution, or a gate-only ancestor the token does not cover). */
	ungatedDomainRead?(dir: string): void;
}

let current: JournalNsHooks = {};

export function journalNsHooks(): JournalNsHooks {
	return current;
}

/** Tests only: replace the hooks; `undefined` removes them all. */
export function __setJournalNsHooksForTests(hooks: JournalNsHooks | undefined): void {
	current = hooks ?? {};
}
