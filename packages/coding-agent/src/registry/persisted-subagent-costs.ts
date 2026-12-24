/**
 * The cost of a resumed session's persisted subagent tree, and the number of agents in it the Agent Hub can show, for
 * its status line and HUD, without the roster: a walk of the root's transcript tree that registers no ref and reads no
 * transcript in full (the liveness check reads each transcript's header: its first 8 KiB, or 64 KiB for a longer
 * header line). Each transcript's direct cost and header-only verdict come from the local cost cache
 * ({@link SubagentCostCache}) where the transcript's stamp still matches. The others are read in the background from
 * 50 ms after the walk, one at a time: first a probe of each one's head for the verdict, then each one in full,
 * smallest first, and the results cached, so an unchanged transcript is read in full at most once while its cache entry
 * lasts.
 *
 * The reads take a byte budget at a time. Each window of a read is one storage read of at most what the budget has
 * left, and a pause follows each spent budget, so between two pauses the storage hands this process at most
 * {@link READ_SLICE_BYTES} of transcript bytes: file storage reads exactly the window; SQL storage fetches exactly its
 * bytes in one statement (`readBytesRange`: no part past them, no check reread); Redis fetches at most 3 bytes past it
 * and the start of a character it begins inside, and for a session no generation token covers (an older build wrote it
 * last) a read of more than one of its internal windows ends with a check that hashes them again inside Redis. A
 * storage over an SDK backend that ignores the limit may fetch past it, as the storage contract allows. Windows share
 * no snapshot, so each read is bracketed by the store's revision of the transcript (its index entry read afresh, then
 * its size and mtime) and stops at the size that revision names: a read the revision changed across is read again, and
 * its cost never cached. A rewrite that keeps both the size and the mtime goes unseen, as it does by the cache's key.
 *
 * It walks what the roster scan (`registerPersistedSubagents`) lists: every subagent and advisor transcript in the
 * tree, nested ones included, but a `.bak` copy and a transcript a live session holds (a ref of this process counts
 * it, or another process runs it). The main session's own advisors count as agents but bill no cost here: the status
 * line bills them beside the session's own cost. A subagent transcript counts as an agent once its verdict is known
 * and says the roster lists it: a header-only journal (an interrupted spawn's stub) only with a kill's tombstone. A Vibe
 * worker counts like any other subagent: the Vibe runtime folds none of its spend into the root, and the refs its
 * rehydration registers carry no cost of their own.
 *
 * A transcript a live session of this process writes changes after its cost was taken; while a ref bills it the total
 * holds the ref's cost. Once no ref bills it (a kill, an exit, Vibe's terminal ref replacing the live one) it is read
 * again, and until then the cost a ref last billed for it stands in. The registry's events, not the badge's samples,
 * say which transcripts a live session held, so a worker resumed and killed between two samples is read again too.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { isAdvisorTranscriptName } from "../advisor/transcript-recorder";
import type { SessionStorageChunk } from "../session/indexed-session-storage";
import { storedTranscriptChunks, visitEntriesFromFileStream } from "../session/session-loader";
import { RACED_READ_RETRIES, type SessionStorage, sessionJournalLiveness } from "../session/session-storage";
import type { AgentRef, AgentRegistryApi } from "./agent-registry";
import { getAgentTombstonePath } from "./agent-tombstone";
import { HeaderOnlyCheck, readTranscriptCost, SCAN_YIELD_MS, transcriptStamp } from "./persisted-agents";
import { type CachedTranscriptCost, type SubagentCostCache, sharedSubagentCostCache } from "./subagent-cost-cache";

/** Stored bytes the background reads take between two pauses. */
export const READ_SLICE_BYTES = 4 * 1024 * 1024;
/**
 * How long the background reads pause before their first slice and after each: the reads start this long after the
 * walk, and take at most about 80 MiB a second of the storage and the event loop.
 */
const READ_PAUSE_MS = 50;
/** Bytes each window of a probe for a transcript's header-only verdict asks for, within the budget. */
const PROBE_WINDOW_BYTES = 64 * 1024;
/** The most a probe reads before it leaves the verdict to the transcript's full read. */
const PROBE_MAX_BYTES = 1024 * 1024;
/** How long after a failed read a badge sync reads it again; each later failure doubles this, up to {@link READ_RETRY_MAX_MS}. */
const READ_RETRY_MS = 1000;
const READ_RETRY_MAX_MS = 5 * 60 * 1000;

