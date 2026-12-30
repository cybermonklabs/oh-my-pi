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
 * - history://<agentId> - Concise markdown transcript of that agent
 * - history://current/full - Full, caller-bound current branch history (experimental)
 */
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, refTranscriptStorage } from "../registry/agent-registry";
import {
	ensurePersistedRoster,
	isCurrentSessionRosterRef,
	lookOnceMore,
	resolveRosterRoot,
	settledRosterRevision,
} from "../registry/persisted-agents";
import { formatSessionHistoryMarkdown } from "../session/session-history-format";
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
	isInTemporaryLease,
	type SessionStorage,
	type TranscriptDirectorySnapshot,
	transcriptStorageFor,
	transcriptStorageKey,
} from "../session/session-storage";
import type { SessionEntry } from "../session/session-entries";
import historyPromptDoc from "../prompts/internal-urls/history.md" with { type: "text" };
import { callerTemporaryLeases } from "../task/temporary-leases";
import { artifactsDirsFromRegistry, sessionFilesFromDisk } from "./registry-helpers";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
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

function diskIdsForCompletion(
	storage: SessionStorage,
	preferredArtifactDir?: string,
	onlyPreferred = false,
): Promise<string[]> {
	const cache = completionCacheFor(storage);
	const key = onlyPreferred ? `\0session\0${preferredArtifactDir ?? ""}` : artifactsDirsFromRegistry().join("\0");
	const cached = cache.get(key);
	if (cached) return cached;
	const files = onlyPreferred
		? sessionFilesFromDisk(preferredArtifactDir, { onlyPreferred: true, storage })
		: sessionFilesFromDisk(undefined, { storage });
	const ids = files.then(files => [...files.keys()]);
	cache.set(key, ids);
	ids.catch(() => cache.delete(key));
	return ids;
}

interface CallerDiskFiles {
	storageKey: object;
	files: Map<string, string>;
	directories: TranscriptDirectorySnapshot;
}

// A settled roster tracks journal writers we know about, not additions by
// other processes. A cached FileSessionStorage listing also needs unchanged
// directory stamps. Other stores must read their current index on each lookup.
const callerDiskByRegistry = new WeakMap<AgentRegistryApi, LRUCache<string, CallerDiskFiles>>();

async function callerDiskFiles(
	registry: AgentRegistryApi,
	artifactDir: string,
	storage: SessionStorage,
): Promise<Map<string, string>> {
	const storageKey = transcriptStorageKey(storage);
	const entry = callerDiskByRegistry.get(registry)?.get(artifactDir);
	if (entry?.storageKey === storageKey && entry.directories.isCurrent()) return entry.files;
	const directories = storage.trackTranscriptDirectories?.();
	if (!directories) {
		await storage.refresh?.({ dirs: [artifactDir] });
		return sessionFilesFromDisk(artifactDir, { onlyPreferred: true, storage });
	}
	let cache = callerDiskByRegistry.get(registry);
	if (!cache) {
		cache = new LRUCache({ max: 8 });
		callerDiskByRegistry.set(registry, cache);
	}
	cache.delete(artifactDir);
	const files = await sessionFilesFromDisk(artifactDir, {
		onlyPreferred: true,
		storage,
		directorySnapshot: directories,
	});
	if (directories.isCurrent()) cache.set(artifactDir, { storageKey, files, directories });
	return files;
}

/**
 * Transcripts in the caller's temporary leases, keyed by id; an earlier lease wins a duplicate id. Each lease is
 * read in its file store ({@link transcriptStorageFor}), whatever `storage` is.
 */
async function leaseDiskFiles(
	registry: AgentRegistryApi,
	leaseDirs: readonly string[],
	storage: SessionStorage,
): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	for (const dir of leaseDirs) {
		const store = transcriptStorageFor(dir, storage);
		for (const [id, file] of await callerDiskFiles(registry, dir, store)) if (!files.has(id)) files.set(id, file);
	}
	return files;
}

function isWithinAny(file: string, dirs: readonly string[]): boolean {
	const resolved = path.resolve(file);
	return dirs.some(dir => resolved.startsWith(`${path.resolve(dir)}${path.sep}`));
}

interface HistoryScope {
	/** Caller root's artifact dir, scanned first by on-disk fallbacks. */
	preferredArtifactDir?: string;
	/** Restrict fallback scans to the caller's artifact tree. */
	onlyPreferred?: boolean;
	/** Storage holding the caller's transcript tree ({@link ResolveContext.storage}). */
	storage: SessionStorage;
	/** The caller's temporary leases ({@link callerTemporaryLeases}), scanned next. */
	leaseDirs: readonly string[];
}

interface DiskTranscript {
	id: string;
	file: string;
}

