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

export type CaptureArtifactRemoval = (remove: () => Promise<void>, keep: () => void) => void;

type ArtifactFileIdentity = { dev: bigint; ino: bigint; ctimeNs: bigint };

async function artifactFileIdentity(file: string): Promise<ArtifactFileIdentity | undefined> {
	try {
		return await fs.lstat(file, { bigint: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return undefined;
	}
}

function sameArtifactInode(expected: ArtifactFileIdentity, actual: ArtifactFileIdentity): boolean {
	return expected.dev === actual.dev && expected.ino === actual.ino;
}

function sameArtifactFile(expected: ArtifactFileIdentity, actual: ArtifactFileIdentity | undefined): boolean {
	return actual !== undefined && sameArtifactInode(expected, actual) && expected.ctimeNs === actual.ctimeNs;
}

/** Tracks exact files while a result is still deciding whether to keep its spill. */
export class PendingArtifactSpills {
	readonly #pending = new Set<Map<string, ArtifactFileIdentity>>();
	#tail = Promise.resolve();

	/** Serialize spill writes and removals with copies and physical moves. */
	run<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(operation);
		this.#tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/**
	 * Copy a session's artifacts to the copy the conversation goes on in. A spill whose result is still deciding goes
	 * with it under the same receipt: the result may publish in the copy, so its link must name a file there and the
	 * copy's next id must not reuse it. A keep keeps every name; a discard removes every name.
	 */
	async copyArtifacts(source: string, destination: string): Promise<void> {
		await this.run(async () => {
			const sourcePrefix = path.resolve(source) + path.sep;
			const held: { files: Map<string, ArtifactFileIdentity>; copy: string }[] = [];
			for (const files of this.#pending) {
				for (const [file, identity] of files) {
					if (!file.startsWith(sourcePrefix) || !sameArtifactFile(identity, await artifactFileIdentity(file))) {
						continue;
					}
					const copy = path.resolve(destination, file.slice(sourcePrefix.length));
					// The copy does not replace a file already there, and that file is not the receipt's to remove.
					if (!(await artifactFileIdentity(copy))) held.push({ files, copy });
				}
			}
			// Make the directory first in case the destination already has artifacts.
			await fs.mkdir(destination, { recursive: true });
			await fs.cp(source, destination, { recursive: true, force: false, errorOnExist: false });
			for (const { files, copy } of held) {
				const copied = await artifactFileIdentity(copy);
				if (copied) files.set(copy, copied);
			}
		});
	}

	async save(
		manager: ArtifactManagerApi,
		content: string,
		toolType: string,
		captureRemoval: CaptureArtifactRemoval,
	): Promise<string> {
		const files = new Map<string, ArtifactFileIdentity>();
		this.#pending.add(files);
		const keep = () => {
			this.#pending.delete(files);
		};
		// Allocation can wait for a store to seed or for a remote reply. Only the
		// actual write and its identity capture belong inside the move boundary.
		const save = manager.allocatePath(toolType).then(target =>
			this.run(async () => {
				await writeArtifact(target.path, content);
				files.set(path.resolve(target.path), await fs.lstat(target.path, { bigint: true }));
				return target.id;
			}),
		);
		captureRemoval(async () => {
			await save.catch(() => undefined);
			await this.run(async () => {
				try {
					const captured: string[] = [];
					for (const [file, identity] of files) {
						if (sameArtifactFile(identity, await artifactFileIdentity(file))) captured.push(file);
					}
					// Check every name before unlinking any, since unlinking one
					// hard link changes the ctime seen by the others.
					const results = await Promise.allSettled(captured.map(file => fs.rm(file, { force: true })));
					const failure = results.find(result => result.status === "rejected");
					if (failure?.status === "rejected") throw failure.reason;
				} finally {
					keep();
				}
			});
		}, keep);
		try {
			return await save;
		} catch (error) {
			keep();
			throw error;
		}
	}

	/** A directory rename preserves the identities of the files inside it. */
	directoryRenamed(from: string, to: string): void {
		const sourcePrefix = path.resolve(from) + path.sep;
		for (const files of this.#pending) {
			for (const file of [...files.keys()]) {
				if (!file.startsWith(sourcePrefix)) continue;
				const identity = files.get(file)!;
				files.delete(file);
				files.set(path.resolve(to, file.slice(sourcePrefix.length)), identity);
			}
		}
	}

	/** Record a merge placement only when the source is still the captured spill. */
	async moveFile(from: string, to: string, place: () => Promise<"linked" | "copied">): Promise<void> {
		const source = path.resolve(from);
		const candidates = [...this.#pending].filter(files => files.has(source));
		const original = candidates.length > 0 ? await artifactFileIdentity(source) : undefined;
		const placement = await place();
		if (!original) return;
		const files = candidates.find(files => sameArtifactFile(original, files.get(source)));
		if (!files) return;

		const destination = path.resolve(to);
		const moved = await artifactFileIdentity(destination);
		if (moved && (placement === "copied" || sameArtifactInode(original, moved))) files.set(destination, moved);
		// Link or unlink can change the original inode's ctime. Refresh its
		// other known names, including the source if its unlink failed.
		for (const [file, identity] of files) {
			if (file === destination || !sameArtifactFile(original, identity)) continue;
			const current = await artifactFileIdentity(file);
			if (current && sameArtifactInode(original, current)) files.set(file, current);
			else files.delete(file);
		}
	}
}

/** A journal copy can start from a path without a reference to its open SessionManager. */
export const pendingArtifactSpills = new PendingArtifactSpills();

/**
 * Artifact surface shared by a session and the subagents that adopt its
 * manager. {@link ArtifactManager} implements it on the owning thread; a
 * subagent worker holds a remote implementation whose ids come from the owner
 * (`thread/services/runtime-remote.ts`), so ids stay unique across the tree.
 */
export interface ArtifactManagerApi {
	/** Artifact directory path; may not exist until the first artifact is saved. */
	readonly dir: string;
	/** Allocate the next artifact id. */
	allocateId(): number;
	/** Allocate a new artifact path and id without writing content. */
	allocatePath(toolType: string): Promise<{ id: string; path: string }>;
	/** Save `content` as a new artifact, optionally capturing how to discard the exact file. */
	save(content: string, toolType: string, captureRemoval?: CaptureArtifactRemoval): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Every artifact file name in the directory; empty when it does not exist. */
	listFiles(): Promise<string[]>;
	/** Full path of an artifact file, or null when it does not exist. */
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
	readonly #reservedIdsDir: string | undefined;
	readonly #pendingSpills: PendingArtifactSpills;

	/**
	 * @param dir Directory that will hold artifact files. Created lazily on first save.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's artifacts in the background). Id scans and lookups wait for it,
	 *   so new ids never collide with copied ones. Must not reject.
	 * @param reservedIdsDir Read-only directory whose ids stay reserved: a seance
	 *   fork allocates past its source's ids so `artifact://<n>` from the inherited
	 *   transcript keeps naming the source artifact.
	 * @param pendingSpills Tracks receipt spills across moves and replacement managers for this session.
	 */
	constructor(
		dir: string,
		ready?: Promise<void>,
		reservedIdsDir?: string,
		pendingSpills = new PendingArtifactSpills(),
	) {
		this.#dir = dir;
		this.#ready = ready;
		this.#reservedIdsDir = reservedIdsDir;
		this.#pendingSpills = pendingSpills;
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
		this.#initPromise ??= this.#scanExistingIds();
		await this.#initPromise;
	}

	/**
	 * Scan existing artifact files to find the next available ID.
	 * This ensures we don't overwrite artifacts when resuming a session.
	 */
	async #scanExistingIds(): Promise<void> {
		const files = await this.listFiles();
		if (this.#reservedIdsDir) {
			try {
				files.push(...(await fs.readdir(this.#reservedIdsDir)));
			} catch {
				// A missing source artifacts dir reserves nothing.
			}
		}
		let maxId = -1;
		for (const file of files) {
			// Files are named: {id}.{toolType}.log
			const match = file.match(/^(\d+)\..*\.log$/);
			if (match) {
				const id = parseInt(match[1], 10);
				if (id > maxId) maxId = id;
			}
		}
		this.#nextId = maxId + 1;
	}

	/**
	 * Atomically allocate next artifact ID.
	 * IDs are sequential within the session.
	 */
	allocateId(): number {
		return this.#nextId++;
	}

	/**
	 * Allocate a new artifact path and ID without writing content.
	 *
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 */
	async allocatePath(toolType: string): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		const id = String(this.allocateId());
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
	async save(content: string, toolType: string, captureRemoval?: CaptureArtifactRemoval): Promise<string> {
		if (captureRemoval) return this.#pendingSpills.save(this, content, toolType, captureRemoval);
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
		return files.some(f => f.startsWith(`${id}.`));
	}

	/**
	 * List all artifact files in the directory.
	 * Returns empty array if directory doesn't exist.
	 */
	async listFiles(): Promise<string[]> {
		await this.#ready;
		try {
			return await fs.readdir(this.#dir);
		} catch {
			return [];
		}
	}

	/**
	 * Get the full path to an artifact file.
	 * Returns null if artifact doesn't exist.
	 *
	 * @param id Artifact ID (numeric string)
	 */
	async getPath(id: string): Promise<string | null> {
		const files = await this.listFiles();
		const match = files.find(f => f.startsWith(`${id}.`));
		return match ? path.join(this.#dir, match) : null;
	}
}
