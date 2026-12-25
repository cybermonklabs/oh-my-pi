/**
 * Session-scoped spill storage for truncated tool outputs and shaped originals.
 *
 * Spill `N` is the file `<N>.log` at the session's `local://` root, read back as
 * `local://<N>.log` (see `spillUrl` in `@oh-my-pi/pi-utils`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist, logger, SPILL_ID_LIMIT, spillFileName, spillIdOfFileName, toError } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../utils/atomic-file";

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
	/** The `local://` root spills live in; may not exist until the first spill is saved. */
	readonly dir: string;
	/**
	 * The owning session's directory (`<session>` beside `<session>.jsonl`), which
	 * `getArtifactsDir()` and `resolveLocalRoot` key off; null without a session file.
	 */
	readonly sessionDir: string | null;
	/** Claim the next spill id and its file without writing content. */
	allocatePath(): Promise<{ id: string; path: string }>;
	/** Save `content` as a new spill; returns its id. */
	save(content: string): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Full path of a spill file, or null when it does not exist. */
	getPath(id: string): Promise<string | null>;
}

/**
 * The spill ids a session's transcripts name, which {@link ArtifactManager} gives no new spill. Each rejects when a
 * transcript cannot be read; one that does not exist yet names none.
 */
export interface TranscriptSpillIds {
	/** The highest of them, or -1. */
	highest(): Promise<number>;
	/** Every one of them. */
	all(): Promise<ReadonlySet<number>>;
}

/**
 * Manages spill storage for a session.
 *
 * Spills get sequential ids at the session's `local://` root. That root is
 * shared with the agent's own `local://` writes, so each id's file is claimed
 * exclusively before content lands: a model-written `7.log` is skipped, never
 * clobbered. The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one id space and one root.
 */
export class ArtifactManager implements ArtifactManagerApi {
	#nextId = 0;
	readonly #dir: string;
	readonly #sessionDir: string | null;
	#dirCreated = false;
	#initPromise: Promise<void> | null = null;
	readonly #ready: Promise<void> | undefined;
	readonly #namedIds: TranscriptSpillIds | undefined;
	/**
	 * Once the counter reaches {@link SPILL_ID_LIMIT}: the ids the transcripts name, where the search for a free id
	 * began, the next id to try, and whether the search has gone round to 0.
	 */
	#reuse: Promise<ReuseSearch> | null = null;

	/**
	 * @param dir The `local://` root that holds spill files. Created lazily on first save.
	 * @param sessionDir The owning session's directory, carried for adopting subagents.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's files in the background). Id scans and lookups wait for it,
	 *   so new ids never collide with copied ones. Must not reject.
	 * @param namedIds The spill ids the session's transcripts name. New ids start past the highest of them too, so a
	 *   session whose directory was moved without all its files never gets an id its transcript already links to
	 *   other output.
	 */
	constructor(dir: string, sessionDir: string | null, ready?: Promise<void>, namedIds?: TranscriptSpillIds) {
		this.#dir = dir;
		this.#sessionDir = sessionDir;
		this.#ready = ready;
		this.#namedIds = namedIds;
	}

	get dir(): string {
		return this.#dir;
	}

	get sessionDir(): string | null {
		return this.#sessionDir;
	}

	async #ensureDir(): Promise<void> {
		await this.#ready;
		if (!this.#dirCreated) {
			await fs.mkdir(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
		// Memoize the first-use scan so it runs exactly once. Concurrent callers
		// share the in-flight promise instead of each re-seeding #nextId across
		// the readdir yield in #scanExistingIds (which would hand duplicate ids).
		// A scan that could not read a transcript or the root seeds nothing: the
		// spill that asked fails, and the next one scans again.
		const init = (this.#initPromise ??= this.#scanExistingIds());
		try {
			await init;
		} catch (error) {
			if (this.#initPromise === init) this.#initPromise = null;
			throw error;
		}
	}

	/**
	 * Start ids past every `<N>.log` already at the root, and past every id the transcript names, so a resumed
	 * session never reuses one.
	 */
	async #scanExistingIds(): Promise<void> {
		const named = (await this.#namedIds?.highest()) ?? -1;
		this.#nextId = Math.max(named, await this.#highestFileId()) + 1;
	}

	/**
	 * The highest spill id below {@link SPILL_ID_LIMIT} a file at the root has, or -1. A root that cannot be listed
	 * reads as empty: the exclusive create in {@link allocatePath} still passes over every file it holds.
	 */
	async #highestFileId(): Promise<number> {
		await this.#ready;
		let files: string[];
		try {
			files = await fs.readdir(this.#dir);
		} catch {
			return -1;
		}
		let highest = -1;
		for (const file of files) {
			const id = spillIdOfFileName(file);
			if (id !== undefined && id < SPILL_ID_LIMIT && id > highest) highest = id;
		}
		return highest;
	}

	/**
	 * Claim the next free spill id: create its file exclusively (`wx`), bumping
	 * past any `<N>.log` that appeared since the scan. The empty placeholder is
	 * replaced atomically by {@link writeArtifact}.
	 */
	async allocatePath(): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		for (;;) {
			const id = String(await this.#takeId());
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

	/**
	 * The next id to claim: the counter's while it is below {@link SPILL_ID_LIMIT}, the first id a scan does not read
	 * back. From there, each id below the limit the transcripts do not name: from the lowest above the root's highest
	 * file id up to the limit, then from 0 up to where that began; the root's files are passed over as they are
	 * claimed. Rejects when none is left, or when a transcript cannot be read (and the next spill reads it again).
	 */
	async #takeId(): Promise<number> {
		if (this.#nextId < SPILL_ID_LIMIT) return this.#nextId++;
		const reuse = (this.#reuse ??= this.#startReuse());
		let search: ReuseSearch;
		try {
			search = await reuse;
		} catch (error) {
			if (this.#reuse === reuse) this.#reuse = null;
			throw error;
		}
		for (;;) {
			if (search.next >= SPILL_ID_LIMIT && !search.wrapped) {
				search.next = 0;
				search.wrapped = true;
			}
			if (search.next >= (search.wrapped ? search.start : SPILL_ID_LIMIT)) {
				throw new Error(`No spill id below ${SPILL_ID_LIMIT} is left at ${this.#dir}`);
			}
			const id = search.next++;
			if (!search.named.has(id)) return id;
		}
	}

	async #startReuse(): Promise<ReuseSearch> {
		const named = (await this.#namedIds?.all()) ?? new Set<number>();
		const start = (await this.#highestFileId()) + 1;
		return { named, start, next: start, wrapped: false };
	}

	/** Save content as a new spill and return its id. */
	async save(content: string): Promise<string> {
		const { id, path } = await this.allocatePath();
		await writeArtifact(path, content);
		return id;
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

/** The search for a free spill id below {@link SPILL_ID_LIMIT} once the counter gets there. */
interface ReuseSearch {
	readonly named: ReadonlySet<number>;
	readonly start: number;
	next: number;
	wrapped: boolean;
}