/**
 * `agentId`'s transcript among `files`: the exact id, else (unless `exactOnly`) the last id that matches it
 * without regard to case. With `ownedDirs`, the caller's own transcripts (under its tree's artifacts dir and its
 * temporary leases) answer first, the exact id and then the first case-insensitive match in their scan order, so
 * another caller's transcript whose id differs only in case never answers for the caller's own. A caller with no
 * owned dir keeps the plain search.
 */
function matchDiskTranscript(
	files: Map<string, string>,
	agentId: string,
	options: { exactOnly?: boolean; ownedDirs?: readonly string[] } = {},
): DiskTranscript | undefined {
	const ownedDirs = options.ownedDirs ?? [];
	if (ownedDirs.length > 0) {
		const owned = [...files].filter(([, file]) => isWithinAny(file, ownedDirs));
		const lower = agentId.toLowerCase();
		const match =
			owned.find(([id]) => id === agentId) ??
			(options.exactOnly ? undefined : owned.find(([id]) => id.toLowerCase() === lower));
		if (match) return { id: match[0], file: match[1] };
	}
	const exact = files.get(agentId);
	if (exact) return { id: agentId, file: exact };
	if (options.exactOnly) return undefined;
	const lower = agentId.toLowerCase();
	let match: DiskTranscript | undefined;
	for (const [id, file] of files) {
		if (id.toLowerCase() === lower) match = { id, file };
	}
	return match;
}

type RefLookup = HistoryScope &
	({ ref: AgentRef } | { ref?: undefined; disk: DiskTranscript } | { ref?: undefined; visible: AgentRef[] });

