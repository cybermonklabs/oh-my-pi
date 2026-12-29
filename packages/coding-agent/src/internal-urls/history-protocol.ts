/**
 * Protocol handler for history:// URLs.
 *
 * Exposes agent transcripts as concise markdown. Live refs render from the
 * in-memory message array; parked refs (session disposed, sessionFile
 * retained) load read-only from the JSONL session file — no writer, no lock.
 *
 * Agents that are no longer in the `AgentRegistry` — one-shot helpers
 * unregistered after `finalizeSubagentLifecycle` (`keepAlive: false`, e.g. the
 * `eval` `agent()` bridge), agents released via the Agent Hub / vibe kill, or
 * any agent after a session resume — remain reachable: `resolve`, `complete`,
 * and the index all fall back to scanning artifacts dirs for `<id>.jsonl`,
 * mirroring how `agent://` reads `.md` outputs straight off disk.
 *
 * URL forms:
 * - history:// - Index of all registry + on-disk agents (id, status, kind, last activity)
 * - history://<agentId> - Transcript of that agent (`session/transcript-view.ts`):
 *   complete by default; `?detail=`, `?budget=`, `?turns=` compact or narrow it
 * - history://current/full - Full, caller-bound current branch history (experimental);
 *   bare history://current reads the same unless an agent is named `current`
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { prompt, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { readerIncludesThinking, textWithoutThinking } from "@oh-my-pi/snapcompact";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";
import {
	callerArtifactDir,
	ensurePersistedRoster,
	indexedRosterCurrent,
	indexedRosterRevision,
	isCurrentSessionRosterRef,
	lookOnceMore,
	type RosterLookupScope,
	resolveRosterRoot,
	settledRosterRevision,
} from "../registry/persisted-agents";
import {
	renderTranscriptMessages,
	TRANSCRIPT_KINDS,
	TRANSCRIPT_LEVELS,
	type TranscriptDetailRequest,
	type TranscriptDetails,
	type TranscriptViewOptions,
} from "../session/transcript-view";
import {
	bashExecutionToText,
	pythonExecutionToText,
	type BashExecutionMessage,
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	type PythonExecutionMessage,
} from "../session/messages";
import { loadSessionMessagesReadOnly } from "../session/session-loader";
import {
	defaultSessionStorage,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
	transcriptStorageKey,
} from "../session/session-storage";
import type { SessionEntry } from "../session/session-entries";
import historyPromptDoc from "../prompts/internal-urls/history.md" with { type: "text" };
import { artifactsDirsFromRegistry, sessionFilesFromDisk } from "./registry-helpers";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
} from "./types";

/**
 * On-disk transcript ids for `complete()`, per storage and keyed by the
 * scanned dir set. Completion runs per keystroke and the scan is recursive,
 * so a short reuse window replaces a full rescan on every key; a storage's
 * ids never answer for another storage's caller.
 */
const completionDiskIds = new WeakMap<SessionStorage, LRUCache<string, Promise<string[]>>>();

/** The completion id cache for `storage`, created on first use. */
function completionCacheFor(storage: SessionStorage): LRUCache<string, Promise<string[]>> {
	let cache = completionDiskIds.get(storage);
	if (!cache) {
		cache = new LRUCache<string, Promise<string[]>>({ max: 8, ttl: 2000 });
		completionDiskIds.set(storage, cache);
	}
	return cache;
}

function diskIdsForCompletion(storage: SessionStorage): Promise<string[]> {
	const cache = completionCacheFor(storage);
	const key = artifactsDirsFromRegistry().join("\0");
	const cached = cache.get(key);
	if (cached) return cached;
	const files = sessionFilesFromDisk(undefined, { storage });
	const ids = files.then(files => [...files.keys()]);
	cache.set(key, ids);
	ids.catch(() => cache.delete(key));
	return ids;
}

