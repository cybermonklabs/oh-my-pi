/**
 * Session-scoped spill storage for truncated tool outputs and shaped originals.
 *
 * Spill `N` is the file `<N>.log` at the session's `local://` root, read back as
 * `local://<N>.log` (see `spillUrl` in `@oh-my-pi/pi-utils`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist, logger, spillFileName, spillIdOfFileName, toError } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../utils/atomic-file";
import { type ProjectPathMove, remapMovePath } from "./move-control";
import { ProjectMoveWriter } from "./project-move-writer";

/**
 * Persist an artifact only when the filesystem confirms the complete payload is
 * readable, then swap it into place atomically.
 *
 * Content is staged to a temporary sibling and verified (byte count, on-disk
 * size, readability) before an atomic `rename` publishes it. `agent://<id>`
 * discovers `${id}.md` by scanning the artifacts directory rather than reading
 * `result.outputPath`, so a direct in-place write that fell short would leave a
 * truncated file resolvable as incomplete output and a failed follow-up write
 * would destroy the prior valid artifact. Staging keeps both hazards out: on
 * any failure the temp file is removed and the existing artifact at `path` is
 * untouched.
 *
 * Returns the verified UTF-8 byte count.
 */
export async function writeArtifact(path: string, content: string): Promise<number> {
	const expectedBytes = Buffer.byteLength(content);
	const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
	try {
		const writtenBytes = await Bun.write(tempPath, content);
		if (writtenBytes !== expectedBytes) {
			throw new Error(`Artifact write incomplete: wrote ${writtenBytes} of ${expectedBytes} bytes`);
		}
		const file = Bun.file(tempPath);
		if (file.size !== expectedBytes) {
			throw new Error(`Artifact size mismatch: found ${file.size} of ${expectedBytes} bytes`);
		}
		await file.slice(0, Math.min(expectedBytes, 1)).arrayBuffer();
		await replaceFileAtomically(tempPath, path);
	} catch (error) {
		// Best-effort cleanup: the write or publication error is the one to report.
		await fs.rm(tempPath, { force: true }).catch(cleanupError => {
			logger.warn("Failed to remove staged artifact", { tempPath, error: toError(cleanupError).message });
		});
		throw error;
	}
	return expectedBytes;
}

/**
 * Spill surface shared by a session and the subagents that adopt its manager.
 * {@link ArtifactManager} implements it on the owning thread; a subagent worker
 * holds a remote implementation whose ids come from the owner
 * (`thread/services/runtime-remote.ts`), so ids stay unique across the tree.
 */
export interface ArtifactManagerApi {
	/** Absent for third-party writers that cannot promise a safe move. */
	readonly projectMoveWriter?: ProjectMoveWriter;
	adoptProjectPaths?(paths: readonly ProjectPathMove[]): void;
	/** The `local://` root spills live in; may not exist until the first spill is saved. */
	readonly dir: string;
	/**
	 * The owning session's directory (`<session>` beside `<session>.jsonl`), which
	 * `getArtifactsDir()` and `resolveLocalRoot` key off; null without a session file.
	 */
	readonly sessionDir: string | null;
	/** {@link sessionDir}, awaited; for a manager that reads it from another thread (a subagent worker's of main's). */
	readSessionDir?(): Promise<string | null>;
	/** Claim a new spill id and its file without writing content. */
	allocatePath(): Promise<{ id: string; path: string }>;
	/** Save `content` as a new spill; returns its id. */
	save(content: string): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Full path of a spill file, or null when it does not exist. */
	getPath(id: string): Promise<string | null>;
}

/**
 * Spill ids stay below this, so the id after any of them is a safe integer with 2^32 to spare: a root file named at
 * or above it sets no floor, and a store whose next id would reach it fails rather than give one.
 */
export const SPILL_ID_CEILING = Number.MAX_SAFE_INTEGER - 2 ** 32;

