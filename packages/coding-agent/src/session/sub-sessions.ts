/**
 * Subagent session discovery shared by `/export` (HTML) and `/dump all` (zip of text dumps).
 *
 * A session at `<dir>/<name>.jsonl` keeps its subagent sessions at `<dir>/<name>/<AgentId>.jsonl`;
 * each subagent's own children nest the same way under `<dir>/<name>/<AgentId>/`. Advisor
 * transcripts (`__advisor*.jsonl`) share those directories and are only collected when
 * requested. Read-only exports can also include gc-compressed `.jsonl.gz` transcripts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { isAdvisorTranscriptName } from "../advisor/transcript-names";
import { getAgentTombstonePath, localMarkerOfStoredAgent } from "../registry/agent-tombstone";
import { SessionIndexUnconfirmedError } from "./session-storage-errors";
import { awaitSessionArtifactsCopied } from "./artifact-copies";
import { CHANGE_JOURNAL_FILE } from "./artifacts-dir-entries";
import { applyEntryPatches } from "./entry-patches";
import { resolveSessionLeafId, type SessionEntry, type SessionHeader } from "./session-entries";
import { loadEntriesFromFileStream, loadSessionFile, type SessionLoadResult } from "./session-loader";
import { childKeyName, customSessionStorage, defaultSessionStorage, type SessionStorage } from "./session-storage";
import { applyToolResultPrunes } from "./tool-result-prunes";

/** Persisted child transcript (subagent or opted-in advisor), keyed by slash-joined path. */
export interface SubSession {
	/** Transcript stem, e.g. "ToolAsk" or "__advisor.reviewer". */
	agentId: string;
	/** Key of the parent sub-session, or null when spawned by the main session. */
	parent: string | null;
	header: SessionHeader | null;
	entries: SessionEntry[];
	leafId: string | null;
	/** The subagent was explicitly killed (a tombstone sidecar sits next to its transcript). */
	aborted: boolean;
	/** JSONL records skipped as malformed while loading this transcript. */
	malformedRecords: number;
}

/** A child transcript file next to a session, found without reading it. */
export interface SubSessionFile {
	/** Slash-joined id relative to the main session ("ToolAsk", "ToolAsk/Helper"). */
	key: string;
	/** Transcript stem, e.g. "ToolAsk" or "__advisor.reviewer". */
	agentId: string;
	/** Key of the parent sub-session, or null when spawned by the main session. */
	parent: string | null;
	file: string;
	/** A tombstone sidecar sits next to the transcript: the subagent was explicitly killed. */
	aborted: boolean;
}

/** Receives the key of a subagent transcript that exists but has no readable session header. */
export type UnreadableSubSessionHandler = (key: string) => void;

/** Which child transcripts {@link listSubSessionFiles} finds. */
export interface SubSessionScope {
	/** Include advisor transcripts for read-only exports, never task restoration. */
	includeAdvisors?: boolean;
	/** Include gc-compressed transcripts for read-only exports. */
	includeCompressed?: boolean;
	storage?: SessionStorage;
}

/** Read-only discovery scope and malformed-transcript reporting for child collectors. */
export interface CollectSubSessionsOptions extends SubSessionScope {
	onUnreadable?: UnreadableSubSessionHandler;
}

/**
 * Collect subagent session transcripts stored next to a session file.
 *
 * Keys in the returned record are slash-joined ids relative to the main session
 * ("ToolAsk", "ToolAsk/Helper"). Empty files are skipped silently; corrupt ones
 * are skipped and reported to `onUnreadable`. Advisors and compressed transcripts
 * are opt-in, so task restoration and text dumps retain their subagent-only scope.
 */
export async function collectSubSessions(
	sessionFile: string,
	options: CollectSubSessionsOptions = {},
): Promise<Record<string, SubSession>> {
	const result: Record<string, SubSession> = {};
	const storage = options.storage ?? defaultSessionStorage();
	for (const found of await listSubSessionFiles(sessionFile, { ...options, storage })) {
		const sub = await loadSubSession(found, storage, options.onUnreadable);
		if (sub) result[found.key] = sub;
	}
	return result;
}

/**
 * Load one transcript {@link listSubSessionFiles} found, as {@link collectSubSessions} does: undefined
 * for a file gone since the listing, an empty one, or a corrupt or missing header, which is reported
 * to `onUnreadable`. A caller that loads one transcript at a time holds only that one.
 */
export async function loadSubSession(
	found: SubSessionFile,
	storage: SessionStorage,
	onUnreadable?: UnreadableSubSessionHandler,
): Promise<SubSession | undefined> {
	const loaded = await loadCollectedSession(found.file, storage);
	if (!loaded) return undefined;
	const { entries: fileEntries, malformedRecords, invalidHeader } = loaded;
	applyToolResultPrunes(fileEntries);
	applyEntryPatches(fileEntries);
	// Empty files load as [] and are skipped; a corrupt or missing header is reported so exports do
	// not look complete while omitting the transcript.
	if (invalidHeader) {
		onUnreadable?.(found.key);
		return undefined;
	}
	if (fileEntries.length === 0) return undefined;
	const header = (fileEntries.find(e => e.type === "session") as SessionHeader | undefined) ?? null;
	const entries = fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	return {
		agentId: found.agentId,
		parent: found.parent,
		header,
		entries,
		leafId: resolveSessionLeafId(entries),
		aborted: found.aborted,
		malformedRecords,
	};
}

/**
 * Child transcript files stored next to a session file, each before its own
 * children, siblings by name. Reads directories only. Advisors and compressed
 * transcripts are opt-in, as in {@link collectSubSessions}. While this process still copies a moved
 * session's artifacts in, it waits, and past the wait throws `SessionArtifactsPendingError` rather than list part.
 */
