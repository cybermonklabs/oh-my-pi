/**
 * The spend of a root session's subagent tree from the summaries its workers publish with their journal writes
 * (`SessionStorage.readSpend`), so the status line shows the tree's total without reading any worker's transcript.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { isAdvisorTranscriptName } from "../advisor/transcript-recorder";
import { artifactsCopyPending, onArtifactsCopied, SessionManager } from "../session/session-manager";
import { artifactsTreeScope, journalIdentity } from "../session/session-storage";
import type { SessionStorageReads } from "../session/writer-lease";
import { listTranscriptTree } from "../session/session-transcript-tree";

/** Paths one `readSpend` call names at most. */
export const SPEND_PAGE_PATHS = 100;

/**
 * The billable journals of `root`'s subagent tree: every `*.jsonl` the store holds under its artifacts directory, at
 * any depth, but the root's own advisor transcripts (the status line bills those with the root). Reads the store's
 * metadata (a scoped refresh of the tree on a key-indexed store), never a journal byte.
 */
export async function listTreeJournals(storage: SessionStorageReads, root: string): Promise<string[]> {
	if (!root.endsWith(".jsonl")) return [];
	const stem = root.slice(0, -".jsonl".length);
	await storage.refresh?.(artifactsTreeScope(stem));
	const rootDir = path.resolve(stem);
	return listTranscriptTree(storage, stem).filter(
		file => !(isAdvisorTranscriptName(path.basename(file)) && path.resolve(path.dirname(file)) === rootDir),
	);
}

/**
 * The spend summary of each of `paths` (`SessionStorage.readSpend`), read in pages of {@link SPEND_PAGE_PATHS}
 * paths with a macrotask between pages: the cost, `undefined` for a journal with no valid summary, and no entry for
 * a path the store no longer holds. A page whose read fails reads each of its paths as `undefined` (unknown), never
 * as absent or as an earlier answer. A storage without `readSpend` reads every path as unknown.
 */
export async function readSpendPages(
	storage: SessionStorageReads,
	paths: readonly string[],
	shouldContinue: () => boolean = () => true,
): Promise<Map<string, number | undefined>> {
	const found = new Map<string, number | undefined>();
	if (!storage.readSpend) {
		for (const file of paths) found.set(file, undefined);
		return found;
	}
	for (let start = 0; start < paths.length; start += SPEND_PAGE_PATHS) {
		if (start > 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		}
		if (!shouldContinue()) break;
		const page = paths.slice(start, start + SPEND_PAGE_PATHS);
		try {
			for (const [file, cost] of await storage.readSpend(page)) found.set(file, cost);
		} catch (err) {
			logger.debug("Subagent spend summaries page not read", { paths: page.length, error: String(err) });
			for (const file of page) found.set(file, undefined);
		}
	}
	return found;
}

/** Delays (ms) of the re-reads of a journal after a session of this process stopped writing it. */
const HANDOFF_DELAYS_MS = [500, 2_000, 8_000, 30_000, 120_000] as const;
/** First and longest delay (ms) between two complete passes over the tree. */
const PASS_FIRST_MS = 30_000;
const PASS_MAX_MS = 300_000;

export interface SubagentSpendTrackerOptions {
	readonly root: string;
	readonly storage: SessionStorageReads;
	/** Called after a read changed what the tracker holds: the caller sums again. */
	readonly onChange: () => void;
	readonly handoffDelaysMs?: readonly number[];
	readonly passFirstMs?: number;
	readonly passMaxMs?: number;
}

/** What the tracker holds of one journal: its summary's cost (undefined: unknown), and the read that gave it. */
interface Held {
	readonly cost: number | undefined;
	readonly ticket: number;
}

/**
 * The summaries of one root's tree, kept fresh. A complete pass lists the tree and reads every journal's summary;
 * the first starts with {@link start}, and the next follow at {@link PASS_FIRST_MS}, doubling to {@link PASS_MAX_MS}
 * (back to the first delay when a pass finds a change), so a write by a writer this process cannot hear (another
 * process, an older build) is caught. A journal a session of this process stops writing ({@link noteLive}) is read
 * again when its manager settles it (`SessionManager.onJournalSettled`: a close that landed, a held write sent or
 * dropped) and on a backoff schedule.
 *
 * Each read takes a ticket when it starts; its answer for a journal replaces only an answer from an older ticket, so
 * a late read never undoes a newer one, and nothing a read answers after {@link dispose} (a root change, a switch,
 * its rollback) is kept.
 *
 * A summary is the writer's own total, so no other source wins over it but a live session's own: a journal a live
 * session of this process writes counts that session's spend, and {@link spendFor} gives none for it. A journal
 * that left the live set gives its summary for the amount once the summary can hold the last write (its manager
 * settled it, or the summary is at least the spend the caller last counted for it), and counts as exact
 * ({@link exact}) only once its manager settled it.
 */