/**
 * A source of spill ids, plain numbers unique in the process without reading any transcript. Its run starts at the
 * clock in microseconds (`now() * 1000`) plus a random 0-999 drawn once, and each later id of the run is the larger
 * of the previous one plus one and the clock plus that same random part: so the run only grows, follows the clock,
 * and stays below 2^53 until about the year 2255. A caller whose folder holds spill ids ahead of the run passes
 * `atLeast` (one past them): it gets an id at or above that, off the run, so other callers' ids stay with the clock;
 * the run passes over each such id when it gets there, so no id repeats in the process. An id at or above
 * {@link SPILL_ID_CEILING} is refused with an error before it is recorded.
 *
 * Named limit: a new id can repeat an id X that another process gave only when X's file is gone from the folder,
 * X is above every spill id the folder held at this session's first spill, and this process's clock, in
 * microseconds, has not passed X when it takes the id. That takes one of: the clock going back past X (an NTP
 * step, a VM restore, a move to a machine whose clock is behind); this process taking ids within about a
 * millisecond of the one that gave X (the same millisecond, or the next after a run of ids that counted past that
 * millisecond's end) with a random part that reaches X; or X given above the clock because its folder held a spill
 * name ahead of the clock (a file written under a clock that was ahead, or named by hand). The exclusive create in
 * {@link ArtifactManager.allocatePath} catches any repeat whose file still exists.
 */
export function spillIdSource(
	now: () => number = Date.now,
	random: () => number = Math.random,
): (atLeast?: number) => number {
	const offset = Math.floor(random() * 1000);
	let last = -1;
	/** Ids given off the run, above it, ascending: the run passes over them when it reaches them, and drops them. */
	const ahead: number[] = [];
	const refuseFrom = (id: number): void => {
		if (id >= SPILL_ID_CEILING) throw new Error(`No spill id below ${SPILL_ID_CEILING} is left`);
	};
	return (atLeast = 0) => {
		let id = Math.max(last + 1, now() * 1000 + offset);
		if (atLeast > id) {
			id = atLeast;
			// First index whose id is at least `id`, then past the ids already given from there.
			let at = 0;
			for (let high = ahead.length; at < high;) {
				const middle = (at + high) >>> 1;
				if (ahead[middle]! < id) at = middle + 1;
				else high = middle;
			}
			for (; ahead[at] === id; at++) id++;
			refuseFrom(id);
			ahead.splice(at, 0, id);
			return id;
		}
		// Pass over the given ids the run reaches; drop them only once the id is known to be below the ceiling.
		let reached = 0;
		for (; reached < ahead.length && ahead[reached]! <= id; reached++) {
			if (ahead[reached] === id) id++;
		}
		refuseFrom(id);
		ahead.splice(0, reached);
		last = id;
		return id;
	};
}

/** This process's spill ids: one source, so no two managers in it hand out the same id. */
const nextProcessSpillId = spillIdSource();

/**
 * Manages spill storage for a session.
 *
 * Each spill gets a new id from this process's {@link spillIdSource}, above every `<N>.log` the
 * root holds at this manager's first spill (that floor is this manager's own: it moves no other
 * session's ids). No id is read from the transcript, so a session whose directory lacks spills
 * its transcript names (moved, branched or forked without them) never gives one of their ids to
 * other output, and ids an older omp gave (small counts from 0) never equal a new one. The root
 * is shared with the agent's own `local://` writes, so each id's file is claimed exclusively
 * before content lands: an id whose file exists is passed over for the next, never clobbered.
 * The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one root.
 */
export class ArtifactManager implements ArtifactManagerApi {
	readonly projectMoveWriter = new ProjectMoveWriter();
	#dir: string;
	#sessionDir: string | null;
	#dirCreated = false;
	readonly #ready: Promise<void> | undefined;
	readonly #nextId: (atLeast?: number) => number;
	/** One past the largest spill id at the root once it is seeded, read at the first spill. */
	#floor: Promise<number> | null = null;
	/** The last id this manager claimed or passed over; its next id is above it. */
	#last = -1;
	/** The {@link save} calls still running, which {@link settled} waits for. */
	readonly #saving = new Set<Promise<string>>();