interface CallerDiskFiles {
	storageKey: object;
	files: Map<string, string>;
	/** Plain file stores: the directory stamps the listing took. */
	directories?: TranscriptDirectorySnapshot;
	/** Indexed stores: the roster revision whose caller-tree rows the listing read. */
	revision?: number;
}

// Even a settled roster cannot see another process write. Reuse a file-backed
// listing only while its directories are unchanged, and an indexed listing
// only while a refreshed index still matches the roster it was read under.
// Other stores list again.
const callerDiskByRegistry = new WeakMap<AgentRegistryApi, LRUCache<string, CallerDiskFiles>>();

/**
 * Transcripts in the caller's tree, by id. `verifiedRevision` is the indexed
 * roster revision this lookup has just matched against a refreshed index.
 */
async function callerDiskFiles(
	registry: AgentRegistryApi,
	root: string,
	sessionFile: string | undefined,
	storage: SessionStorage,
	verifiedRevision: number | undefined,
): Promise<Map<string, string>> {
	const artifactDir = callerArtifactDir(root, sessionFile, storage);
	let cache = callerDiskByRegistry.get(registry);
	const storageKey = transcriptStorageKey(storage);
	const entry = cache?.get(artifactDir);
	if (
		entry?.storageKey === storageKey &&
		(entry.directories
			? entry.directories.isCurrent()
			: verifiedRevision !== undefined && entry.revision === verifiedRevision)
	) {
		return entry.files;
	}
	cache?.delete(artifactDir);
	const directories = storage.trackTranscriptDirectories?.();
	if (!directories && !storage.trackTranscriptIndex) {
		return sessionFilesFromDisk(artifactDir, { onlyPreferred: true, storage });
	}
	const files = await sessionFilesFromDisk(artifactDir, {
		onlyPreferred: true,
		storage,
		directorySnapshot: directories,
	});
	// The listing refreshed the index: keep it only while the rows are still the roster's.
	const revision = directories ? undefined : indexedRosterRevision(registry, root, storage);
	if (directories ? directories.isCurrent() : revision !== undefined) {
		if (!cache) {
			cache = new LRUCache({ max: 8 });
			callerDiskByRegistry.set(registry, cache);
		}
		cache.set(artifactDir, { storageKey, files, directories, revision });
	}
	return files;
}

/**
 * Detail of a bare `history://<id>`: user and assistant text whole, calls one
 * line each, thinking and results left out.
 */
const COMPLETE_DETAIL: TranscriptDetails = {
	user: "full",
	assistant: "full",
	thinking: "omit",
	call: "normal",
	result: "omit",
};
/** Smallest `?budget=`, as for `archive.transcript`. */
const MIN_BUDGET = 500;

/**
 * Transcript view options of a `history://<id>` URL. Bare, the view is
 * {@link COMPLETE_DETAIL} without a budget, so `grep` and line selectors see
 * every turn. `?detail=` (`brief`, or `user:full,call:brief`), `?budget=`
 * (characters; kinds left to `auto` compact until it fits), and `?turns=`
 * (`-1`, `3,5`) work as in `archive.transcript`.
 *
 * @throws {Error} when a parameter is malformed.
 */
function historyViewOptions(url: InternalUrl, title: string): TranscriptViewOptions {
	const detail = url.searchParams.get("detail");
	const budget = url.searchParams.get("budget");
	const turns = url.searchParams.get("turns");
	return {
		budget: budget === null ? Number.POSITIVE_INFINITY : parseBudget(budget),
		detail: detail !== null ? parseDetail(detail) : budget !== null ? "auto" : COMPLETE_DETAIL,
		turns: turns === null ? undefined : parseTurns(turns),
		window: undefined,
		title,
	};
}