/** One transcript of the tree, by what is known of it. */
interface TrackedTranscript {
	/** The path as the storage names it. */
	readonly sessionFile: string;
	/** Bills its cost here: not one of the main session's own advisors. */
	readonly billable: boolean;
	/** An advisor transcript: the roster lists it whatever it holds. */
	readonly advisor: boolean;
	/** The direct cost read or cached at the transcript's stamp. */
	known?: { stamp: string; cost: number };
	/** The cost a ref last billed for it, standing in from when no ref bills it until it is read again. */
	interim?: number;
	/** Its {@link HeaderOnlyCheck} verdict, once known. */
	headerOnly?: boolean;
	/** A read of it is queued or running. */
	queued: boolean;
	/** Moved by each registry event of a live session on it: a read that began before one leaves its result. */
	generation: number;
	/** After a failed read: the time from which a badge sync reads it again, and the wait before the next one. */
	retryAt?: number;
	retryMs?: number;
}

/** A queued read: the transcript's probe for its verdict, or its full read. */
interface QueuedRead {
	transcript: TrackedTranscript;
	probe: boolean;
}

export interface PersistedSubagentCostsOptions {
	/** The storage holding the root's transcripts (its session manager's). */
	storage: SessionStorage;
	/** False once the costs are no longer wanted (the session moved to another root): stops the walk and the reads. */
	shouldContinue: () => boolean;
	/** Called once the walk is done, and each time more transcripts' costs or verdicts are known after it. */
	onChange: () => void;
	/** The registry whose live sessions write the tree's transcripts; without it no transcript is read again. */
	registry?: AgentRegistryApi;
	/** Default: {@link sharedSubagentCostCache}, asked at each use (it opens later when another process held it busy). */
	cache?: SubagentCostCache;
	/** The wait before the first read slice and after each; default {@link READ_PAUSE_MS}. A test seam. */
	pause?: () => Promise<void>;
}

/** What the tree adds to the status line beside the registered refs ({@link PersistedSubagentCosts.sync}). */
export interface PersistedSubagentTotals {
	/** The known costs of the transcripts no ref bills. */
	cost: number;
	/** The transcripts no ref holds that the Agent Hub lists once it restores them. */
	agents: number;
}

/** The transcripts of one root's persisted subagent tree, and what is known of them ({@link PersistedSubagentCosts.run}). */
export class PersistedSubagentCosts {
	readonly rootSessionFile: string;
	/** The root's artifacts directory, resolved, with a trailing separator: the prefix of every path in the tree. */
	readonly #treePrefix: string;
	/** Every transcript the walk took, and every one a live session of this process wrote since, by resolved path. */
	readonly #tracked = new Map<string, TrackedTranscript>();
	/** Tree paths a live session of this process held since they were last read again. */
	readonly #touched = new Set<string>();
	/** The cost a ref billed for each path at the latest badge sync that saw one. */
	readonly #lastBilled = new Map<string, number>();
	/** The paths a ref billed at the latest badge sync. */
	#billedNow: ReadonlySet<string> = new Set();
	readonly #queue: QueuedRead[] = [];
	readonly #failed = new Set<TrackedTranscript>();
	readonly #options: PersistedSubagentCostsOptions;
	readonly #unsubscribe: (() => void) | undefined;
	#draining: Promise<void> | undefined;
	/** Set once the walk and the pause after it are done: badge syncs queue reads from then on. */
	#reading = false;
	#stopped = false;
	/** Stored bytes read since the last pause. */
	#sliceBytes = 0;

	constructor(rootSessionFile: string, options: PersistedSubagentCostsOptions) {
		this.rootSessionFile = rootSessionFile;
		this.#treePrefix = `${path.resolve(rootSessionFile.slice(0, -".jsonl".length))}${path.sep}`;
		this.#options = options;
		this.#unsubscribe = options.registry?.onChange(({ ref }) => {
			if (!ref.session || !ref.sessionFile) return;
			const sessionFile = path.resolve(ref.sessionFile);
			if (!sessionFile.startsWith(this.#treePrefix)) return;
			this.#touched.add(sessionFile);
			const transcript = this.#tracked.get(sessionFile);
			if (transcript) transcript.generation++;
		});
	}

	/** Stop the walk and the reads; what is known so far stays. */
	stop(): void {
		this.#stopped = true;
		this.#unsubscribe?.();
	}