/** True for `history://current/<path>`; throws unless the route is exactly `current/full`. */
function isCurrentFullRoute(url: InternalUrl): boolean {
	const agentId = url.rawHost || url.hostname;
	if (agentId.toLowerCase() !== "current" || !url.pathname || url.pathname === "/") return false;
	if (url.pathname !== "/full" || url.search || url.hash) {
		throw new Error("Invalid history://current route; use exactly history://current/full (selectors may follow it)");
	}
	return true;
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

function appendRawMessage(lines: string[], message: AgentMessage): void {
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
				else if (block.type === "thinking") lines.push("<thinking>", block.thinking, "</thinking>");
				else if (block.type === "toolCall") {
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
			lines.push(`### branch summary (from ${branchSummary.fromId})`, branchSummary.summary);
			return;
		}
		case "compactionSummary": {
			const compactionSummary = message as CompactionSummaryMessage;
			lines.push(
				`### compaction summary (${compactionSummary.tokensBefore} tokens before)`,
				compactionSummary.summary,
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

function renderRawEntry(lines: string[], entry: SessionEntry): void {
	lines.push(
		`## Entry ${entry.id} · ${entry.type}`,
		"",
		`Parent: ${entry.parentId ?? "root"}`,
		`Timestamp: ${entry.timestamp}`,
		"",
	);
	if (entry.type === "message") {
		appendRawMessage(lines, entry.message);
		return;
	}
	if (entry.type === "compaction") {
		lines.push(
			"> Context window boundary: compaction",
			"",
			`First kept entry: ${entry.firstKeptEntryId}`,
			`Tokens before: ${entry.tokensBefore}`,
			"",
			entry.summary,
		);
		return;
	}
	if (entry.type === "reset_boundary") {
		lines.push("> Context window boundary: reset");
		return;
	}
	if (entry.type === "branch_summary") {
		lines.push(`From entry: ${entry.fromId}`, "", entry.summary);
		return;
	}
	lines.push(entryJsonFence(entry));
}

/**
 * Render every persisted entry on the caller's live branch without the
 * compaction filters that shape model context. Each block begins with the
 * durable session-entry id, making references unambiguous across compactions
 * and branch rewinds.
 */
export function formatCurrentBranchFullHistory(entries: readonly SessionEntry[]): string {
	const lines = [
		"# Current branch — full history",
		"",
		"Source: caller-bound live session branch. Context-window boundaries are retained below; this view never uses a registry or on-disk fallback.",
		"",
	];
	for (const entry of entries) {
		renderRawEntry(lines, entry);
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

	promptDoc(): string {
		return historyPromptDoc.trim();
	}

	/**
	 * The JSONL session file the transcript is rendered from. The index and
	 * `history://current/full` render from memory, so they locate to null, as
	 * do live agents without a session file and unknown ids.
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		if (isCurrentFullRoute(url)) return null;
		const agentId = url.rawHost || url.hostname;
		if (!agentId) return null;
		const lookup = await this.#lookup(agentId, context);
		if ("disk" in lookup) return lookup.disk.file;
		const { ref, preferredArtifactDir, onlyPreferred, storage, leaseDirs } = lookup;
		if (ref?.sessionFile) return ref.sessionFile;
		if (ref?.session) return null;
		return (
			(await this.#findOnDisk(ref?.id ?? agentId, storage, preferredArtifactDir, onlyPreferred, leaseDirs))?.file ??
			null
		);
	}

	/**
	 * An exact live ref or parked ref in the caller's tree can answer without
	 * restoring the roster. A foreign parked ref needs a settled caller
	 * roster and a check for a caller-tree transcript before it can answer.
	 * Any ref outside the caller's temporary leases yields to a transcript of
	 * the same id in them: another caller's agents share the registry with the
	 * caller's, and both live as long as the process.
	 * Exact ids take precedence over case-insensitive matches.
	 * Seance reads bypass the registry and search only the consulted tree.
	 */
	async #lookup(agentId: string, context: ResolveContext | undefined): Promise<RefLookup> {
		const sessionFile = context?.sessionFile;
		// A caller whose own transcript is in a temporary lease has its whole tree there, in the lease's file store.
		const callerStorage = context?.storage ?? defaultSessionStorage();
		const storage = sessionFile ? transcriptStorageFor(sessionFile, callerStorage) : callerStorage;
		const seanceDir = context?.session?.seanceSourceArtifactsDir ?? context?.seanceSourceArtifactsDir;
		if (seanceDir) {
			// A seance whose own transcript is in a temporary lease consults a tree where its parent found it: in a
			// lease, else in the configured store, the tree store of a parent with no session file.
			const consulted =
				sessionFile && isInTemporaryLease(sessionFile)
					? transcriptStorageFor(seanceDir, defaultSessionStorage())
					: storage;
			return {
				visible: [],
				preferredArtifactDir: seanceDir,
				onlyPreferred: true,
				storage: consulted,
				leaseDirs: [],
			};
		}

		const registry = AgentRegistry.global();
		const rootSessionFile = sessionFile ? await resolveRosterRoot(registry, sessionFile, storage) : undefined;
		const preferredArtifactDir = rootSessionFile?.slice(0, -".jsonl".length);
		const leaseDirs = callerTemporaryLeases({
			sessionId: sessionFile ? undefined : context?.sessionId,
			rootSessionFile,
		});
		const scope = { preferredArtifactDir, storage, leaseDirs };
		const answer = async (ref: AgentRef): Promise<RefLookup> => {
			if (leaseDirs.length === 0 || (ref.sessionFile && isWithinAny(ref.sessionFile, leaseDirs))) {
				return { ref, ...scope };
			}
			const files = await leaseDiskFiles(registry, leaseDirs, storage);
			const disk = matchDiskTranscript(files, agentId, { exactOnly: ref.id === agentId, ownedDirs: leaseDirs });
			return disk ? { disk, ...scope } : { ref, ...scope };
		};
		const exact = await lookOnceMore(
			registry,
			() => {
				const ref = registry.get(agentId);
				if (ref && ref.kind !== "advisor" && isCurrentSessionRosterRef(ref, rootSessionFile)) return ref;
				if (rootSessionFile && settledRosterRevision(registry, rootSessionFile) !== undefined) {
					if (ref && ref.kind !== "advisor") return null;
					const lower = agentId.toLowerCase();
					if (
						registry
							.list()
							.some(candidate => candidate.kind !== "advisor" && candidate.id.toLowerCase() === lower)
					) {
						return null;
					}
				}
				return undefined;
			},
			{ sessionFile, storage },
		);
		if (exact) return answer(exact);

		let fallback = registry.get(agentId);
		if (!fallback || fallback.kind === "advisor") {
			const visible = registry.list().filter(ref => ref.kind !== "advisor");
			const lower = agentId.toLowerCase();
			fallback = undefined;
			for (const candidate of visible) {
				if (candidate.id.toLowerCase() !== lower) continue;
				if (isCurrentSessionRosterRef(candidate, rootSessionFile)) return answer(candidate);
				fallback ??= candidate;
			}
			if (!fallback) return { visible, ...scope };
		}

		// Discovery can leave a caller transcript unregistered, for example if it
		// has only a header. Check the caller's tree before serving a foreign ref.
		if (preferredArtifactDir && rootSessionFile && !isCurrentSessionRosterRef(fallback, rootSessionFile)) {
			const files = await callerDiskFiles(registry, preferredArtifactDir, storage);
			const disk = matchDiskTranscript(files, agentId, { exactOnly: fallback.id === agentId });
			if (disk) {
				return { disk, ...scope };
			}
		}
		return answer(fallback);
	}

	#resolveCurrentFull(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		if (!context?.experimentalContextManagement) {
			throw new Error(
				"history://current/full is available only when compaction.experimentalContextManagement is enabled",
			);
		}
		const branch = context.getSessionBranch?.();
		if (!branch) {
			throw new Error("history://current/full requires a bound live session branch");
		}
		const content = formatCurrentBranchFullHistory(branch);
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: ["Source: caller-bound live session branch (full, uncompacted)"],
		};
	}
	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		if (isCurrentFullRoute(url)) return this.#resolveCurrentFull(url, context);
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
		if ("disk" in lookup) return this.#renderDiskTranscript(url.href, lookup.disk, lookup.storage);
		const { ref, preferredArtifactDir, onlyPreferred, storage, leaseDirs } = lookup;
		if (!ref) {
			// Registry miss — the agent may have been unregistered or lost on resume.
			// Serve its transcript straight from disk if the session file persists.
			const disk = await this.#findOnDisk(agentId, storage, preferredArtifactDir, onlyPreferred, leaseDirs);
			if (disk) return this.#renderDiskTranscript(url.href, disk, storage);

			const known = lookup.visible.map(candidate => candidate.id);
			const knownStr = known.length > 0 ? known.join(", ") : "none";
			throw new Error(`Unknown agent: ${agentId}\nKnown agents: ${knownStr}\nList all with history://`);
		}

		const notes: string[] = [];
		let messages: unknown[];
		if (ref.session) {
			messages = ref.session.messages;
			notes.push("Source: live session");
		} else if (ref.sessionFile) {
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, refTranscriptStorage(ref, storage));
			notes.push(`Source: session file (read-only, ${ref.status})`);
		} else {
			// No live session and no retained sessionFile — try the disk scan before
			// giving up, in case the transcript lingers under an artifacts dir.
			const disk = await this.#findOnDisk(ref.id, storage, preferredArtifactDir, onlyPreferred, leaseDirs);
			if (disk) return this.#renderDiskTranscript(url.href, disk, storage);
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

		const content = formatSessionHistoryMarkdown(messages, { title: `${ref.id} (${ref.status})` });
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: ref.sessionFile ?? undefined,
			notes,
		};
	}

	async #renderDiskTranscript(url: string, match: DiskTranscript, storage: SessionStorage): Promise<InternalResource> {
		const messages = await loadSessionMessagesReadOnly(match.file, transcriptStorageFor(match.file, storage));
		const content = formatSessionHistoryMarkdown(messages, { title: `${match.id} (on disk)` });
		return {
			url,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: match.file,
			notes: ["Source: session file (read-only, unregistered)"],
		};
	}

	/**
	 * On-disk `<id>.jsonl` for `agentId`: the caller's own first (its tree's artifacts dir and its temporary leases,
	 * {@link matchDiskTranscript}), then the exact id, else the last case-insensitive match.
	 */
	async #findOnDisk(
		agentId: string,
		storage: SessionStorage,
		preferredArtifactDir?: string,
		onlyPreferred = false,
		leaseDirs: readonly string[] = [],
	): Promise<DiskTranscript | undefined> {
		const files = onlyPreferred
			? await sessionFilesFromDisk(preferredArtifactDir, { onlyPreferred: true, storage })
			: await sessionFilesFromDisk(preferredArtifactDir, { storage, leaseDirs });
		const ownedDirs = onlyPreferred ? [] : [...(preferredArtifactDir ? [preferredArtifactDir] : []), ...leaseDirs];
		return matchDiskTranscript(files, agentId, { ownedDirs });
	}

	async #renderIndex(context: ResolveContext | undefined): Promise<string> {
		const storage = context?.storage ?? defaultSessionStorage();
		const seanceDir = context?.session?.seanceSourceArtifactsDir ?? context?.seanceSourceArtifactsDir;
		const registry = AgentRegistry.global();
		// The index includes parked transcripts that have not been registered yet.
		const rootSessionFile =
			!seanceDir && context?.sessionFile
				? await ensurePersistedRoster(registry, context.sessionFile, storage)
				: undefined;
		const refs = seanceDir ? [] : registry.list().filter(ref => ref.kind !== "advisor");
		const preferredArtifactDir = rootSessionFile?.slice(0, -".jsonl".length);
		const entries: IndexEntry[] = refs.map(ref => ({
			id: ref.id,
			status: ref.status,
			kind: ref.kind,
			parent: ref.parentId ?? "—",
			lastActivity: formatAgo(ref.lastActivity),
		}));
		// Merge on-disk transcripts for agents absent from the registry.
		const registered = new Set(refs.map(ref => ref.id));
		const disk = seanceDir
			? await sessionFilesFromDisk(seanceDir, { onlyPreferred: true, storage })
			: await sessionFilesFromDisk(preferredArtifactDir, { storage });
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
		const seanceDir = context?.session?.seanceSourceArtifactsDir ?? context?.seanceSourceArtifactsDir;
		if (seanceDir) {
			const ids = await diskIdsForCompletion(storage, seanceDir, true);
			return ids.map(id => ({ value: id, description: "on disk" }));
		}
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