export async function listSubSessionFiles(sessionFile: string, scope: SubSessionScope = {}): Promise<SubSessionFile[]> {
	const found: SubSessionFile[] = [];
	const transcriptName =
		scope.includeCompressed && sessionFile.endsWith(".jsonl.gz") ? sessionFile.slice(0, -3) : sessionFile;
	if (!transcriptName.endsWith(".jsonl")) return found;
	const dir = transcriptName.slice(0, -6);
	const storage = customSessionStorage(scope.storage ?? defaultSessionStorage());
	// A key-indexed store lists only the directories it loaded. Read again, so the listing also holds what other
	// processes wrote there; the read brings every level under it.
	await storage?.refresh?.({ dirs: [dir] });
	await awaitSessionArtifactsCopied(transcriptName);
	if (storage) {
		listStoredSubSessions(dir, null, found, scope, storage);
	} else {
		await listSubSessionDir(dir, null, found, scope);
	}
	return found;
}

/**
 * Whether a file name in the folder of a session or subagent names a child transcript that
 * {@link listSubSessionFiles} reads under `scope`: a `.jsonl` name (or `.jsonl.gz` with
 * `includeCompressed`) that is not the change journal, holds no `.bak`, and, unless
 * `includeAdvisors`, is no advisor transcript.
 */
export function isSubSessionTranscriptName(name: string, scope: SubSessionScope = {}): boolean {
	const compressed = name.endsWith(".jsonl.gz");
	if (compressed && !scope.includeCompressed) return false;
	const transcriptName = compressed ? name.slice(0, -3) : name;
	return (
		transcriptName.endsWith(".jsonl") &&
		transcriptName !== CHANGE_JOURNAL_FILE &&
		!name.includes(".bak") &&
		(scope.includeAdvisors === true || !isAdvisorTranscriptName(transcriptName))
	);
}

/** Decompress archives as the central session parser reads them: neither the archive nor its JSONL is held whole. */
async function loadCollectedSession(file: string, storage: SessionStorage): Promise<SessionLoadResult | null> {
	if (!file.endsWith(".jsonl.gz")) return loadSessionFile(file, storage);
	try {
		return await loadEntriesFromFileStream(file, {
			throwIfMissing: true,
			chunks: Bun.file(file).stream().pipeThrough(new DecompressionStream("gzip")),
		});
	} catch (err) {
		// Match the plain loader when gc removes a transcript after discovery.
		if (isEnoent(err)) return null;
		throw err;
	}
}

/** Custom backends list transcript keys, not directories; only descend through a known transcript. */
function listStoredSubSessions(
	dir: string,
	parentKey: string | null,
	out: SubSessionFile[],
	scope: SubSessionScope,
	storage: SessionStorage,
): void {
	const resolvedDir = path.resolve(dir);
	for (const file of storage.listFilesSync(dir, "*.jsonl").sort()) {
		const name = childKeyName(resolvedDir, file, 1);
		if (!name || !isSubSessionTranscriptName(name, scope)) continue;
		const agentId = name.slice(0, -6);
		const key = parentKey ? `${parentKey}/${agentId}` : agentId;
		let tombstoned: boolean;
		try {
			tombstoned = storage.existsSync(getAgentTombstonePath(file));
		} catch (err) {
			// A kill marker the store holds as unconfirmed (a write of it has an outcome the index has not read back):
			// whether the agent was killed is not known, so it and its own subagents stay out of this listing.
			if (err instanceof SessionIndexUnconfirmedError) continue;
			throw err;
		}
		out.push({
			key,
			agentId,
			parent: parentKey,
			file,
			aborted: tombstoned || localMarkerOfStoredAgent(file) !== undefined,
		});
		if (agentId && agentId !== "." && agentId !== "..") {
			listStoredSubSessions(file.slice(0, -6), key, out, scope, storage);
		}
	}
}

async function listSubSessionDir(
	dir: string,
	parentKey: string | null,
	out: SubSessionFile[],
	scope: SubSessionScope,
): Promise<void> {
	let dirents: fs.Dirent[];
	try {
		dirents = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || (err as NodeJS.ErrnoException).code === "ENOTDIR") return;
		throw err;
	}
	const fileNames = new Set<string>();
	const childDirectories = new Set<string>();
	for (const dirent of dirents) {
		if (dirent.isFile()) fileNames.add(dirent.name);
		else if (dirent.isDirectory()) childDirectories.add(dirent.name);
	}
	for (const name of [...fileNames].sort()) {
		if (!isSubSessionTranscriptName(name, scope)) continue;
		const compressed = name.endsWith(".jsonl.gz");
		const transcriptName = compressed ? name.slice(0, -3) : name;
		// A live transcript wins over an archive of the same session during gc.
		if (compressed && fileNames.has(transcriptName)) continue;
		const agentId = transcriptName.slice(0, -6);
		const key = parentKey ? `${parentKey}/${agentId}` : agentId;
		out.push({
			key,
			agentId,
			parent: parentKey,
			file: path.join(dir, name),
			aborted:
				fileNames.has(getAgentTombstonePath(transcriptName)) ||
				(compressed && fileNames.has(getAgentTombstonePath(name))),
		});
		// Only descend into real child directories: a transcript stem such as "." or ".."
		// would revisit an ancestor, and symlinked directories can loop back into the tree.
		if (childDirectories.has(agentId)) {
			await listSubSessionDir(path.join(dir, agentId), key, out, scope);
		}
	}
}
