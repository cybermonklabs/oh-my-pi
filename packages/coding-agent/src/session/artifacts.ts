/**
 * Session-scoped spill storage for truncated tool outputs and shaped originals.
 *
 * Spill `<id>` is the file `<id>.log` at the session's `local://` root, read back as
 * `local://<id>.log` (see `spillUrl` in `@oh-my-pi/pi-utils`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isArtifactId, isEexist, logger, newArtifactId, spillFileName, toError } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../utils/atomic-file";
import { type ProjectPathMove, remapMovePath } from "./move-control";
import { ProjectMoveWriter } from "./project-move-writer";
import { recordSpillIds } from "./spill-record";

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
	/** Claim a new spill id and its file without writing content. */
	allocatePath(): Promise<{ id: string; path: string }>;
	/** Save `content` as a new spill; returns its id. */
	save(content: string): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Full path of a spill file, or null when it does not exist. */
	getPath(id: string): Promise<string | null>;
}

/**
 * Manages spill storage for a session.
 *
 * New spills use ids in a separate namespace from older numbered spills. Claiming a file exclusively
 * keeps a spill from overwriting another spill or a file the agent wrote under `local://`.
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
	readonly #nextId: () => string;
	/** The {@link save} calls still running, which {@link settled} waits for. */
	readonly #saving = new Set<Promise<string>>();

	/**
	 * @param dir The `local://` root that holds spill files. Created lazily on first save.
	 * @param sessionDir The owning session's directory, carried for adopting subagents.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's files in the background). Spills and lookups wait for it. Must not reject.
	 * @param nextId The id source, injectable for tests that exercise an occupied path.
	 */
	constructor(dir: string, sessionDir: string | null, ready?: Promise<void>, nextId: () => string = newArtifactId) {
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

	/**
	 * Claim a new spill id: create its file exclusively (`wx`), passing over an
	 * id whose file exists for the next. The empty placeholder is replaced
	 * atomically by {@link writeArtifact}.
	 */
	async allocatePath(): Promise<{ id: string; path: string }> {
		using _writer = this.projectMoveWriter.enter();
		await this.#ensureDir();
		for (let attempt = 0; attempt < 16; attempt++) {
			const id = this.#nextId();
			const filePath = path.join(this.#dir, spillFileName(id));
			try {
				const handle = await fs.open(filePath, "wx");
				await handle.close();
				await recordSpillIds(this.#dir, [id]);
				return { id, path: filePath };
			} catch (err) {
				if (!isEexist(err)) throw err;
			}
		}
		throw new Error(`No free artifact id after 16 attempts at ${this.#dir}`);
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
		if (!isArtifactId(id)) return null;
		const filePath = path.join(this.#dir, spillFileName(id));
		try {
			return (await fs.stat(filePath)).isFile() ? filePath : null;
		} catch {
			return null;
		}
	}
}
