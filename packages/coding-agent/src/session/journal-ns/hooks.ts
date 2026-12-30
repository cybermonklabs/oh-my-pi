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
	/** After `updateBindingDecision` or `replaceOwned`'s settlement commits, before it returns to its caller. */
	afterDecisionCommit?(path: string): void;
	/** The longest wait for the reservation anchor's gate, in milliseconds (a test shortens it). */
	anchorGateWaitMs?(): number;
	/** A step of a gated commit under its gates: a ready view read and checked, or a gate-only recheck (in order). */
	gatedStep?(step: "view" | "gate-only-recheck", dir: string): void;
	/** A domain read without its gate (resolution, or a gate-only ancestor the token does not cover). */
	ungatedDomainRead?(dir: string): void;
	/** After a write intent (append, title edit, replacement) is committed, before the bytes change. */
	afterWritePending?(path: string): void;
	/** After an append's or title edit's bytes are written and flushed, before their verification and settlement. */
	afterWriteBytes?(path: string): void;
	/** The positioned write of an append or title edit (`fs.writeSync`'s contract); a test returns a short count or throws. */
	journalWrite?(fd: number, bytes: Uint8Array, offset: number, length: number, position: number): number;
	/** After a read-only snapshot streamed its proof, before the version is checked again under the gate. */
	afterSnapshotRead?(path: string): void;
	/** After a retirement's `retire-pending` record is committed, before the name is unlinked. */
	afterRetireIntent?(path: string): void;
	/** After a retirement unlinked the name, before `retired` is committed. */
	afterRetireUnlink?(path: string): void;
	/** Before a retirement unlinks the name; a test throws (an errno error) to deny the unlink. */
	retireUnlink?(path: string): void;
	/** Before a link publication removes the stage's private link; a test throws to refuse the cleanup. */
	stageLinkUnlink?(path: string): void;
	/**
	 * A step of the tree ledger: the multi-scope commit's writes on file (`intent-copy`, `intent-copies`,
	 * `intent-marks`, `intent-commit`, `intent-update`, `intent-cleanup`), and the points between a check and its
	 * guarded commit or between two commits (`placement-gates`, before a placement takes its gates;
	 * `admission-checked`; `predecessor-read`, after a keyed mutation reads its predecessor; `placement-published`;
	 * `capture-flush`, after a capture reservation's file is locked, before its directory is flushed).
	 */
	treeStep?(step: string, detail: string): void;
}

let current: JournalNsHooks = {};

export function journalNsHooks(): JournalNsHooks {
	return current;
}

/** Tests only: replace the hooks; `undefined` removes them all. */
export function __setJournalNsHooksForTests(hooks: JournalNsHooks | undefined): void {
	current = hooks ?? {};
}