	/**
	 * @param dir The `local://` root that holds spill files. Created lazily on first save.
	 * @param sessionDir The owning session's directory, carried for adopting subagents.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's files in the background). Spills (and the read of the root's ids) and lookups
	 *   wait for it. Must not reject.
	 * @param nextId The id source: this process's unless a test supplies one.
	 */
	constructor(
		dir: string,
		sessionDir: string | null,
		ready?: Promise<void>,
		nextId: (atLeast?: number) => number = nextProcessSpillId,
	) {
		this.#dir = dir;
		this.#sessionDir = sessionDir;
		this.#ready = ready;
		this.#nextId = nextId;
	}

	get dir(): string {
		return this.#dir;
	}

	get sessionDir(): string | null {
		return this.#sessionDir;
	}

	/** Rebind in place: nested sessions and published RPC handles keep the same manager. */
	adoptProjectPaths(paths: readonly ProjectPathMove[]): void {
		this.#dir = remapMovePath(this.#dir, paths);
		if (this.#sessionDir) this.#sessionDir = remapMovePath(this.#sessionDir, paths);
	}

	async #ensureDir(): Promise<void> {
		await this.#ready;
		if (!this.#dirCreated) {
			await fs.mkdir(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
	}

	/** One past the largest spill id the seeded root holds (0 for none), so no new id lands below a spill it keeps. */
	async #readFloor(): Promise<number> {
		let names: string[];
		try {
			names = await fs.readdir(this.#dir);
		} catch {
			return 0;
		}
		let floor = 0;
		for (const name of names) {
			const id = spillIdOfFileName(name);
			if (id !== undefined && id < SPILL_ID_CEILING && id >= floor) floor = id + 1;
		}
		return floor;
	}

	/**
	 * Claim a new spill id: create its file exclusively (`wx`), passing over an
	 * id whose file exists for the next. The empty placeholder is replaced
	 * atomically by {@link writeArtifact}.
	 */
	async allocatePath(): Promise<{ id: string; path: string }> {
		using _writer = this.projectMoveWriter.enter();
		await this.#ensureDir();
		// Read once: concurrent first spills share the one read.
		this.#floor ??= this.#readFloor();
		const floor = await this.#floor;
		for (;;) {
			let next: number;
			try {
				next = this.#nextId(Math.max(floor, this.#last + 1));
			} catch (err) {
				throw new Error(`${toError(err).message} at ${this.#dir}`, { cause: err });
			}
			this.#last = next;
			const id = String(next);
			const filePath = path.join(this.#dir, spillFileName(id));
			try {
				const handle = await fs.open(filePath, "wx");
				await handle.close();
				return { id, path: filePath };
			} catch (err) {
				if (!isEexist(err)) throw err;
			}
		}
	}

	/** Save content as a new spill and return its id. */
	save(content: string): Promise<string> {
		const saving = this.#save(content);
		this.#saving.add(saving);
		const forget = () => this.#saving.delete(saving);
		saving.then(forget, forget);
		return saving;
	}

	async #save(content: string): Promise<string> {
		using _writer = this.projectMoveWriter.enter();
		const { id, path } = await this.allocatePath();
		await writeArtifact(path, content);
		return id;
	}

	/**
	 * Settles once every {@link save} running now has settled, written or failed; never rejects.
	 * A session that moves off this root copies it only after this
	 * (`SessionManager`'s move off a journal), so a spill the move overtook is in the copy and its
	 * link opens in the session the move goes on in.
	 */
	async settled(): Promise<void> {
		await Promise.allSettled(this.#saving);
	}

	async exists(id: string): Promise<boolean> {
		return (await this.getPath(id)) !== null;
	}

	/** Full path of spill `id`, or null when its file does not exist. */
	async getPath(id: string): Promise<string | null> {
		await this.#ready;
		const filePath = path.join(this.#dir, spillFileName(id));
		try {
			return (await fs.stat(filePath)).isFile() ? filePath : null;
		} catch {
			return null;
		}
	}
}
