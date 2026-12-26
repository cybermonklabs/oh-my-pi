/**
 * Session-scoped manager for agent output IDs.
 *
 * Keeps every subagent output id unique within a session without polluting the
 * common case with bookkeeping. A requested name is cleaned to `A-Za-z0-9_-`, then
 * used as is the first time it appears; only a *repeated* name, found without regard
 * to letter case, gets a numeric suffix to disambiguate it (e.g. "Anna", "anna-2",
 * "Anna-3"). When a parent prefix is configured, ids are nested under it (e.g.
 * "Anna.Bob") so hierarchical outputs stay grouped.
 *
 * This enables reliable agent:// URL resolution and prevents artifact
 * collisions across repeated or nested task invocations.
 */
import { RESERVED_AGENT_IDS } from "../session/artifacts-dir-entries";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ADVISOR_TRANSCRIPT_STEM } from "../advisor/transcript-recorder";
import { defaultSessionStorage, type SessionStorage } from "../session/session-storage";
import { generateTaskName, sanitizeAgentId } from "./name-generator";

const JSONL_SUFFIX = ".jsonl";
/** HUD expander click target reserved by the allocator so it cannot name a subagent. */
export const PINNED_HUD_TOGGLE_ID = "@omp:toggle-pinned-hud";

/**
 * Manages agent output ID allocation to ensure uniqueness.
 *
 * The first allocation of a given name keeps the name as-is; subsequent
 * allocations of the same name, found without regard to letter case, get a
 * `-2`, `-3`, … suffix. The fixed entries of the session folder are taken for an
 * id without a parent prefix. On resume, scans existing output and child-session
 * files (a nested manager, the folder of its parent's children) so prior state is
 * never overwritten.
 */
export class AgentOutputManager {
	#initialized = false;
	#initializing: Promise<void> | undefined;
	/**
	 * Final ids already handed out, relative to this manager's scope, in lower case: on a
	 * case-insensitive volume two ids that differ only in letter case name one transcript
	 * and one folder, so ids compare without regard to case.
	 */
	readonly #taken = new Set<string>();
	/** The ids this manager handed out ({@link allocate}) that no spawn has claimed yet ({@link claimAllocation}). */
	readonly #allocated = new Set<string>();
	readonly #getArtifactsDir: () => string | null;
	readonly #getSessionFile: (() => string | undefined) | undefined;
	readonly #parentPrefix: string | undefined;
	readonly #storage: SessionStorage | undefined;

	/**
	 * @param getArtifactsDir The session folder, scanned on the first allocation.
	 * @param options.parentPrefix The id of the agent whose children this manager names.
	 * @param options.getSessionFile That agent's session file. Its children's transcripts are
	 *   written in the file's path without `.jsonl`, so a nested manager scans that folder.
	 * @param options.storage Storage the session's child transcripts are written
	 *   to (the owning session's); omitted, the default session storage at scan time.
	 */
	constructor(
		getArtifactsDir: () => string | null,
		options?: { parentPrefix?: string; getSessionFile?: () => string | undefined; storage?: SessionStorage },
	) {
		this.#getArtifactsDir = getArtifactsDir;
		this.#getSessionFile = options?.getSessionFile;
		this.#parentPrefix = options?.parentPrefix;
		this.#storage = options?.storage;
		// Reserve the advisor transcript stem: a subagent allocated this id would
		// write `<id>.jsonl`, clobbering the advisor's `__advisor.jsonl` in the same
		// artifacts dir. Reserving bumps such a request to `__advisor-2`.
		this.#taken.add(ADVISOR_TRANSCRIPT_STEM.toLowerCase());
		// Reserve the pinned-HUD toggle sentinel the same way: a colliding agent
		// id would be indistinguishable from the expander row in click routing.
		this.#taken.add(PINNED_HUD_TOGGLE_ID.toLowerCase());
		// Reserve each fixed entry of the session folder: an id equal to one would
		// write into it or take it as its own folder. A prefixed id `<parent>.<name>`
		// always holds a dot and is written in its parent's folder, so it cannot name
		// such an entry.
		if (!this.#parentPrefix) for (const id of RESERVED_AGENT_IDS) this.#taken.add(id.toLowerCase());
	}

	/**
	 * Seed the taken-id set from prior output so a resumed session never
	 * reuses a name that would clobber a prior subagent's output.
	 */
	async #ensureInitialized(): Promise<void> {
		if (this.#initialized) return;
		this.#initializing ??= this.#seedFromPriorOutput();
		await this.#initializing;
		this.#initialized = true;
	}

	/** The folder that holds the transcripts of the ids this manager hands out. */
	#scanDir(): string | null {
		const sessionFile = this.#parentPrefix ? this.#getSessionFile?.() : undefined;
		if (sessionFile?.endsWith(JSONL_SUFFIX)) return sessionFile.slice(0, -JSONL_SUFFIX.length);
		return this.#getArtifactsDir();
	}

