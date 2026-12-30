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
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { type AgentReadSnapshot, type AgentReadStep, AgentRegistry } from "../registry/agent-registry";
import {
	ensurePersistedRoster,
	lookOnceMore,
	resolveRosterRoot,
	rosterLookupDeadline,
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
import { invalidSummaryIds } from "../session/compaction-provenance";
import { projectWithheld } from "../session/withheld";
import { defaultSessionStorage, type SessionStorage } from "../session/session-storage";
import type { SessionEntry } from "../session/session-entries";
import historyPromptDoc from "../prompts/internal-urls/history.md" with { type: "text" };
import {
	artifactsDirsFromRegistry,
	callerDiskFiles,
	type DiskTranscript,
	matchDiskTranscript,
	sessionFilesFromDisk,
} from "./registry-helpers";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	RoutedRead,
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

/**
 * What a `history://<id>` read answers with, chosen once after discovery
 * ({@link HistoryProtocolHandler.#lookup}) from snapshots that hold no live
 * object ({@link AgentReadSnapshot}): a registered agent with the messages it
 * had then, a transcript on disk, or a miss with the ids the registry had
 * then. Rendering reads only this choice.
 */
type HistoryChoice = { storage: SessionStorage } & (
	| { ref: AgentReadSnapshot }
	| { disk: DiskTranscript }
	| { known: readonly string[] }
);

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
		// A path is the whole answer: no live messages are copied for it.
		const choice = await this.#lookup(agentId, context, false);
		if ("disk" in choice) return choice.disk.file;
		return "ref" in choice ? choice.ref.sessionFile : null;
	}

	/**
	 * A read in one lookup ({@link ProtocolHandler.route}). A transcript renders
	 * from memory, so it is always the resource; the URL filesystem keeps it for
	 * every operation of one tool call.
	 */
	async route(url: InternalUrl, context?: ResolveContext): Promise<RoutedRead> {
		return { resource: await this.resolve(url, context) };
	}

	/**
	 * Choose once which transcript `history://<agentId>` answers with, after
	 * discovery completes, from snapshots of the registry
	 * ({@link AgentSnapshot}), never live refs. An exact ref in the caller's
	 * tree, live or parked, answers from the snapshot that found it, without
	 * restoring the roster or listing the tree. Any other answer, another
	 * root's agent or a miss included, first needs a settled caller roster and
	 * a listing of the caller's tree, which can hold a transcript the roster
	 * does not register (one with only a header, or one while another root's
	 * live agent holds the name); a caller-index refresh still pending at the
	 * lookup's deadline throws rather than serve another root's agent. Then
	 * one snapshot of the registry, taken after that listing, decides, in this
	 * order: the exact caller ref, the exact caller transcript, another root's
	 * exact ref, a case-insensitive caller ref, a case-insensitive caller
	 * transcript, another root's case-insensitive ref, and last another stored
	 * transcript of the id (exact, else case-insensitive). The registry makes
	 * that choice ({@link AgentReadQuery.choose}) and, for a read that renders
	 * it (`render`), copies only the chosen agent's live messages, in the same
	 * step. Seance reads bypass the registry and search only the consulted tree.
	 */
	async #lookup(agentId: string, context: ResolveContext | undefined, render: boolean): Promise<HistoryChoice> {
		const storage = context?.storage ?? defaultSessionStorage();
		const seanceDir = context?.session?.seanceSourceArtifactsDir ?? context?.seanceSourceArtifactsDir;
		if (seanceDir) {
			const disk = await this.#findOnDisk(agentId, storage, seanceDir, true);
			return disk ? { disk, storage } : { known: [], storage };
		}

		const registry = AgentRegistry.global();
		const lookup = { since: performance.now(), deadline: rosterLookupDeadline() };
		const sessionFile = context?.sessionFile;
		const rootSessionFile = sessionFile ? await resolveRosterRoot(registry, sessionFile, storage) : undefined;
		const preferredArtifactDir = rootSessionFile?.slice(0, -".jsonl".length);
		const own = await lookOnceMore(
			registry,
			() => {
				const seen = registry.readSnapshot({
					id: agentId,
					rootSessionFile,
					caseInsensitive: true,
					choose: ["caller-exact"],
					render,
				});
				if (seen.chosen) return seen.chosen;
				// A settled caller roster needs no wait before the caller's tree is listed.
				if (rootSessionFile && settledRosterRevision(registry, rootSessionFile) !== undefined) {
					if (seen.exact || seen.loose.length > 0) return null;
				}
				return undefined;
			},
			{ sessionFile, storage },
		);
		if (own) return this.#chosen(own, storage, preferredArtifactDir);

		const files = rootSessionFile ? await callerDiskFiles(registry, rootSessionFile, storage, lookup) : undefined;
		const exactFile = files?.get(agentId);
		const looseFile = exactFile ? undefined : files && matchDiskTranscript(files, agentId);
		const choose: AgentReadStep[] = ["caller-exact"];
		if (exactFile) choose.push("elsewhere");
		choose.push("exact", "caller-loose");
		if (looseFile) choose.push("elsewhere");
		choose.push("loose");
		const seen = registry.readSnapshot({ id: agentId, rootSessionFile, choose, render, ids: true });
		if (seen.chosen) return this.#chosen(seen.chosen, storage, preferredArtifactDir);
		if (exactFile) return { disk: { id: agentId, file: exactFile }, storage };
		if (looseFile) return { disk: looseFile, storage };
		// Registry miss — the agent may have been unregistered or lost on resume.
		// Serve another stored transcript of the id; the caller's tree was listed above.
		const disk = await this.#findOnDisk(agentId, storage);
		if (disk) return { disk, storage };
		return { known: seen.ids, storage };
	}

	/**
	 * The choice of `agent`. A snapshot with neither a live session nor a
	 * transcript answers with a transcript of its id still on disk, if any.
	 */
	async #chosen(
		agent: AgentReadSnapshot,
		storage: SessionStorage,
		preferredArtifactDir?: string,
	): Promise<HistoryChoice> {
		if (!agent.live && !agent.sessionFile) {
			const disk = await this.#findOnDisk(agent.id, storage, preferredArtifactDir);
			if (disk) return { disk, storage };
		}
		return { ref: agent, storage };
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
		const invalid = invalidSummaryIds(branch, { journalLineage: [] });
		const content = formatCurrentBranchFullHistory(projectWithheld(branch, undefined, invalid));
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

		const choice = await this.#lookup(agentId, context, true);
		const { storage } = choice;
		if ("disk" in choice) return this.#renderDiskTranscript(url.href, choice.disk, storage);
		if ("known" in choice) {
			const knownStr = choice.known.length > 0 ? choice.known.join(", ") : "none";
			throw new Error(`Unknown agent: ${agentId}\nKnown agents: ${knownStr}\nList all with history://`);
		}

		const { ref } = choice;
		const notes: string[] = [];
		let messages: readonly unknown[];
		if (ref.messages) {
			// The live session's messages, copied when the read chose it.
			messages = ref.messages;
			notes.push("Source: live session");
		} else if (ref.sessionFile) {
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, storage);
			notes.push(`Source: session file (read-only, ${ref.status})`);
		} else if (ref.status === "running") {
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
		} else {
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
		const messages = await loadSessionMessagesReadOnly(match.file, storage);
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

	/** On-disk `<id>.jsonl` for `agentId`: exact id wins, else the last case-insensitive match. */
	async #findOnDisk(
		agentId: string,
		storage: SessionStorage,
		preferredArtifactDir?: string,
		onlyPreferred = false,
	): Promise<DiskTranscript | undefined> {
		const files = onlyPreferred
			? await sessionFilesFromDisk(preferredArtifactDir, { onlyPreferred: true, storage })
			: await sessionFilesFromDisk(preferredArtifactDir, { storage });
		return matchDiskTranscript(files, agentId);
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