export class SubagentSpendTracker {
	readonly root: string;
	readonly #storage: SessionStorageReads;
	readonly #onChange: () => void;
	readonly #handoffDelays: readonly number[];
	readonly #passFirst: number;
	readonly #passMax: number;
	#listed: Set<string> | undefined;
	readonly #held = new Map<string, Held>();
	/** How a journal is named here: {@link journalIdentity} of this tracker's own storage, never a caller's rule. */
	readonly #key: (file: string) => string;
	#tickets = 0;
	/**
	 * Journals a live session of this process wrote, each with the number of the pass that was next to start when it
	 * was seen (see {@link inventory}); a complete pass that started after one was seen lists it, if the tree holds it.
	 */
	readonly #seenLive = new Map<string, number>();
	#passesStarted = 0;
	/** Moved by {@link invalidate}: a pass that started under an older epoch completes no inventory. */
	#inventoryEpoch = 0;
	#live = new Set<string>();
	/** Journals that left the live set and whose manager has not settled them since. */
	readonly #pending = new Set<string>();
	readonly #timers = new Set<NodeJS.Timeout>();
	#passTimer: NodeJS.Timeout | undefined;
	#passDelay: number;
	#passing = false;
	/** A pass was asked for while one ran: it runs again once that one ends. */
	#passAgain = false;
	#started = false;
	#disposed = false;
	readonly #unsubscribe: () => void;