/** `brief`, or per-kind `user:full,call:brief`. */
function parseDetail(text: string): TranscriptDetailRequest {
	const all = TRANSCRIPT_LEVELS.find(level => level === text);
	if (all) return all;
	const request: Partial<TranscriptDetails> = {};
	for (const pair of text.split(",")) {
		const [name, value] = pair.split(":");
		const kind = TRANSCRIPT_KINDS.find(candidate => candidate === name);
		const level = TRANSCRIPT_LEVELS.find(candidate => candidate === value);
		if (!kind || !level) {
			throw new Error(
				`history:// detail takes ${TRANSCRIPT_LEVELS.join(", ")}, or kind:level pairs like user:full,call:brief; got "${text}"`,
			);
		}
		if (level !== "auto") request[kind] = level;
	}
	return request;
}

function parseBudget(text: string): number {
	const budget = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!(budget >= MIN_BUDGET)) {
		throw new Error(`history:// budget must be a whole number of characters, at least ${MIN_BUDGET}; got "${text}"`);
	}
	return budget;
}

/** `3` (one turn), `3,5` (inclusive); negatives count back from the last turn. */
function parseTurns(text: string): number | [number, number] {
	const match = /^(-?\d+)(?:,(-?\d+))?$/.exec(text);
	if (!match) throw new Error(`history:// turns takes a turn or a range like 3,5 or -3,-1; got "${text}"`);
	return match[2] === undefined ? Number(match[1]) : [Number(match[1]), Number(match[2])];
}

interface HistoryScope {
	/** Caller root's artifact dir, scanned first by on-disk fallbacks. */
	preferredArtifactDir?: string;
	/** Storage holding the caller's transcript tree ({@link ResolveContext.storage}). */
	storage: SessionStorage;
}

interface DiskTranscript {
	id: string;
	file: string;
}

function matchDiskTranscript(
	files: Map<string, string>,
	agentId: string,
	exactOnly = false,
): DiskTranscript | undefined {
	const exact = files.get(agentId);
	if (exact) return { id: agentId, file: exact };
	if (exactOnly) return undefined;
	const lower = agentId.toLowerCase();
	let match: DiskTranscript | undefined;
	for (const [id, file] of files) {
		if (id.toLowerCase() === lower) match = { id, file };
	}
	return match;
}

type RefLookup = HistoryScope &
	({ ref: AgentRef } | { ref?: undefined; disk: DiskTranscript } | { ref?: undefined; visible: AgentRef[] });

/**
 * `full` for `history://current/full`, `bare` for `history://current` (which
 * means the same unless an agent is named `current`), undefined for any other
 * id; throws for any other `current/<path>`.
 */
function currentRoute(url: InternalUrl): "full" | "bare" | undefined {
	const agentId = url.rawHost || url.hostname;
	if (agentId.toLowerCase() !== "current") return undefined;
	if (!url.pathname || url.pathname === "/") return "bare";
	if (url.pathname !== "/full" || url.search || url.hash) {
		throw new Error("Invalid history://current route; use exactly history://current/full (selectors may follow it)");
	}
	return "full";
}