	/**
	 * What the tree adds at a badge sync, given `billed`, the resolved transcript paths whose cost the tree total
	 * already holds through a ref and that cost (`sumSubagentTreeCost`'s `billedSessionFiles`), so each transcript
	 * counts once whichever way its ref bills it, and a ref that bills nothing (one the roster scan restored without
	 * its history) leaves its transcript's cost here; and `refs`, the registered refs, so a transcript a ref holds is no
	 * extra agent. Queues a read of each transcript a live session wrote that no ref bills now, and of each failed read
	 * whose wait is over.
	 */
	sync(billed: ReadonlyMap<string, number>, refs: readonly AgentRef[]): PersistedSubagentTotals {
		this.#billedNow = new Set(billed.keys());
		if (this.#reading && this.#continue()) {
			for (const sessionFile of this.#touched) {
				if (billed.has(sessionFile)) continue;
				this.#touched.delete(sessionFile);
				const transcript = this.#tracked.get(sessionFile) ?? this.#track(sessionFile);
				if (!transcript.billable) continue;
				const lastBilled = this.#lastBilled.get(sessionFile);
				if (lastBilled !== undefined) transcript.interim = lastBilled;
				// A read running now that began before the latest write leaves its result and queues itself again.
				if (!transcript.queued) this.#enqueue(transcript, true);
			}
			const now = Date.now();
			for (const transcript of this.#failed) {
				if (transcript.queued || (transcript.retryAt ?? 0) > now) continue;
				this.#failed.delete(transcript);
				this.#enqueue(transcript, false);
			}
			this.#kick();
		}
		for (const [sessionFile, cost] of billed) this.#lastBilled.set(sessionFile, cost);
		const held = new Set<string>();
		for (const ref of refs) {
			if (ref.sessionFile) held.add(path.resolve(ref.sessionFile));
		}
		let cost = 0;
		let agents = 0;
		for (const [sessionFile, transcript] of this.#tracked) {
			if (transcript.billable && !billed.has(sessionFile)) cost += transcript.interim ?? transcript.known?.cost ?? 0;
			if (!held.has(sessionFile) && this.#listed(transcript)) agents++;
		}
		return { cost, agents };
	}

	/**
	 * Walk the tree and take each cached cost, then read the other transcripts in the background. Resolves once every
	 * cost is known, or once it stops; a listing or storage fault rejects, as it fails a roster scan.
	 */
	async run(): Promise<void> {
		const dir = this.rootSessionFile.slice(0, -".jsonl".length);
		const cached = this.#cache()?.tree(dir) ?? new Map<string, CachedTranscriptCost>();
		const unread: Array<{ transcript: TrackedTranscript; size: number }> = [];
		await this.#walk(dir, true, cached, unread, { lastYield: performance.now() });
		if (!this.#continue()) return;
		if (this.#tracked.size > 0) this.#options.onChange();
		if (unread.length > 0) {
			await this.#pause();
			if (!this.#continue()) return;
			// The verdicts first, so the agent count is whole before the full reads end: a probe of each transcript a
			// probe cannot take whole (the full read of a smaller one costs no more), then the smallest reads first.
			for (const { transcript, size } of unread) {
				if (!transcript.advisor && size > PROBE_MAX_BYTES) this.#queue.push({ transcript, probe: true });
			}
			unread.sort((a, b) => a.size - b.size);
			for (const { transcript } of unread) this.#enqueue(transcript, false);
		}
		this.#reading = true;
		// A transcript a live session wrote before the reads began: a badge sync from now on reads it again.
		if (this.#touched.size > 0) this.#options.onChange();
		this.#kick();
		await this.whenIdle();
	}

	/** Settles once no read is queued or running. */
	async whenIdle(): Promise<void> {
		while (this.#draining) await this.#draining;
	}

	#continue(): boolean {
		return !this.#stopped && this.#options.shouldContinue();
	}

	#cache(): SubagentCostCache | undefined {
		return this.#options.cache ?? sharedSubagentCostCache();
	}

	#pause(): Promise<void> {
		return this.#options.pause?.() ?? Bun.sleep(READ_PAUSE_MS);
	}

	/** Whether the Agent Hub lists the transcript once its roster is restored, as far as is known. */
	#listed(transcript: TrackedTranscript): boolean {
		if (transcript.advisor) return true;
		if (transcript.headerOnly === undefined) return false;
		// The roster takes a stub with a kill's tombstone, which a kill writes whenever it comes.
		return !transcript.headerOnly || fs.existsSync(getAgentTombstonePath(transcript.sessionFile));
	}

	/** Track a tree transcript the walk did not take: one a live session held then, or one made since. */
	#track(sessionFile: string): TrackedTranscript {
		const advisor = isAdvisorTranscriptName(path.basename(sessionFile));
		const top = `${path.dirname(sessionFile)}${path.sep}` === this.#treePrefix;
		const transcript: TrackedTranscript = {
			sessionFile,
			billable: !(advisor && top),
			advisor,
			queued: false,
			generation: 0,
		};
		this.#tracked.set(sessionFile, transcript);
		return transcript;
	}

	#enqueue(transcript: TrackedTranscript, first: boolean): void {
		transcript.queued = true;
		if (first) this.#queue.unshift({ transcript, probe: false });
		else this.#queue.push({ transcript, probe: false });
	}