	/**
	 * Result markdowns are local files. Child transcripts (`<id>.jsonl`) are
	 * written by the task executor through the owning session's storage, which
	 * keeps them as rows, not files, under `session.storage: sql`.
	 */
	async #seedFromPriorOutput(): Promise<void> {
		const dir = this.#scanDir();
		if (!dir) return;

		let files: string[];
		try {
			files = await fs.readdir(dir);
		} catch {
			files = []; // Directory doesn't exist yet
		}
		const storage = this.#storage ?? defaultSessionStorage();
		// Only the folder scanned holds the transcripts this manager's ids could clobber.
		await storage.refresh?.({ dirs: [dir] });
		for (const transcript of storage.listFilesSync(dir, "*.jsonl")) files.push(path.basename(transcript));

		const prefix = this.#parentPrefix ? `${this.#parentPrefix}.` : "";
		for (const file of files) {
			const extension = file.endsWith(".jsonl") ? ".jsonl" : file.endsWith(".md") ? ".md" : undefined;
			if (!extension) continue;
			let rest = file.slice(0, -extension.length);
			if (prefix) {
				// The parent may be spelled in another letter case on disk (see `#taken`).
				if (rest.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
				rest = rest.slice(prefix.length);
			}
			// Requested ids never contain "."; a dot marks a nested child, so this
			// manager only owns the first segment of whatever remains.
			const dot = rest.indexOf(".");
			const segment = dot === -1 ? rest : rest.slice(0, dot);
			if (segment) this.#taken.add(segment.toLowerCase());
		}
	}

	/**
	 * Pick the first free name (base, then `base-2`, `base-3`, …) and reserve it. The
	 * result keeps the request's letter case.
	 */
	#allocateUnique(id: string): string {
		let candidate = id;
		for (let n = 2; this.#taken.has(candidate.toLowerCase()); n++) {
			candidate = `${id}-${n}`;
		}
		this.#taken.add(candidate.toLowerCase());
		const allocated = this.#parentPrefix ? `${this.#parentPrefix}.${candidate}` : candidate;
		this.#allocated.add(allocated);
		return allocated;
	}

	/**
	 * Take the allocation this manager made for `id`, if it still holds one: `true` once for an id {@link allocate}
	 * handed out and no spawn has claimed yet, and `false` for every later call, for an id this manager never
	 * allocated, and for one a caller named itself. The first spawn under an allocated id is the one it was
	 * allocated for — the scan that allocated it had taken every id already in the directory, so nothing is stored
	 * at its transcript path — and a second spawn under the same id is not, whatever the caller says.
	 */
	claimAllocation(id: string): boolean {
		return this.#allocated.delete(id);
	}

	/** Reserve final IDs discovered outside the output directory scan. */
	async reserve(ids: Iterable<string>): Promise<void> {
		await this.#ensureInitialized();
		const prefix = this.#parentPrefix ? `${this.#parentPrefix}.` : "";
		for (const id of ids) {
			let rest = id;
			if (prefix) {
				if (rest.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
				rest = rest.slice(prefix.length);
			}
			const dot = rest.indexOf(".");
			const segment = dot === -1 ? rest : rest.slice(0, dot);
			if (segment) this.#taken.add(segment.toLowerCase());
		}
	}

	/**
	 * Allocate a unique ID.
	 *
	 * The name is first cleaned to `A-Za-z0-9_-` (a path part such as `./` would let it
	 * name an entry of the session folder, or a path outside it); a name that cleans to
	 * nothing gets a generated one.
	 *
	 * @param id Requested ID (e.g., "Anna")
	 * @returns Unique ID ("Anna" first, then "Anna-2", "Anna-3", …)
	 */
	async allocate(id: string): Promise<string> {
		await this.#ensureInitialized();
		return this.#allocateUnique(sanitizeAgentId(id) ?? generateTaskName());
	}
}