/** Humanize a last-activity timestamp as `Ns/Nm/Nh/Nd ago`. */
function formatAgo(timestamp: number): string {
	const diffMs = Math.max(0, Date.now() - timestamp);
	const secs = Math.floor(diffMs / 1000);
	if (secs < 60) return `${secs}s ago`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/** One row of the history index — either a registered ref or a disk-only transcript. */
interface IndexEntry {
	id: string;
	status: string;
	kind: string;
	parent: string;
	lastActivity: string;
}

function jsonFence(text: string): string {
	let longestBacktickRun = 0;
	for (const match of text.matchAll(/`+/g)) {
		longestBacktickRun = Math.max(longestBacktickRun, match[0].length);
	}
	const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
	return `${fence}json\n${text}\n${fence}`;
}

/**
 * `value`, part of a session entry, as a fenced JSON block: indented, or on
 * one line when it nests past `INDENTED_JSON_LEVELS` levels, where indented
 * text grows with the square of the depth and `JSON.stringify` runs out of
 * stack near 40,000 levels while an entry nests up to 400,000.
 */
function entryJsonFence(value: unknown): string {
	return jsonFence(stringifyDeepJson(value, { space: 2 }) ?? "null");
}

function appendTextContent(lines: string[], content: string | readonly { type: string; text?: string }[]): void {
	if (typeof content === "string") {
		lines.push(content);
		return;
	}
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") lines.push(block.text);
		else if (block.type === "image") lines.push("[image]");
	}
}

/** A summary as the reader may see it: snapcompact `¶think:` sections go when it excludes reasoning. */
function summaryText(text: string, includeThinking: boolean): string {
	return includeThinking ? text : textWithoutThinking(text);
}

function appendRawMessage(lines: string[], message: AgentMessage, includeThinking: boolean): void {
	switch (message.role) {
		case "user":
		case "developer":
			lines.push(`### ${message.role}`);
			appendTextContent(lines, message.content);
			return;
		case "assistant": {
			const assistantMessage = message as AssistantMessage;
			lines.push("### assistant");
			for (const block of assistantMessage.content) {
				if (block.type === "text") lines.push(block.text);
				else if (block.type === "thinking") {
					if (includeThinking) lines.push("<thinking>", block.thinking, "</thinking>");
				} else if (block.type === "toolCall") {
					lines.push(`#### tool call: ${block.name} (${block.id})`);
					lines.push(entryJsonFence(block.arguments));
				} else if (block.type === "redactedThinking") {
					// Opaque provider-encrypted reasoning: keep a marker for the
					// block's presence, not the undecipherable blob.
					lines.push(`[redacted thinking: ${block.data.length} chars omitted]`);
				} else if (block.type === "anthropicServerTool") {
					// Serialize the complete retained server block. Reconstructing a
					// projected subset silently drops metadata (e.g. `caller`) that
					// recovery may need, and server-side search results can hold the
					// only copy of research from before the rollover.
					lines.push(`#### server tool: ${block.block.type}`);
					lines.push(entryJsonFence(block.block));
				} else if (block.type === "image") {
					// Metadata only: base64 bytes are not recoverable text and would
					// dominate the rendered history.
					lines.push(`[image: ${block.mimeType}, ${block.data.length} base64 chars omitted]`);
				} else if (block.type === "fallback") {
					lines.push(`[provider fallback: ${block.from.model} to ${block.to.model}]`);
				}
			}
			return;
		}
		case "toolResult":
			lines.push(`### tool result: ${message.toolName} (${message.toolCallId})${message.isError ? " [error]" : ""}`);
			appendTextContent(lines, message.content);
			return;
		case "bashExecution": {
			const bashMessage = message as BashExecutionMessage;
			lines.push(
				"### bash execution",
				bashExecutionToText(bashMessage),
				jsonFence(
					JSON.stringify(
						{
							exitCode: bashMessage.exitCode,
							cancelled: bashMessage.cancelled,
							truncated: bashMessage.truncated,
							meta: bashMessage.meta,
							imageCount: bashMessage.images?.length ?? 0,
						},
						null,
						2,
					) ?? "null",
				),
			);
			return;
		}
		case "pythonExecution": {
			const pythonMessage = message as PythonExecutionMessage;
			lines.push(
				"### python execution",
				pythonExecutionToText(pythonMessage),
				jsonFence(
					JSON.stringify(
						{
							exitCode: pythonMessage.exitCode,
							cancelled: pythonMessage.cancelled,
							truncated: pythonMessage.truncated,
							meta: pythonMessage.meta,
						},
						null,
						2,
					) ?? "null",
				),
			);
			return;
		}
		case "custom":
		case "hookMessage": {
			const customMessage = message as CustomMessage | HookMessage;
			lines.push(`### ${customMessage.role} (${customMessage.customType})`);
			appendTextContent(lines, customMessage.content);
			return;
		}
		case "branchSummary": {
			const branchSummary = message as BranchSummaryMessage;
			lines.push(
				`### branch summary (from ${branchSummary.fromId})`,
				summaryText(branchSummary.summary, includeThinking),
			);
			return;
		}
		case "compactionSummary": {
			const compactionSummary = message as CompactionSummaryMessage;
			lines.push(
				`### compaction summary (${compactionSummary.tokensBefore} tokens before)`,
				summaryText(compactionSummary.summary, includeThinking),
			);
			return;
		}
		case "fileMention": {
			const fileMention = message as FileMentionMessage;
			lines.push("### file mention");
			for (const file of fileMention.files) {
				lines.push(`<file path="${file.path}">`);
				if (file.content) lines.push(file.content);
				if (file.image) lines.push("[image]");
				lines.push("</file>");
			}
			return;
		}
		default:
			lines.push(entryJsonFence(message));
			return;
	}
}

function renderRawEntry(lines: string[], entry: SessionEntry, includeThinking: boolean): void {
	lines.push(
		`## Entry ${entry.id} · ${entry.type}`,
		"",
		`Parent: ${entry.parentId ?? "root"}`,
		`Timestamp: ${entry.timestamp}`,
		"",
	);
	if (entry.type === "message") {
		appendRawMessage(lines, entry.message, includeThinking);
		return;
	}
	if (entry.type === "compaction") {
		lines.push(
			"> Context window boundary: compaction",
			"",
			`First kept entry: ${entry.firstKeptEntryId}`,
			`Tokens before: ${entry.tokensBefore}`,
			"",
			summaryText(entry.summary, includeThinking),
		);
		return;
	}
	if (entry.type === "reset_boundary") {
		lines.push("> Context window boundary: reset");
		return;
	}
	if (entry.type === "branch_summary") {
		lines.push(`From entry: ${entry.fromId}`, "", summaryText(entry.summary, includeThinking));
		return;
	}
	lines.push(entryJsonFence(entry));
}

/**
 * Render every persisted entry on the caller's live branch without the
 * compaction filters that shape model context. Each block begins with the
 * durable session-entry id, making references unambiguous across compactions
 * and branch rewinds. `includeThinking: false` leaves assistant reasoning out,
 * for a reader whose classifier refuses its own reasoning quoted back as text
 * (`classifier-cot-extraction`, Claude's `reasoning_extraction`).
 */
export function formatCurrentBranchFullHistory(
	entries: readonly SessionEntry[],
	options: { includeThinking: boolean } = { includeThinking: true },
): string {
	const lines = [
		"# Current branch — full history",
		"",
		"Source: caller-bound live session branch. Context-window boundaries are retained below; this view never uses a registry or on-disk fallback.",
		"",
	];
	for (const entry of entries) {
		renderRawEntry(lines, entry, options.includeThinking);
		lines.push("");
	}
	return `${lines.join("\n").trim()}\n`;
}

/**
 * Handler for history:// URLs.
 *
 * Resolves agent ids against the global AgentRegistry, then falls back to
 * on-disk `.jsonl` transcripts, serving read-only history for live, parked,
 * and unregistered agents alike.
 */
export class HistoryProtocolHandler implements ProtocolHandler {
	readonly scheme = "history";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: false, linkable: true };

	/** Names `read` and `grep` only for a session that has them; without a host, neither. */
	promptDoc(host?: SchemeHost): string {
		return prompt.render(historyPromptDoc, { tools: host?.tools ?? [] }).trim();
	}

	/**
	 * The JSONL session file the transcript is rendered from. The index and
	 * `history://current/full` render from memory, so they locate to null, as
	 * do live agents without a session file and unknown ids.
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		const current = currentRoute(url);
		if (current === "full") return null;
		const agentId = url.rawHost || url.hostname;
		if (!agentId) return null;
		const lookup = await this.#lookup(agentId, context);
		if ("disk" in lookup) return lookup.disk.file;
		const { ref, preferredArtifactDir, storage } = lookup;
		if (!ref && current === "bare") return null;
		if (ref?.sessionFile) return ref.sessionFile;
		if (ref?.session) return null;
		return (await this.#findOnDisk(ref?.id ?? agentId, storage, preferredArtifactDir))?.file ?? null;
	}

	/**
	 * An exact ref can answer without restoring the roster unless it is parked
	 * in another tree. A foreign ref needs a settled caller roster, and on an
	 * indexed store a refreshed index that still matches it, before the caller
	 * tree's transcripts are checked for one that takes precedence. Without
	 * that, as on a miss, the lookup waits for the roster re-scan that covers
	 * it and looks once more ({@link lookOnceMore}), since an agent here that
	 * just ended is absent until that re-scan offers it as parked. Exact ids
	 * take precedence over case-insensitive matches.
	 */
	async #lookup(agentId: string, context: ResolveContext | undefined): Promise<RefLookup> {
		const storage = context?.storage ?? defaultSessionStorage();
		const registry = AgentRegistry.global();
		const sessionFile = context?.sessionFile;
		const rootSessionFile = sessionFile ? await resolveRosterRoot(registry, sessionFile, storage) : undefined;
		const preferredArtifactDir = rootSessionFile && callerArtifactDir(rootSessionFile, sessionFile, storage);
		/** The exact ref when it answers for the caller's tree; read again after every wait. */
		const callerRef = (): AgentRef | undefined => {
			const ref = registry.get(agentId);
			return ref && ref.kind !== "advisor" && isCurrentSessionRosterRef(ref, rootSessionFile) ? ref : undefined;
		};
		let current = callerRef();
		if (current) return { ref: current, preferredArtifactDir, storage };
		let exact = registry.get(agentId);
		const lower = agentId.toLowerCase();
		const foreign =
			!!rootSessionFile &&
			((!!exact && exact.kind !== "advisor") ||
				registry.list().some(candidate => candidate.kind !== "advisor" && candidate.id.toLowerCase() === lower));
		// The caller-tree listing below finds transcripts the roster has not
		// registered, so a plain store skips discovery on a settled roster. An
		// indexed store also needs proof that no caller-tree row has changed.
		let verifiedRevision: number | undefined;
		let skipDiscovery = false;
		if (foreign && rootSessionFile) {
			if (storage.trackTranscriptIndex) {
				verifiedRevision = await indexedRosterCurrent(registry, rootSessionFile, storage, sessionFile);
				skipDiscovery = verifiedRevision !== undefined;
			} else {
				skipDiscovery = settledRosterRevision(registry, rootSessionFile) !== undefined;
			}
		}
		if (sessionFile && !skipDiscovery) {
			// An indexed store whose check failed waits for a roster that refreshed it.
			const scope: RosterLookupScope = {
				sessionFile,
				storage,
				reuse: foreign && storage.trackTranscriptIndex ? "verified" : undefined,
			};
			// A foreign lookup looks for the caller's own ref; any other for an exact ref.
			await lookOnceMore(
				registry,
				() => {
					const ref = registry.get(agentId);
					return ref && ref.kind !== "advisor" && (!foreign || callerRef()) ? true : undefined;
				},
				scope,
			);
		}
		// The registry can change while the index check or discovery waits: an
		// exact caller ref read now answers below without a caller-tree listing.
		exact = registry.get(agentId);

		let fallback = exact;
		if (!fallback || fallback.kind === "advisor") {
			const visible = registry.list().filter(ref => ref.kind !== "advisor");
			fallback = undefined;
			for (const candidate of visible) {
				if (candidate.id.toLowerCase() !== lower) continue;
				if (isCurrentSessionRosterRef(candidate, rootSessionFile)) {
					// The roster may not have registered an exact caller transcript yet.
					const file =
						rootSessionFile &&
						(await callerDiskFiles(registry, rootSessionFile, sessionFile, storage, verifiedRevision)).get(
							agentId,
						);
					current = callerRef();
					if (current) return { ref: current, preferredArtifactDir, storage };
					if (file) return { disk: { id: agentId, file }, preferredArtifactDir, storage };
					return { ref: candidate, preferredArtifactDir, storage };
				}
				fallback ??= candidate;
			}
			if (!fallback) return { visible, preferredArtifactDir, storage };
		}

		// Discovery can leave a caller transcript unregistered, for example if it
		// has only a header. Check the caller's tree before serving a foreign ref.
		if (rootSessionFile && !isCurrentSessionRosterRef(fallback, rootSessionFile)) {
			const files = await callerDiskFiles(registry, rootSessionFile, sessionFile, storage, verifiedRevision);
			current = callerRef();
			if (current) return { ref: current, preferredArtifactDir, storage };
			const disk = matchDiskTranscript(files, agentId, fallback.id === agentId);
			if (disk) {
				return { disk, preferredArtifactDir, storage };
			}
		}
		return { ref: fallback, preferredArtifactDir, storage };
	}

	#resolveCurrentFull(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		if (!context?.experimentalContextManagement) {
			throw new Error(
				"history://current/full is available only when compaction.experimentalContextManagement is enabled; " +
					"list agent transcripts with history://",
			);
		}
		const branch = context.getSessionBranch?.();
		if (!branch) {
			throw new Error("history://current/full requires a bound live session branch");
		}
		// The caller reads its own branch: reasoning goes back to the model that wrote it.
		const reader = context.session?.getActiveModel?.();
		const content = formatCurrentBranchFullHistory(branch, {
			includeThinking: reader !== undefined && readerIncludesThinking(reader),
		});
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: ["Source: caller-bound live session branch (full, uncompacted)"],
		};
	}
	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const current = currentRoute(url);
		if (current === "full") return this.#resolveCurrentFull(url, context);
		const agentId = url.rawHost || url.hostname;
		if (!agentId) {
			const content = await this.#renderIndex(context);
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
			};
		}

		const lookup = await this.#lookup(agentId, context);
		if ("disk" in lookup) return this.#renderDiskTranscript(url, lookup.disk, lookup.storage);
		const { ref, preferredArtifactDir, storage } = lookup;
		// No agent is named `current`: the caller means its own session's history.
		if (!ref && current === "bare") return this.#resolveCurrentFull(url, context);
		if (!ref) {
			// Registry miss — the agent may have been unregistered or lost on resume.
			const disk = await this.#findOnDisk(agentId, storage, preferredArtifactDir);
			if (disk) return this.#renderDiskTranscript(url, disk, storage);

			const known = lookup.visible.map(candidate => candidate.id);
			const knownStr = known.length > 0 ? known.join(", ") : "none";
			throw new Error(`Unknown agent: ${agentId}\nKnown agents: ${knownStr}\nList all with history://`);
		}

		const notes: string[] = [];
		let messages: readonly AgentMessage[];
		if (ref.session) {
			messages = ref.session.messages;
			notes.push("Source: live session");
		} else if (ref.sessionFile) {
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, storage);
			notes.push(`Source: session file (read-only, ${ref.status})`);
		} else {
			// No live session and no retained sessionFile — try the disk scan before
			// giving up, in case the transcript lingers under an artifacts dir.
			const disk = await this.#findOnDisk(ref.id, storage, preferredArtifactDir);
			if (disk) return this.#renderDiskTranscript(url, disk, storage);
			if (ref.status === "running") {
				// Registered before its session or JSONL exists: the worker is alive,
				// its transcript just has not been written yet.
				const content = [
					`# ${ref.id} (${ref.status})`,
					"",
					"No transcript has been written yet.",
					`Started ${formatAgo(ref.createdAt)}.`,
					"",
				].join("\n");
				return {
					url: url.href,
					content,
					contentType: "text/markdown",
					size: Buffer.byteLength(content, "utf-8"),
					notes: ["Source: agent registry (no transcript yet)"],
				};
			}
			throw new Error(`Agent ${ref.id} has no transcript: session is gone and no session file was retained`);
		}

		const content = renderTranscriptMessages(messages, historyViewOptions(url, `# ${ref.id} (${ref.status})`)).text;
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: ref.sessionFile ?? undefined,
			notes,
		};
	}

	async #renderDiskTranscript(
		url: InternalUrl,
		match: DiskTranscript,
		storage: SessionStorage,
	): Promise<InternalResource> {
		const messages = await loadSessionMessagesReadOnly(match.file, storage);
		const content = renderTranscriptMessages(messages, historyViewOptions(url, `# ${match.id} (on disk)`)).text;
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: match.file,
			notes: ["Source: session file (read-only, unregistered)"],
		};
	}

	/** On-disk `<id>.jsonl` for `agentId`: exact id wins, else the last case-insensitive match. */
	async #findOnDisk(
		agentId: string,
		storage: SessionStorage,
		preferredArtifactDir?: string,
	): Promise<DiskTranscript | undefined> {
		return matchDiskTranscript(await sessionFilesFromDisk(preferredArtifactDir, { storage }), agentId);
	}

	async #renderIndex(context: ResolveContext | undefined): Promise<string> {
		const storage = context?.storage ?? defaultSessionStorage();
		const registry = AgentRegistry.global();
		// The index includes parked transcripts that have not been registered yet.
		const rootSessionFile = context?.sessionFile
			? await ensurePersistedRoster(registry, context.sessionFile, storage)
			: undefined;
		const refs = registry.list().filter(ref => ref.kind !== "advisor");
		const preferredArtifactDir = rootSessionFile && callerArtifactDir(rootSessionFile, context?.sessionFile, storage);
		const entries: IndexEntry[] = refs.map(ref => ({
			id: ref.id,
			status: ref.status,
			kind: ref.kind,
			parent: ref.parentId ?? "—",
			lastActivity: formatAgo(ref.lastActivity),
		}));
		// Merge on-disk transcripts for agents absent from the registry.
		const registered = new Set(refs.map(ref => ref.id));
		const disk = await sessionFilesFromDisk(preferredArtifactDir, { storage });
		for (const id of disk.keys()) {
			if (registered.has(id)) continue;
			entries.push({ id, status: "on disk", kind: "—", parent: "—", lastActivity: "—" });
		}

		const lines: string[] = ["# Agents", ""];
		if (entries.length === 0) {
			lines.push("No agents registered.");
			return `${lines.join("\n")}\n`;
		}
		lines.push("| id | status | kind | parent | last activity |", "|---|---|---|---|---|");
		for (const entry of entries) {
			lines.push(`| ${entry.id} | ${entry.status} | ${entry.kind} | ${entry.parent} | ${entry.lastActivity} |`);
		}
		lines.push("", "Read a transcript with `read history://<id>`.");
		return `${lines.join("\n")}\n`;
	}

	async complete(_query?: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const storage = context?.storage ?? defaultSessionStorage();
		const completions: UrlCompletion[] = [];
		const seen = new Set<string>();
		for (const ref of AgentRegistry.global().list()) {
			if (ref.kind === "advisor") continue;
			seen.add(ref.id);
			completions.push({
				value: ref.id,
				description: `${ref.status} · ${ref.kind}${ref.parentId ? ` · parent ${ref.parentId}` : ""}`,
			});
		}
		for (const id of await diskIdsForCompletion(storage)) {
			if (seen.has(id)) continue;
			seen.add(id);
			completions.push({ value: id, description: "on disk" });
		}
		return completions;
	}
}