	constructor(options: SubagentSpendTrackerOptions) {
		this.root = options.root;
		this.#key = journalIdentity(options.storage);
		this.#storage = options.storage;
		this.#onChange = options.onChange;
		this.#handoffDelays = options.handoffDelaysMs ?? HANDOFF_DELAYS_MS;
		this.#passFirst = options.passFirstMs ?? PASS_FIRST_MS;
		this.#passMax = options.passMaxMs ?? PASS_MAX_MS;
		this.#passDelay = this.#passFirst;
		const onSettled = SessionManager.onJournalSettled(file => this.#settled(file));
		// A copy of an artifacts tree into this root ended: the tree holds what it copied now.
		const onCopied = onArtifactsCopied(file => {
			if (this.#started && path.resolve(file) === path.resolve(this.root)) void this.#pass();
		});
		this.#unsubscribe = () => {
			onSettled();
			onCopied();
		};
	}

	/** Start the complete passes over the tree. */
	start(): void {
		if (this.#started || this.#disposed) return;
		this.#started = true;
		void this.#pass();
	}

	/**
	 * The tree may hold journals the last pass did not list (the session's provenance or ownership was lost: another
	 * writer may have written its tree): no complete inventory until a pass that starts after this call completes.
	 */
	invalidate(): void {
		if (this.#disposed) return;
		this.#inventoryEpoch++;
		if (this.#listed !== undefined) {
			this.#listed = undefined;
			this.#onChange();
		}
		if (this.#started) void this.#pass();
	}

	/** The journals the last complete pass listed; undefined before the first one completes. */
	get listed(): ReadonlySet<string> | undefined {
		return this.#listed;
	}

	/**
	 * The tree's journals as this tracker knows them: those the last complete pass listed, and those a live session of
	 * this process wrote since (a worker spawned after the pass); undefined before the first complete pass. The label
	 * clears only when each of them is held {@link exact}ly.
	 */
	get inventory(): ReadonlySet<string> | undefined {
		if (!this.#listed) return undefined;
		return new Set([...this.#listed, ...this.#seenLive.keys()]);
	}

	/**
	 * The spend `file`'s summary gives in place of the spend the caller counts for it otherwise (`counted`, its
	 * registry ref's own, undefined when it counts none): undefined while a live session of this process writes it,
	 * while it has no valid summary, and, after it left the live set and before its manager settled it, while the
	 * summary is below `counted`.
	 */
	spendFor(file: string, counted: number | undefined): number | undefined {
		const key = this.#key(file);
		if (this.#live.has(key)) return undefined;
		const summary = this.#held.get(key)?.cost;
		if (summary === undefined) return undefined;
		if (this.#pending.has(key) && counted !== undefined && summary < counted) return undefined;
		return summary;
	}

	/**
	 * Whether the spend `file`'s summary gives is its journal's exactly: a valid summary, no live session of this
	 * process writes the journal, and none stopped writing it without its manager settling it since.
	 */
	exact(file: string): boolean {
		const key = this.#key(file);
		return !this.#live.has(key) && !this.#pending.has(key) && this.#held.get(key)?.cost !== undefined;
	}

	/** Every journal with a valid summary read, and its cost. */
	*summaries(): Iterable<[string, number]> {
		for (const [file, held] of this.#held) if (held.cost !== undefined) yield [file, held.cost];
	}

	/**
	 * The journals of the tree live sessions of this process write now. One that left since the last call is read
	 * again on the handoff schedule; one that came back (a revive) is live again.
	 */
	noteLive(live: ReadonlySet<string>): void {
		const keys = new Set<string>();
		for (const file of live) keys.add(this.#key(file));
		for (const key of this.#live) {
			if (keys.has(key)) continue;
			this.#pending.add(key);
			this.#scheduleHandoff(key);
		}
		for (const key of keys) this.#pending.delete(key);
		for (const key of keys) this.#seenLive.set(key, this.#passesStarted);
		this.#live = keys;
	}

	dispose(): void {
		this.#disposed = true;
		this.#unsubscribe();
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
		clearTimeout(this.#passTimer);
		this.#passTimer = undefined;
	}

	#settled(file: string): void {
		const key = this.#key(file);
		if (this.#disposed || (!this.#pending.has(key) && !this.#live.has(key))) return;
		void this.#read([key]).then(() => {
			if (this.#disposed) return;
			// The read began after the manager's last write settled: what it found holds that write.
			if (!this.#live.has(key)) this.#pending.delete(key);
			this.#onChange();
		});
	}

	#scheduleHandoff(key: string): void {
		for (const delay of this.#handoffDelays) {
			const timer = setTimeout(() => {
				this.#timers.delete(timer);
				if (!this.#pending.has(key)) return;
				void this.#read([key]).then(changed => {
					if (changed && !this.#disposed) this.#onChange();
				});
			}, delay);
			timer.unref?.();
			this.#timers.add(timer);
		}
	}

	/** One complete pass: list the tree, read every journal's summary, then schedule the next pass. */
	async #pass(): Promise<void> {
		if (this.#disposed) return;
		if (this.#passing) {
			this.#passAgain = true;
			return;
		}
		this.#passing = true;
		this.#passAgain = false;
		// Journals seen live from now on were seen after this pass began: its listing may miss them.
		const pass = this.#passesStarted++;
		const epoch = this.#inventoryEpoch;
		clearTimeout(this.#passTimer);
		this.#passTimer = undefined;
		let changed = false;
		// A copy of a tree into this root owed or under way (a fork's): what is listed now is not all it will hold.
		const copying = artifactsCopyPending(this.root);
		try {
			const listed = await listTreeJournals(this.#storage, this.root);
			if (this.#disposed) return;
			changed = await this.#read(listed);
			if (this.#disposed) return;
			const now = new Set(listed.map(file => this.#key(file)));
			// A journal no longer listed (moved or removed) holds nothing.
			for (const key of this.#held.keys()) {
				if (now.has(key) || this.#live.has(key)) continue;
				this.#held.delete(key);
			}
			if (copying || artifactsCopyPending(this.root) || epoch !== this.#inventoryEpoch) {
				if (this.#listed !== undefined) changed = true;
				this.#listed = undefined;
			} else {
				const before = this.#listed;
				if (!before || before.size !== now.size || [...now].some(file => !before.has(file))) changed = true;
				this.#listed = now;
				// A pass that started after a journal was seen live lists it if the tree holds it.
				for (const [file, seen] of this.#seenLive) if (seen <= pass) this.#seenLive.delete(file);
			}
			if (changed) this.#onChange();
		} catch (err) {
			logger.debug("Subagent spend summaries not read", { root: this.root, error: String(err) });
			// A pass that failed leaves no complete inventory: nothing holds the tree exactly.
			if (!this.#disposed && this.#listed !== undefined) {
				this.#listed = undefined;
				this.#onChange();
			}
		} finally {
			this.#passing = false;
		}
		if (this.#disposed) return;
		if (this.#passAgain) {
			void this.#pass();
			return;
		}
		this.#passDelay = changed ? this.#passFirst : Math.min(this.#passDelay * 2, this.#passMax);
		this.#passTimer = setTimeout(() => {
			this.#passTimer = undefined;
			void this.#pass();
		}, this.#passDelay);
		this.#passTimer.unref?.();
	}

	/**
	 * Read the summaries of `paths` and keep each answer newer than what the tracker holds. Returns whether any held
	 * cost changed. A failed page reads its paths as unknown ({@link readSpendPages}).
	 */
	async #read(paths: readonly string[]): Promise<boolean> {
		if (paths.length === 0 || this.#disposed) return false;
		const ticket = ++this.#tickets;
		let found: Map<string, number | undefined>;
		try {
			found = await readSpendPages(this.#storage, paths, () => !this.#disposed);
		} catch (err) {
			logger.debug("Subagent spend summaries not read", { root: this.root, error: String(err) });
			found = new Map(paths.map(file => [file, undefined]));
		}
		if (this.#disposed) return false;
		let changed = false;
		for (const file of paths) {
			const key = this.#key(file);
			const held = this.#held.get(key);
			if (held && held.ticket > ticket) continue;
			if (!found.has(file)) {
				if (held) changed = true;
				this.#held.delete(key);
				continue;
			}
			const cost = found.get(file);
			if (held?.cost !== cost) changed = true;
			this.#held.set(key, { cost, ticket });
		}
		return changed;
	}
}
