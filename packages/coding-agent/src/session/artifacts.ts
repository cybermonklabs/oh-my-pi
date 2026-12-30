/**
 * Session-scoped artifact storage for truncated tool outputs.
 *
 * Artifacts are stored in a directory alongside the session file,
 * accessible via artifact:// URLs.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../utils/atomic-file";
import { artifactIdFromName, artifactIdHeldByName } from "./artifact-filenames";

/**
 * Sanitize a tool name for safe use as the middle segment of the artifact
 * filename (`${id}.${toolType}.log`). Built-in tool names are fixed, but MCP,
 * extension, and RPC-host tool names are arbitrary and may contain path
 * separators (`/`, `\`) or traversal sequences (`..`) that would otherwise let
 * a spilled artifact escape the artifacts directory. Collapse everything
 * outside `[A-Za-z0-9_-]` to `_`, and cap the length so an arbitrarily long
 * name cannot overflow the filesystem's filename limit (ENAMETOOLONG). Fall
 * back to `tool` when nothing survives.
 */
function sanitizeToolType(toolType: string): string {
	const sanitized = toolType
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.slice(0, 64)
		.replace(/^_+|_+$/g, "");
	return sanitized.length > 0 ? sanitized : "tool";
}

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
 * Artifact surface shared by a session and the subagents that adopt its
 * manager. {@link ArtifactManager} implements it on the owning thread; a
 * subagent worker holds a remote implementation whose ids come from the owner
 * (`thread/services/runtime-remote.ts`), so ids stay unique across the tree.
 */
export interface ArtifactManagerApi {
	/** Artifact directory path; may not exist until the first artifact is saved. */
	readonly dir: string;
	/**
	 * Allocate a new artifact path and id without writing content. The only way to an id: it scans the
	 * directory and every reserved one first, so the id is held by no file in any of them.
	 */
	allocatePath(toolType: string): Promise<{ id: string; path: string }>;
	/** Save `content` as a new artifact; returns its id. */
	save(content: string, toolType: string): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Every artifact file name in the directory; empty when it does not exist. Rejects when the system refuses the read. */
	listFiles(): Promise<string[]>;
	/** Full path of an artifact file, or null when it does not exist. Rejects when the system refuses the read. */
	getPath(id: string): Promise<string | null>;
}

/**
 * Manages artifact storage for a session.
 *
 * Artifacts are stored with sequential IDs in the session's artifact directory.
 * The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one ID space and one directory.
 */
export class ArtifactManager implements ArtifactManagerApi {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#initPromise: Promise<void> | null = null;
	readonly #ready: Promise<void> | undefined;
	readonly #reservedIdsDirs: readonly string[];

	/**
	 * @param dir Directory that will hold artifact files. Created lazily on first save.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's artifacts in the background). Id scans and lookups wait for it,
	 *   so new ids never collide with copied ones. Must not reject.
	 * @param reservedIdsDirs Read-only directories whose ids stay reserved: a seance
	 *   fork allocates past the ids of every store its inherited transcript names
	 *   (the source's writer's store and those the source itself inherited), so
	 *   `artifact://<n>` from that transcript keeps naming the writer's artifact even
	 *   though the fork's own directory is read first. A missing one reserves nothing;
	 *   a read of one the system refuses fails the save, as a refused read of `dir` does.
	 */
	constructor(dir: string, ready?: Promise<void>, reservedIdsDirs: readonly string[] = []) {
		this.#dir = dir;
		this.#ready = ready;
		this.#reservedIdsDirs = reservedIdsDirs;
	}

	/**
	 * Artifact directory path.
	 * Directory may not exist until first artifact is saved.
	 */
	get dir(): string {
		return this.#dir;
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
		// A scan the system refused, of this directory or the reserved one, is not
		// kept: the next use scans again, and no id is handed out before one
		// succeeds, so none can reuse an existing file.
		this.#initPromise ??= this.#scanExistingIds().catch(error => {
			this.#initPromise = null;
			throw error;
		});
		await this.#initPromise;
	}

	/**
	 * Scan existing artifact files to find the next available ID.
	 * This ensures we don't overwrite artifacts when resuming a session, and that
	 * a seance fork takes no id a store it reads holds. Every file counts whatever
	 * its name form (`<id>.<tool>.log`, `<id>.json`, any `<id>.<ext>`), since
	 * `artifact://<id>` resolves to any of them. Only a missing directory reads
	 * as empty; any other read error (no permission, no free file handles) rejects.
	 */
	async #scanExistingIds(): Promise<void> {
		const files = await this.listFiles();
		for (const reservedDir of this.#reservedIdsDirs) {
			try {
				files.push(...(await fs.readdir(reservedDir)));
			} catch (error) {
				// A missing store reserves nothing. A refused read is not an empty
				// one: an id allocated from it can be one the store holds, and the
				// fork's artifact://<n> would then shadow the store's.
				if (!isEnoent(error)) throw error;
			}
		}
		let maxId = -1;
		for (const file of files) {
			const artifactId = artifactIdHeldByName(file);
			if (artifactId !== undefined) {
				const id = parseInt(artifactId, 10);
				if (id > maxId) maxId = id;
			}
		}
		this.#nextId = maxId + 1;
	}

	/**
	 * Allocate a new artifact path and ID without writing content. IDs are
	 * sequential within the session, and handed out only after the scans above.
	 *
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 */
	async allocatePath(toolType: string): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		const id = String(this.#nextId++);
		const filename = `${id}.${sanitizeToolType(toolType)}.log`;
		return { id, path: path.join(this.#dir, filename) };
	}

	/**
	 * Save content as an artifact and return the artifact ID.
	 *
	 * @param content Full content to save
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 * @returns Artifact ID (numeric string)
	 */
	async save(content: string, toolType: string): Promise<string> {
		const { id, path } = await this.allocatePath(toolType);
		await writeArtifact(path, content);
		return id;
	}

	/**
	 * Check if an artifact exists.
	 * @param id Artifact ID (numeric string)
	 */
	async exists(id: string): Promise<boolean> {
		const files = await this.listFiles();
		return files.some(file => artifactIdFromName(file) === id);
	}

	/**
	 * List all artifact files in the directory.
	 * Returns empty array if directory doesn't exist; rejects when the system refuses the read (no permission, no free
	 * file handles), which a caller must not take for an empty directory.
	 */
	async listFiles(): Promise<string[]> {
		await this.#ready;
		try {
			return await fs.readdir(this.#dir);
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
	}

	/**
	 * Get the full path to an artifact file.
	 * Returns null if artifact doesn't exist; rejects when the system refuses the directory read.
	 *
	 * @param id Artifact ID (numeric string)
	 */
	async getPath(id: string): Promise<string | null> {
		const files = await this.listFiles();
		const match = files.find(file => artifactIdFromName(file) === id);
		return match ? path.join(this.#dir, match) : null;
	}
}