	/** Start draining the queue unless a drain runs; one that ends with reads queued meanwhile starts another. */
	#kick(): void {
		if (this.#draining || this.#queue.length === 0 || !this.#continue()) return;
		const drain = this.#drain();
		this.#draining = drain;
		void drain.finally(() => {
			if (this.#draining === drain) this.#draining = undefined;
			this.#kick();
		});
	}

	async #drain(): Promise<void> {
		let lastYield = performance.now();
		while (this.#queue.length > 0 && this.#continue()) {
			const { transcript, probe } = this.#queue.shift()!;
			if (probe) {
				await this.#probe(transcript);
			} else {
				// Queued no more from here: a write meanwhile queues it again, and this read leaves its result.
				transcript.queued = false;
				try {
					await this.#read(transcript);
				} catch (error) {
					this.#failed.add(transcript);
					transcript.retryMs = Math.min((transcript.retryMs ?? READ_RETRY_MS / 2) * 2, READ_RETRY_MAX_MS);
					transcript.retryAt = Date.now() + transcript.retryMs;
					logger.warn("Persisted subagent cost read failed", {
						sessionFile: transcript.sessionFile,
						error: String(error),
					});
				}
			}
			// A run of cached answers reads nothing and pauses never.
			if (performance.now() - lastYield >= SCAN_YIELD_MS) {
				await Bun.sleep(0);
				lastYield = performance.now();
			}
		}
	}

	/**
	 * The transcript's header-only verdict from its head, at most {@link PROBE_MAX_BYTES} of it: where no record within
	 * them decides it, the full read does. A failed probe, or one the store's revision changed across, leaves it to the
	 * full read too.
	 */
	async #probe(transcript: TrackedTranscript): Promise<void> {
		if (transcript.headerOnly !== undefined) return;
		const { sessionFile } = transcript;
		const check = new HeaderOnlyCheck();
		const read = { ended: false };
		try {
			const before = await this.#revision(sessionFile);
			if (before === undefined || !this.#continue()) return;
			await visitEntriesFromFileStream(sessionFile, entry => !check.visit(entry), {
				shouldContinue: () => this.#continue(),
				storage: this.#options.storage,
				chunks: this.#windows(sessionFile, PROBE_WINDOW_BYTES, PROBE_MAX_BYTES, read),
				throwIfMissing: true,
				onMalformedRecord: () => check.malformed(),
			});
			if (!this.#continue() || (await this.#revision(sessionFile)) !== before) return;
		} catch (error) {
			logger.debug("Persisted subagent header probe failed", { sessionFile, error: String(error) });
			return;
		}
		const headerOnly = check.headerOnly ?? (read.ended ? check.end() : undefined);
		if (headerOnly === undefined || transcript.headerOnly !== undefined || !this.#continue()) return;
		transcript.headerOnly = headerOnly;
		this.#options.onChange();
	}

	/**
	 * Know the transcript's cost and verdict at its current revision: unchanged since they were taken, from the cache,
	 * or from a read in full. A read the revision changed across is read again, up to {@link RACED_READ_RETRIES} times.
	 * A live session's write after the read began makes the read leave its result, whatever it was ({@link #superseded}).
	 * @throws a storage fault, a read raced past the storage's retries, or a revision that changed across every read:
	 * a badge sync after the transcript's retry time reads it again.
	 */
	async #read(transcript: TrackedTranscript): Promise<void> {
		const { sessionFile } = transcript;
		const generation = transcript.generation;
		const key = path.resolve(sessionFile);
		// A ref bills it now, and a live session may be writing it: read once no ref does.
		if (this.#billedNow.has(key)) {
			this.#touched.add(key);
			return;
		}
		try {
			for (let attempt = 0; ; attempt++) {
				const before = await this.#revision(sessionFile);
				if (!this.#continue()) return;
				if (before === undefined) {
					this.#vanished(transcript, generation);
					return;
				}
				const { known, headerOnly } = transcript;
				if (known?.stamp === before && headerOnly !== undefined) {
					this.#settle(transcript, generation, { stamp: before, cost: known.cost, headerOnly });
					return;
				}
				// The Agent Hub's history hydration records each transcript it reads: one read meanwhile is not repeated.
				const entry = this.#cache()?.get(sessionFile);
				if (entry?.stamp === before) {
					this.#settle(transcript, generation, entry);
					return;
				}
				// At most the size its revision names: a transcript growing meanwhile cannot keep the read going.
				const size = Number.parseInt(before, 10);
				const read = await readTranscriptCost(sessionFile, {
					storage: this.#options.storage,
					shouldContinue: () => this.#continue(),
					chunks: () => this.#windows(sessionFile, Number.POSITIVE_INFINITY, size),
				});
				if (!this.#continue()) return;
				const after = await this.#revision(sessionFile);
				if (!this.#continue()) return;
				if (read === undefined) {
					// Missing only once the store says so too: a read that answered ENOENT while it holds the path failed.
					if (after !== undefined) throw new Error("the transcript read as missing while the store holds it");
					this.#vanished(transcript, generation);
					return;
				}
				if (after === before) {
					if (this.#superseded(transcript, generation)) return;
					this.#cache()?.record(sessionFile, before, read.directCost, read.headerOnly);
					this.#settle(transcript, generation, {
						stamp: before,
						cost: read.directCost,
						headerOnly: read.headerOnly,
					});
					return;
				}
				if (attempt >= RACED_READ_RETRIES) throw new Error("the transcript changed during each of its reads");
			}
		} catch (error) {
			if (this.#superseded(transcript, generation)) return;
			throw error;
		}
	}

	/**
	 * Whether a live session wrote the transcript after a read that began at `generation`: then that read leaves its
	 * result, and the transcript is read again, at once when no ref bills it now, else once one stops.
	 */
	#superseded(transcript: TrackedTranscript, generation: number): boolean {
		if (transcript.generation === generation) return false;
		const sessionFile = path.resolve(transcript.sessionFile);
		if (this.#billedNow.has(sessionFile)) this.#touched.add(sessionFile);
		else if (!transcript.queued) this.#enqueue(transcript, true);
		return true;
	}

	/** Take what a read of the transcript knows, unless a live session's write overtook the read. */
	#settle(transcript: TrackedTranscript, generation: number, entry: CachedTranscriptCost): void {
		if (this.#superseded(transcript, generation)) return;
		transcript.known = { stamp: entry.stamp, cost: entry.cost };
		transcript.headerOnly = entry.headerOnly;
		transcript.interim = undefined;
		transcript.retryAt = undefined;
		transcript.retryMs = undefined;
		this.#failed.delete(transcript);
		// The bill a ref showed for it is older than this read: a later stand-in takes a later bill.
		this.#lastBilled.delete(path.resolve(transcript.sessionFile));
		this.#options.onChange();
	}

	/** Drop a transcript the store no longer holds, unless a live session's write overtook the read that found it gone. */
	#vanished(transcript: TrackedTranscript, generation: number): void {
		if (this.#superseded(transcript, generation)) return;
		this.#tracked.delete(path.resolve(transcript.sessionFile));
		this.#failed.delete(transcript);
		this.#options.onChange();
	}

	/**
	 * The store's revision of the transcript: its stamp after its index entry is read afresh where the storage keeps
	 * one (a shared store's view of a path is this process's until then), or undefined once it is gone.
	 */
	async #revision(sessionFile: string): Promise<string | undefined> {
		const { storage } = this.#options;
		await storage.refresh?.({ paths: [sessionFile] });
		return transcriptStamp(sessionFile, storage);
	}

	/**
	 * The transcript's stored bytes from its start, at most `limit` of them, as windows of at most `windowBytes` and of
	 * at most what the budget has left, a pause after each spent budget. `read.ended` is set when a window shorter than
	 * asked ends them: the transcript's end.
	 */
	async *#windows(
		sessionFile: string,
		windowBytes: number,
		limit: number,
		read: { ended: boolean } = { ended: false },
	): AsyncGenerator<SessionStorageChunk> {
		const { storage } = this.#options;
		if (!storage.readBytesRange && !storage.readChunks) {
			// No range or chunked reads (memory storage): its text is in this process's memory already.
			yield* storedTranscriptChunks(sessionFile, storage);
			read.ended = true;
			return;
		}
		let offset = 0;
		while (offset < limit) {
			if (this.#sliceBytes >= READ_SLICE_BYTES) {
				this.#sliceBytes = 0;
				await this.#pause();
				if (!this.#continue()) return;
			}
			const asked = Math.min(READ_SLICE_BYTES - this.#sliceBytes, windowBytes, limit - offset);
			let window: Uint8Array;
			if (storage.readBytesRange) {
				window = await storage.readBytesRange(sessionFile, offset, asked);
			} else {
				const parts: Uint8Array[] = [];
				for await (const chunk of storage.readChunks!(sessionFile, offset, "stored", asked)) {
					if (chunk instanceof Uint8Array) parts.push(chunk);
				}
				window = parts.length === 1 ? parts[0] : Buffer.concat(parts);
			}
			this.#sliceBytes += window.byteLength;
			if (window.byteLength > 0) yield window;
			if (window.byteLength < asked) {
				read.ended = true;
				return;
			}
			offset += window.byteLength;
		}
	}

	/**
	 * Take the transcripts in `dir` and, depth first, those in each one's artifacts directory `<dir>/<id>/`, in name
	 * order, as the roster scan lists them. `top` is the root's own artifacts directory, whose advisors are the main
	 * session's.
	 */
	async #walk(
		dir: string,
		top: boolean,
		cached: ReadonlyMap<string, CachedTranscriptCost>,
		unread: Array<{ transcript: TrackedTranscript; size: number }>,
		clock: { lastYield: number },
	): Promise<void> {
		const { storage } = this.#options;
		if (!this.#continue()) return;
		// A key-indexed store lists only a directory it loaded, and stamps it as of that load: read it afresh, so a
		// transcript another process wrote since meets the cache with its stamp of now.
		if (storage.refresh) await storage.refresh({ dirs: [dir] });
		else await storage.load?.({ dirs: [dir] });
		const names = storage
			.listFilesSync(dir, "*.jsonl")
			.map(file => path.basename(file))
			.filter(name => !name.includes(".bak"))
			.sort();
		if (names.length === 0 || !this.#continue()) return;
		const childDirectories = new Set(storage.listDirsSync(dir));
		for (const name of names) {
			if (performance.now() - clock.lastYield >= SCAN_YIELD_MS) {
				await Bun.sleep(0);
				clock.lastYield = performance.now();
				if (!this.#continue()) return;
			}
			const sessionFile = path.join(dir, name);
			if (isAdvisorTranscriptName(name)) {
				this.#take(sessionFile, !top, true, cached, unread);
				continue;
			}
			this.#take(sessionFile, true, false, cached, unread);
			// A transcript stem is not proof of a child directory: only a listed one is walked.
			const id = name.slice(0, -".jsonl".length);
			if (childDirectories.has(id)) await this.#walk(path.join(dir, id), false, cached, unread, clock);
		}
	}

	/**
	 * Take `sessionFile` unless a live session holds it; with `billable`, take its cost and verdict from `cached` where
	 * its stamp matches, else list it as unread.
	 */
	#take(
		sessionFile: string,
		billable: boolean,
		advisor: boolean,
		cached: ReadonlyMap<string, CachedTranscriptCost>,
		unread: Array<{ transcript: TrackedTranscript; size: number }>,
	): void {
		if (sessionJournalLiveness(sessionFile) !== "free") return;
		const key = path.resolve(sessionFile);
		const transcript: TrackedTranscript = { sessionFile, billable, advisor, queued: false, generation: 0 };
		if (!billable) {
			this.#tracked.set(key, transcript);
			return;
		}
		const stamp = transcriptStamp(sessionFile, this.#options.storage);
		if (stamp === undefined) return;
		this.#tracked.set(key, transcript);
		const entry = cached.get(sessionFile);
		if (entry?.stamp === stamp) {
			transcript.known = { stamp, cost: entry.cost };
			transcript.headerOnly = entry.headerOnly;
		} else {
			// A stamp is `<size>:<mtimeMs>`.
			unread.push({ transcript, size: Number.parseInt(stamp, 10) });
		}
	}
}
