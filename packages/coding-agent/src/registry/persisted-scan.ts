import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ConcatSink, tryParseJson } from "@oh-my-pi/pi-utils";
import { type EntryPatchContent, entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { ADVISOR_TRANSCRIPT_FILENAME, isAdvisorTranscriptName } from "../advisor/transcript-names";
import { resolveExplicitModelRole } from "../config/model-resolver";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { awaitSessionArtifactsCopied, pendingArtifactCopyInto } from "../session/artifact-copies";
import { type AiuTotals, addCallAiu, callAiu } from "../session/aiu-billing";
import { assistantTurnContent } from "../session/entry-patches";
import { assistantTurnProducedOutput, usageContextTokens } from "../session/messages";
import { modelRoleOf } from "../session/session-entries";
import { sessionIdFromContent } from "../session/session-header-id";
import { loadEntriesFromFile, readSessionHeaderId, visitEntriesFromFileStream } from "../session/session-loader";
import type { SessionManager } from "../session/session-manager";
import {
	artifactsTreeScope,
	artifactsTreeStems,
	childKeyName,
	customSessionStorage,
	retryRacedRead,
	SCAN_LINES_READ_BYTES,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageStat,
} from "../session/session-storage";
import { isSubSessionTranscriptName } from "../session/sub-sessions";
import { loadBundledAgents } from "../task/agents";
import { isReadOnlyAgent } from "../task/read-only-policy";
import { persistedVibeChildIds } from "../vibe/lifecycle";
import {
	agentTranscriptStorage,
	type AgentHistorySummary,
	type AgentMetricsSummary,
	type AgentRef,
	type AgentRegistryApi,
	bareAgentId,
	collectAgentFamily,
	MAIN_AGENT_ID,
	qualifyPersistedAgentId,
} from "./agent-registry";
import {
	EXTENSION_AGENT_ENTRY,
	type PersistedScanOptions,
	queuePersistedScan,
	sessionFileBelongsToRoot,
} from "./persisted-agents";
import { getAgentTombstonePath, localMarkerOfStoredAgent } from "./agent-tombstone";

/** Maximum prefix entries inspected for task metadata. */
const MAX_METADATA_LINES = 64;
/**
 * Upper bound on records scanned to compute an advisor transcript's Hub metrics.
 * Well above any healthy advisor file (post issue #9553 the file grows O(new
 * content)); it exists only so a legacy multi-GB transcript can't stall the
 * render thread when the Hub roster is built.
 */
const MAX_ADVISOR_HISTORY_LINES = 200_000;
/** Longest a roster walk holds the event loop before it gives the loop a turn: one frame. */
const SCAN_YIELD_MS = 16;
/**
 * Transcripts a roster walk reads ahead of the one it registers, in one directory. Their awaited reads and store round
 * trips share the turns of the event loop, each as long as the slowest task the loop runs; read one after another, a
 * first scan of 10,950 saved agents read about 4 a second. Each read holds at most the head it decodes.
 */
const TRANSCRIPT_READS_AHEAD = 32;
/**
 * Heads a roster walk asks a store that reads many in one query (SQL, Redis: `readTextHeads`) for at once: one SQL
 * statement's worth. The walk reads one batch at a time over all its directories ({@link ScanYieldClock.afterLastHeads}),
 * with a turn of the event loop between two, so it holds one of the store's few connections (the CLI opens two) and a
 * save waits for at most one batch.
 */
const STORED_HEADS_PER_READ = 100;

/**
 * Lets a roster walk give the event loop a turn once it has held the loop {@link SCAN_YIELD_MS}. One for the whole
 * walk, shared through recursion: a tree of many small directories still yields, and a directory of many registered
 * transcripts, which cost no awaited read, yields only as often (a yield every 16 of them made a rescan of a large
 * tree wait for hundreds of turns, each as long as the slowest task the loop runs). A turn the loop had meanwhile
 * counts, as when an awaited read was real I/O; an awaited settled promise does not, since the loop does not run for
 * it. A setImmediate callback tells them apart: it runs only when the loop turns.
 */
class ScanYieldClock {
	#since = performance.now();
	#turned = false;
	/** The walk's last query for a batch of stored heads, settled or not. */
	#lastHeads: Promise<unknown> | undefined;
	readonly #mark = () => {
		this.#turned = true;
	};

	constructor() {
		setImmediate(this.#mark);
	}

	/**
	 * Run the walk's query `read` for a batch of stored heads once its last one settled and the loop had a turn: one
	 * query of the walk at a time, over its nested directories too.
	 */
	afterLastHeads<T>(read: () => Promise<T>): Promise<T> {
		const next = (this.#lastHeads ? this.#lastHeads.then(() => Bun.sleep(0)) : Promise.resolve()).then(read);
		this.#lastHeads = next.catch(() => {});
		return next;
	}

	/** Whether the walk has held the loop long enough to yield. */
	due(): boolean {
		if (this.#turned) {
			this.#turned = false;
			this.#since = performance.now();
			setImmediate(this.#mark);
			return false;
		}
		return performance.now() - this.#since >= SCAN_YIELD_MS;
	}

	async pause(): Promise<void> {
		await Bun.sleep(0);
		this.#since = performance.now();
	}
}

interface PersistedAgentMetadata {
	activity?: string;
	createdAt?: number;
	lastActivity?: number;
	history?: AgentHistorySummary;
	/** True when the file is only a SessionManager header (no session_init, no messages). */
	incomplete?: boolean;
	/** The transcript of an agent an extension ran elsewhere (`ctx.startAgent`): see {@link EXTENSION_AGENT_ENTRY}. */
	ranElsewhere?: boolean;
}

interface PersistedTranscript {
	id: string;
	sessionFile: string;
	createdAt?: number;
	lastActivity?: number;
}

/** Size and mtime of a transcript when a ref's history was last read from it; an unchanged transcript is not read again. */
const historyStamps = new WeakMap<AgentRef, string>();

async function transcriptStamp(sessionFile: string, storage?: SessionStorage): Promise<string | undefined> {
	try {
		const stat = storage ? storage.statSync(sessionFile) : await fs.promises.stat(sessionFile);
		return `${stat.size}:${stat.mtimeMs}`;
	} catch (error) {
		// A vanished transcript reads as empty history, as before.
		if (isFilesystemError(error)) throw error;
		return undefined;
	}
}

/**
 * Bytes the metadata read asks a store for first. It stops at a subagent transcript's `session_init`, which holds
 * the system prompt: in 829 stored transcripts of three session trees that record ended 95-140 KB into the file, none
 * within 64 KiB. The rest leaves room for longer prompts.
 */
const METADATA_HEAD_BYTES = 256 * 1024;

async function visitPersistedRecords(
	sessionFile: string,
	visit: (entry: unknown) => void | boolean,
	options: { shouldContinue?: () => boolean; maxRecords?: number; headBytes?: number },
	storage?: SessionStorage,
): Promise<void> {
	if (!storage) {
		await visitEntriesFromFileStream(sessionFile, visit, options);
		return;
	}
	let records = 0;
	const maxRecords = options.maxRecords ?? Infinity;
	if (storage.scanLines) {
		await storage.scanLines(
			sessionFile,
			line => {
				if (options.shouldContinue?.() === false || records >= maxRecords) return true;
				const entry = tryParseJson(line);
				// A fixed title slot or blank line is not a transcript record.
				if (entry == null) return false;
				records++;
				return visit(entry) === false || records >= maxRecords;
			},
			options.headBytes,
		);
	} else {
		for (const entry of await loadEntriesFromFile(sessionFile, storage)) {
			if (options.shouldContinue?.() === false || records++ >= maxRecords || visit(entry) === false) break;
		}
	}
}

/**
 * Visits the records of `head`, the start of a stored transcript as the store's batched head read returns it, as
 * {@link visitPersistedRecords} visits the transcript's, up to `maxRecords`. Only whole lines count: the head can end
 * inside a line, or a character. True when `visit` stopped, or the records reached `maxRecords`, within them; false
 * when the rest of the transcript may change what the visit sees.
 */
function visitHeadRecords(head: string, visit: (entry: unknown) => void | boolean, maxRecords: number): boolean {
	let records = 0;
	for (let start = 0, end = head.indexOf("\n"); end !== -1; start = end + 1, end = head.indexOf("\n", start)) {
		// A fixed title slot or blank line is not a transcript record.
		const entry = tryParseJson(head.slice(start, end));
		if (entry == null) continue;
		records++;
		if (visit(entry) === false || records >= maxRecords) return true;
	}
	return false;
}

/** The modification time the store holds for `sessionFile`; undefined when it cannot tell. */
function storedMtime(storage: SessionStorage, sessionFile: string): number | undefined {
	try {
		return storage.statSync(sessionFile).mtimeMs;
	} catch {
		return undefined;
	}
}

async function readPersistedHeaderId(sessionFile: string, storage?: SessionStorage): Promise<string | undefined> {
	if (!storage) return readSessionHeaderId(sessionFile);
	try {
		// The header is the first record: the first page holds it unless it is long, and only then is 1 MiB read. A
		// whole page decodes up to 3 bytes shorter, without the byte order mark it may start with.
		const [head] = await storage.readTextSlices(sessionFile, SCAN_LINES_READ_BYTES, 0);
		const id = sessionIdFromContent(head);
		if (id !== undefined || Buffer.byteLength(head) < SCAN_LINES_READ_BYTES - 3) return id;
		const [prefix] = await storage.readTextSlices(sessionFile, 1024 * 1024, 0);
		return sessionIdFromContent(prefix);
	} catch (error) {
		if (isFilesystemError(error)) throw error;
		return undefined;
	}
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function timestampOf(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

function summarizePersistedTask(task: string): string | undefined {
	const withoutPreamble = task.replace(/^Complete the assignment below,\s*thoroughly:\s*/i, "");
	const lines = withoutPreamble.split(/\r?\n/);
	const targetIndex = lines.findIndex(line => line.trim().toLowerCase() === "# target");
	const targetLines: string[] = [];
	if (targetIndex >= 0) {
		for (const line of lines.slice(targetIndex + 1)) {
			if (line.trimStart().startsWith("# ")) break;
			targetLines.push(line);
		}
	}
	const summary = (targetLines.length > 0 ? targetLines : lines).join(" ").replace(/\s+/g, " ").trim();
	return summary ? summary.slice(0, 1_000) : undefined;
}

function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function inferBundledAgent(systemPrompt: string): { agent?: string; modelRole?: string; readOnly?: boolean } {
	const matches = loadBundledAgents().filter(agent => {
		const rolePrompt = agent.systemPrompt.trim();
		return rolePrompt.length > 0 && systemPrompt.includes(rolePrompt);
	});
	// `task` and `sonic` intentionally share a prompt body. Ambiguous historical
	// prompts stay unlabelled rather than inventing provenance.
	if (matches.length !== 1) return {};
	const [agent] = matches;
	return {
		agent: agent.name,
		modelRole: resolveExplicitModelRole(agent.model),
		readOnly: isReadOnlyAgent(agent),
	};
}

function usageTokens(usage: Record<string, unknown>): number {
	const computed = finiteNumber(usage.input) + finiteNumber(usage.output) + finiteNumber(usage.cacheWrite);
	return computed > 0 ? computed : finiteNumber(usage.totalTokens);
}

interface AssistantMetrics {
	tokens: number;
	tools: number;
	cost: number;
	contextTokens?: number;
	resolvedModel?: string;
	stopReason: unknown;
	/**
	 * True when this turn produced output, making its model the run's. Uses the
	 * same predicate as the live session, so replaying a transcript reaches the
	 * same verdict the session reached while running it.
	 */
	served: boolean;
}

function assistantMetrics(message: Record<string, unknown>): AssistantMetrics {
	const usage = recordOf(message.usage) ?? {};
	const cost = recordOf(usage.cost);
	const provider = typeof message.provider === "string" ? message.provider : undefined;
	const model = typeof message.model === "string" ? message.model : undefined;
	const metrics: AssistantMetrics = {
		tokens: usageTokens(usage),
		tools: 0,
		cost: finiteNumber(cost?.total),
		contextTokens: usageContextTokens(usage) || undefined,
		resolvedModel: provider && model ? `${provider}/${model}` : undefined,
		stopReason: message.stopReason,
		served: false,
	};
	setAssistantContent(metrics, message.content);
	return metrics;
}

/** Recount a turn from its original content or a record's replacement content. */
function setAssistantContent(metrics: AssistantMetrics, content: unknown): void {
	const blocks = Array.isArray(content) ? content : [];
	metrics.tools = blocks.filter(part => recordOf(part)?.type === "toolCall").length;
	metrics.served = assistantTurnProducedOutput({
		stopReason: metrics.stopReason,
		content: blocks,
	} as Pick<AssistantMessage, "stopReason" | "content">);
}

/**
 * Distinguish a filesystem open/read fault (EACCES/EMFILE/EIO — any coded
 * errno except ENOENT) from content incompleteness. Malformed and truncated
 * JSONL records never surface as errors: the stream visitor skips them
 * in-band. ENOENT is the tolerated optional-file race (a transcript listed by
 * readdir can vanish before its metadata is read). So a coded non-ENOENT
 * error means the read itself failed and must propagate — dropping the
 * roster latch so the next call retries — instead of masquerading as an
 * incomplete transcript. So does a stored transcript that another process
 * rewrote between two chunks of the read: what was read mixes two bodies.
 */
function isFilesystemError(error: unknown): boolean {
	if (error instanceof SessionReadConflictError) return true;
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === "string" && code !== "ENOENT";
}

async function readPersistedAgentHistory(
	transcript: PersistedTranscript,
	shouldContinue: () => boolean,
	storage?: SessionStorage,
): Promise<AgentHistorySummary> {
	const parents = new Map<string, string | undefined>();
	const assistantById = new Map<string, AssistantMetrics>();
	const modelChangeById = new Map<string, { model: string; role?: string; resolvedModelIsFallback: boolean }>();
	const contentBeforeTurn = new Map<string, EntryPatchContent>();
	// Raw-record copy of `sessionEntryLeafId`/`resolveSessionLeafId` (session-entries.ts); keep them in sync.
	let leafId: string | undefined;
	let selfSelectedLeafId: string | undefined;
	let leafTimestamp: number | undefined;
	let directCost = 0;
	const directAiu: AiuTotals = { nano: 0, unknownCalls: 0 };
	/** The calls counted so far: a copy (`SessionManager.appendEntryCopies`) counts once with its original. */
	const usageOrigins = new Set<string>();
	// Direct cost and credits mirror lifetime SessionManager usage; legacy metrics below stay leaf-scoped.
	try {
		await visitPersistedRecords(
			transcript.sessionFile,
			entry => {
				const record = recordOf(entry);
				if (!record) return;
				const id = typeof record.id === "string" ? record.id : undefined;
				if (!id) return;
				const parentId = typeof record.parentId === "string" ? record.parentId : undefined;
				parents.set(id, parentId);
				// Same replay rule as `sessionEntryLeafId`: an entry written off the active
				// branch (late usage, a routed bash result) restores the leaf it captured
				// instead of becoming the leaf itself.
				if (typeof record.activeLeafId === "string") {
					leafId = record.activeLeafId;
				} else if (record.activeLeafId === null) {
					leafId = undefined;
				} else {
					leafId = id;
					selfSelectedLeafId = id;
				}
				const parsedTimestamp = timestampOf(record.timestamp);
				if (parsedTimestamp !== undefined) leafTimestamp = parsedTimestamp;
				const usageOrigin = typeof record.copyOf === "string" ? record.copyOf : id;
				if (record.type === "model_usage") {
					if (usageOrigins.has(usageOrigin)) return;
					usageOrigins.add(usageOrigin);
					const usage = recordOf(record.usage);
					const cost = recordOf(usage?.cost);
					directCost += finiteNumber(cost?.total);
					addCallAiu(directAiu, callAiu(record));
					return;
				}
				if (record.type === "model_change" && typeof record.model === "string") {
					modelChangeById.set(id, {
						model: record.model,
						role: typeof record.role === "string" ? record.role : undefined,
						resolvedModelIsFallback: record.resolvedModelIsFallback === true,
					});
					return;
				}
				if (isEntryPatchRecord(record)) {
					for (const patch of entryPatchesOf(record) ?? []) {
						const content = assistantTurnContent(patch);
						if (content === undefined) continue;
						const assistant = assistantById.get(patch.entryId);
						if (assistant) setAssistantContent(assistant, content);
						else if (!parents.has(patch.entryId)) contentBeforeTurn.set(patch.entryId, content);
					}
					return;
				}
				if (record.type !== "message") return;
				const message = recordOf(record.message);
				if (message?.role === "assistant") {
					const assistant = assistantMetrics(message);
					const patched = contentBeforeTurn.get(id);
					if (patched !== undefined) {
						contentBeforeTurn.delete(id);
						setAssistantContent(assistant, patched);
					}
					assistantById.set(id, assistant);
					if (usageOrigins.has(usageOrigin)) return;
					usageOrigins.add(usageOrigin);
					directCost += assistant.cost;
					addCallAiu(directAiu, callAiu(message));
				}
			},
			// Advisor transcripts are the one file that can grow pathologically large
			// (issue #9553); cap their scan so one bad transcript can't stall the Hub
			// on the render thread. Healthy advisor files sit far below this bound,
			// so their metrics stay exact; a capped legacy file reports approximate
			// (lower-bound) cost/tokens rather than freezing `hub list`.
			{
				shouldContinue,
				maxRecords: isAdvisorTranscriptName(path.basename(transcript.sessionFile))
					? MAX_ADVISOR_HISTORY_LINES
					: undefined,
			},
			storage,
		);
	} catch (error) {
		// Malformed and truncated records are skipped in-band; a vanished file
		// (ENOENT) degrades to empty history. Any other filesystem fault is
		// transient and surfaces to the caller instead of masquerading as a
		// transcript with no history.
		if (isFilesystemError(error)) throw error;
		return {};
	}

	if (leafId !== undefined && !parents.has(leafId)) leafId = selfSelectedLeafId;
	const metrics: AgentMetricsSummary = {
		tokens: 0,
		requests: 0,
		tools: 0,
		cost: 0,
		durationMs: Math.max(
			0,
			(leafTimestamp ?? transcript.lastActivity ?? transcript.createdAt ?? 0) -
				(transcript.createdAt ?? leafTimestamp ?? 0),
		),
		durationKind: "span",
	};
	// Attribution walks leaf → root and stops at the newest turn that actually
	// produced output: that model did this run's work. A `model_change` newer
	// than it was never served (a fallback the session died on), so crediting the
	// run to it would report work the previous model did.
	let resolvedModel: string | undefined;
	let resolvedModelIsFallback: boolean | undefined;
	let modelRole: string | undefined;
	let contextTokens: number | undefined;
	let servedModel: string | undefined;
	let latestModelChange: { model: string; resolvedModelIsFallback: boolean } | undefined;
	const visited = new Set<string>();
	for (let id = leafId; id && !visited.has(id); id = parents.get(id)) {
		visited.add(id);
		const modelChange = modelChangeById.get(id);
		if (modelChange) {
			latestModelChange ??= modelChange;
			modelRole ??= modelRoleOf(modelChange.role);
			// The transition that installed the serving model: it carries the
			// fallback flag the raw message lacks. Every writer records the selector
			// through `formatModelStringWithRouting`, which appends an `@upstream`
			// gateway route the message's bare `provider/model` never has.
			if (
				servedModel !== undefined &&
				resolvedModel === undefined &&
				(modelChange.model === servedModel || modelChange.model.startsWith(`${servedModel}@`))
			) {
				resolvedModel = modelChange.model;
				resolvedModelIsFallback = modelChange.resolvedModelIsFallback;
			}
		}
		const assistant = assistantById.get(id);
		if (!assistant) continue;
		if (servedModel === undefined && assistant.served && assistant.resolvedModel) {
			servedModel = assistant.resolvedModel;
		}
		metrics.requests++;
		metrics.tokens += assistant.tokens;
		metrics.tools += assistant.tools;
		metrics.cost += assistant.cost;
		contextTokens ??= assistant.contextTokens;
	}
	// No transition described the serving model (pre-`model_change` transcript, or
	// the spawn record was pruned) — the message's own model still beats a
	// transition that never ran. Nothing served at all leaves only the last
	// transition to report.
	if (resolvedModel === undefined) {
		resolvedModel = servedModel ?? latestModelChange?.model;
		resolvedModelIsFallback = servedModel !== undefined ? false : latestModelChange?.resolvedModelIsFallback;
	}
	if (contextTokens !== undefined) metrics.contextTokens = contextTokens;
	return {
		directCost,
		directAiu,
		...(metrics.requests > 0 ? { metrics } : {}),
		...(resolvedModel ? { resolvedModel, resolvedModelIsFallback } : {}),
		...(modelRole ? { modelRole } : {}),
	};
}

/**
 * Names of the nested-repo patch files the isolation runner wrote beside transcripts
 * (`<id>.nested-<n>-<path>.patch`), by the stem of the transcript each belongs to, in listing order.
 * Picked out of the directory listing the scan already holds, once per directory rather than once per transcript.
 */
function nestedPatchNamesByStem(entries: readonly fs.Dirent[]): Map<string, string[]> {
	const byStem = new Map<string, string[]>();
	for (const entry of entries) {
		const name = entry.name;
		if (!name.endsWith(".patch") || !name.includes(".nested-") || !entry.isFile()) continue;
		// A stem can itself hold ".nested-": the name belongs to every stem it starts with that way.
		for (let at = name.indexOf(".nested-"); at !== -1; at = name.indexOf(".nested-", at + 1)) {
			const stem = name.slice(0, at);
			const names = byStem.get(stem);
			if (names) names.push(name);
			else byStem.set(stem, [name]);
		}
	}
	return byStem;
}

/** The nested-repo patch files of the transcript `transcriptName` in `dir`, in capture order. */
function nestedPatchFilesFor(
	dir: string,
	transcriptName: string,
	byStem: ReadonlyMap<string, readonly string[]>,
): string[] {
	const stem = transcriptName.slice(0, -".jsonl".length);
	const start = `${stem}.nested-`.length;
	return [...(byStem.get(stem) ?? [])]
		.sort((a, b) => Number.parseInt(a.slice(start), 10) - Number.parseInt(b.slice(start), 10))
		.map(name => path.join(dir, name));
}

/**
 * Whether what lies beside a subagent's transcript in `storage` (its output, its patches) is a local file: for a
 * transcript that is a local file (no custom store), and for one a key-indexed store (SQL, Redis) holds, since such a
 * store holds transcripts alone and the task runner writes the rest beside the transcript's key on disk. Any other
 * store keeps its own, and a local file at the path of one of its transcripts belongs to another transcript.
 */
function hasLocalSidecars(storage: SessionStorage | undefined): boolean {
	return storage === undefined || storage.isLoaded !== undefined;
}

/** The entries of the local directory `dir`, for the files beside a transcript a store holds; none where it is absent. */
async function localDirEntries(dir: string): Promise<readonly fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
}

/**
 * Read only the small session prefix needed by the Hub. A subagent's first
 * `session_init` is written before its conversation, so this never walks a
 * multi-megabyte historical transcript just to populate one roster row.
 */
function readPersistedAgentMetadata(
	sessionFile: string,
	nestedPatchPaths?: readonly string[],
	storage?: SessionStorage,
): Promise<PersistedAgentMetadata>;
/** From `head`, the start of a stored transcript a batched head read gave: undefined when its whole lines do not settle it. */
function readPersistedAgentMetadata(
	sessionFile: string,
	nestedPatchPaths: readonly string[],
	storage: SessionStorage,
	head: string,
): Promise<PersistedAgentMetadata | undefined>;
async function readPersistedAgentMetadata(
	sessionFile: string,
	nestedPatchPaths: readonly string[] = [],
	storage?: SessionStorage,
	head?: string,
): Promise<PersistedAgentMetadata | undefined> {
	// Settle immediately instead of leaving a rejecting promise pending while
	// the transcript stream runs: a stat fault (EACCES/EMFILE/EIO) must not
	// surface as an unhandled rejection if the stream errors first or takes
	// long. ENOENT stays the tolerated optional-file race (a transcript listed
	// by readdir can vanish before its metadata is read); the fault is captured
	// and rethrown only after the stream has settled, so the roster latch drops
	// and the next call retries.
	const stat: Promise<{ file?: SessionStorageStat; error?: unknown }> = Promise.resolve()
		.then((): SessionStorageStat | Promise<SessionStorageStat> =>
			storage ? storage.statSync(sessionFile) : fs.promises.stat(sessionFile),
		)
		.then(
			file => ({ file }),
			error => (isFilesystemError(error) ? { error } : { file: undefined }),
		);
	const artifactBase = sessionFile.slice(0, -".jsonl".length);
	const outputPath = `${artifactBase}.md`;
	const patchPath = `${artifactBase}.patch`;
	const artifactFiles = hasLocalSidecars(storage)
		? Promise.all([Bun.file(outputPath).exists(), Bun.file(patchPath).exists()])
		: [false, false];
	let createdAt: number | undefined;
	let activity: string | undefined;
	let history: AgentHistorySummary = {};
	let hasSessionInit = false;
	let hasConversation = false;
	let ranElsewhere = false;
	let settled = true;
	try {
		const visit = (entry: unknown): void | boolean => {
			const record = recordOf(entry);
			if (!record) return;
			if (record.type === "session") {
				createdAt ??= timestampOf(record.timestamp);
				return;
			}
			if (record.type === "model_change") {
				if (typeof record.model === "string") history.resolvedModel = record.model;
				const role = modelRoleOf(typeof record.role === "string" ? record.role : undefined);
				if (role) history.modelRole = role;
				if (typeof record.resolvedModelIsFallback === "boolean") {
					history.resolvedModelIsFallback = record.resolvedModelIsFallback;
				}
				return;
			}
			if (record.type === "message" || record.type === "custom_message") {
				hasConversation = true;
				return;
			}
			if (record.type === "custom" && record.customType === EXTENSION_AGENT_ENTRY) {
				ranElsewhere = true;
				return;
			}
			if (record.type !== "session_init") return;
			hasSessionInit = true;
			createdAt ??= timestampOf(record.timestamp);
			if (typeof record.task === "string") activity = summarizePersistedTask(record.task);
			const systemPrompt = Array.isArray(record.systemPrompt)
				? record.systemPrompt.join("\n\n")
				: record.systemPrompt;
			const inferred = typeof systemPrompt === "string" ? inferBundledAgent(systemPrompt) : {};
			history = {
				...history,
				...inferred,
				agent: typeof record.agent === "string" ? record.agent : inferred.agent,
				modelRole:
					typeof record.modelRole === "string" ? record.modelRole : (history.modelRole ?? inferred.modelRole),
				resolvedModel: typeof record.resolvedModel === "string" ? record.resolvedModel : history.resolvedModel,
				readOnly: typeof record.readOnly === "boolean" ? record.readOnly : inferred.readOnly,
			};
			return false;
		};
		if (head === undefined) {
			await visitPersistedRecords(
				sessionFile,
				visit,
				{ maxRecords: MAX_METADATA_LINES, headBytes: METADATA_HEAD_BYTES },
				storage,
			);
		} else {
			settled = visitHeadRecords(head, visit, MAX_METADATA_LINES);
		}
	} catch (error) {
		// Malformed and truncated records are skipped in-band by the stream
		// visitor, so the only errors reaching this catch are filesystem
		// faults. ENOENT races degrade to an incomplete record; transient
		// faults (EACCES/EMFILE/EIO) surface so the roster latch drops and the
		// next call retries. A readable transcript with a malformed metadata
		// prefix still yields what it can.
		if (isFilesystemError(error)) throw error;
	}
	const [statResult, [hasOutput, hasPatch]] = await Promise.all([stat, artifactFiles]);
	if (!settled) return undefined;
	// A transient stat fault surfaces now that both reads have settled; ENOENT
	// already degraded to an undefined file above.
	if (statResult.error !== undefined) throw statResult.error;
	const file = statResult.file;
	return {
		activity,
		createdAt: createdAt ?? file?.birthtimeMs,
		lastActivity: file?.mtimeMs,
		incomplete: !hasSessionInit && !hasConversation,
		ranElsewhere,
		history: {
			...history,
			...(hasOutput ? { outputPath } : {}),
			...(hasPatch ? { patchPath } : {}),
			...(nestedPatchPaths.length > 0 ? { nestedPatchPaths: [...nestedPatchPaths] } : {}),
		},
	};
}

async function readStoredVibeChildIds(
	sessionFile: string,
	shouldContinue: () => boolean,
	storage: SessionStorage,
): Promise<Set<string>> {
	const ids = new Set<string>();
	try {
		await visitPersistedRecords(
			sessionFile,
			entry => {
				for (const id of persistedVibeChildIds([entry])) ids.add(id);
			},
			{ shouldContinue },
			storage,
		);
		return ids;
	} catch (error) {
		if (isFilesystemError(error)) throw error;
		return new Set();
	}
}

/** Bytes per positional read of a root transcript while indexing its Vibe children. */
const VIBE_INDEX_READ_BYTES = 1024 * 1024;
/** Bytes before an index's offset that must still be there for the indexed prefix to count as unchanged. */
const VIBE_INDEX_BOUNDARY_BYTES = 64;
/** Root transcripts whose Vibe children stay indexed; the least recently scanned are forgotten first. */
const MAX_VIBE_CHILD_INDEXES = 32;
const LF = new Uint8Array([0x0a]);
/** Bytes parsed at once after a malformed record, doubled while the records after it keep parsing. */
const VIBE_INDEX_RECOVERY_WINDOW = 64 * 1024;

/**
 * Vibe child ids recorded in the first `offset` bytes of one root transcript. Apart from the title
 * slot on its first line, the session writer changes a file in place only by appending (and by
 * truncating a failed append), and replaces it by rename; so while the file keeps its identity, is at
 * least `offset` long and still ends that prefix with `boundary`, only the bytes past `offset` can hold
 * new spawn records.
 */
interface VibeChildIndex {
	dev: bigint;
	ino: bigint;
	/** Bytes indexed, always just past a whole record. */
	offset: number;
	/** The bytes just before `offset`. */
	boundary: Buffer;
	ids: ReadonlySet<string>;
}

/** One scan's Vibe child ids, and the index the next scan extends. */
interface VibeChildScan {
	index: VibeChildIndex | undefined;
	/** The index's ids, plus any named by a final record not yet ended by a newline. */
	ids: ReadonlySet<string>;
}

/** Each root transcript's index after its latest scan; a scan extends the one before it, so concurrent scans take turns. */
const vibeChildIndexes = new Map<string, Promise<VibeChildIndex | undefined>>();

/**
 * Add the Vibe children named by the records in `bytes`, parsed and skipped as the session stream
 * visitor does, and return how many bytes were consumed: a record still unfinished at the end stays
 * unread.
 */
function collectVibeChildIds(bytes: Uint8Array, ids: Set<string>): number {
	let consumed = 0;
	// `parseChunk` costs time in its whole input even when it stops at the first bad line, so after a
	// malformed record each parse gets a newline-cut window, not the rest of the buffer.
	let window = Number.POSITIVE_INFINITY;
	while (consumed < bytes.length) {
		let input = bytes.subarray(consumed);
		if (window < input.length) {
			const cut = input.indexOf(0x0a, window - 1);
			if (cut !== -1) input = input.subarray(0, cut + 1);
		}
		const partial = consumed + input.length < bytes.length;
		const { values, error, read, done } = Bun.JSONL.parseChunk(input);
		for (const id of persistedVibeChildIds(values)) ids.add(id);
		if (error) {
			// A malformed record is skipped through the next newline.
			const newline = input.indexOf(0x0a, read);
			if (newline === -1) break;
			consumed += newline + 1;
			window = VIBE_INDEX_RECOVERY_WINDOW;
			continue;
		}
		if (read === 0) {
			// A record longer than the window: widen it. Otherwise the record is unfinished.
			if (!partial) break;
			window *= 2;
			continue;
		}
		consumed += done ? input.length : read;
		if (partial) window *= 2;
	}
	return consumed;
}

/** The last {@link VIBE_INDEX_BOUNDARY_BYTES} of `before` followed by `bytes`, copied out of the read buffer. */
function boundaryAfter(before: Buffer, bytes: Uint8Array): Buffer {
	if (bytes.length >= VIBE_INDEX_BOUNDARY_BYTES) return Buffer.from(bytes.subarray(-VIBE_INDEX_BOUNDARY_BYTES));
	return Buffer.concat([before, bytes]).subarray(-VIBE_INDEX_BOUNDARY_BYTES);
}

/**
 * `previous` extended with the records appended to `sessionFile` since, or the whole file indexed
 * afresh once it no longer starts with what `previous` indexed. A stopped scan leaves `previous` as
 * it was.
 */
async function indexVibeChildIds(
	sessionFile: string,
	previous: VibeChildIndex | undefined,
	shouldContinue: () => boolean,
): Promise<VibeChildScan> {
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(sessionFile, "r");
	} catch (error) {
		if (isFilesystemError(error)) throw error;
		return { index: undefined, ids: new Set() };
	}
	try {
		const stat = await handle.stat({ bigint: true });
		const size = Number(stat.size);
		let base = previous;
		if (base && (base.dev !== stat.dev || base.ino !== stat.ino || size < base.offset)) base = undefined;
		if (base && base.boundary.length > 0) {
			const boundary = Buffer.allocUnsafe(base.boundary.length);
			const { bytesRead } = await handle.read(boundary, 0, boundary.length, base.offset - boundary.length);
			if (bytesRead !== boundary.length || !boundary.equals(base.boundary)) base = undefined;
		}
		if (base?.offset === size) return { index: base, ids: base.ids };
		const ids = new Set(base?.ids);
		let offset = base?.offset ?? 0;
		let boundary = base?.boundary ?? Buffer.alloc(0);
		let position = offset;
		// Bytes read past `offset` that are not a whole record yet.
		const sink = new ConcatSink();
		const chunk = Buffer.allocUnsafe(VIBE_INDEX_READ_BYTES);
		while (position < size) {
			if (!shouldContinue()) return { index: previous, ids: previous?.ids ?? new Set() };
			const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
			if (bytesRead === 0) break;
			position += bytesRead;
			const bytes = chunk.subarray(0, bytesRead);
			sink.append(bytes);
			// Only newline-ended bytes are parsed, and only once a read ends a line: an unfinished record
			// is not re-parsed on every read.
			if (bytes.lastIndexOf(0x0a) === -1) continue;
			const pending = sink.flush()!;
			const consumed = collectVibeChildIds(pending.subarray(0, pending.lastIndexOf(0x0a) + 1), ids);
			if (consumed === 0) continue;
			boundary = boundaryAfter(boundary, pending.subarray(0, consumed));
			offset += consumed;
			sink.consume(consumed);
		}
		const index = { dev: stat.dev, ino: stat.ino, offset, boundary, ids };
		const rest = sink.flush();
		if (!rest) return { index, ids };
		// The stream visitor also reads a final record that has no newline yet. It counts for this scan; the
		// index stops before it, so the next scan reads it again once it is complete or gone.
		const scanIds = new Set(ids);
		collectVibeChildIds(Buffer.concat([rest, LF]), scanIds);
		return { index, ids: scanIds };
	} finally {
		await handle.close();
	}
}

/** Vibe child ids the root transcript's spawn records name, reading only what it appended since the last scan. */
async function readPersistedVibeChildIds(
	sessionFile: string,
	shouldContinue: () => boolean,
): Promise<ReadonlySet<string>> {
	const key = path.resolve(sessionFile);
	const previous = vibeChildIndexes.get(key);
	const next = (async () => indexVibeChildIds(key, await previous, shouldContinue))();
	// Re-inserted as the most recent. A failed read is rethrown to this scan and leaves the file to be indexed afresh.
	vibeChildIndexes.delete(key);
	vibeChildIndexes.set(
		key,
		next.then(
			scan => scan.index,
			() => undefined,
		),
	);
	for (const oldest of vibeChildIndexes.keys()) {
		if (vibeChildIndexes.size <= MAX_VIBE_CHILD_INDEXES) break;
		vibeChildIndexes.delete(oldest);
	}
	return (await next).ids;
}

/**
 * The manager of the session on this thread that writes the stored root `sessionFile`: the root's own session, the
 * main one or the agent `rootParentId` names. It holds every record of the file, so a scan takes the root's id and
 * its Vibe children from it instead of reading the stored root again, at every listing whose roster latch is gone.
 */
export function liveStoredRootManager(
	registry: AgentRegistryApi,
	rootParentId: string | undefined,
	sessionFile: string,
	storage: SessionStorage,
): SessionManager | undefined {
	const session = registry.get(rootParentId ?? MAIN_AGENT_ID)?.session;
	if (!session || !isLocalAgentSession(session)) return undefined;
	const manager = session.sessionManager;
	if (manager.getSessionFile() !== sessionFile || customSessionStorage(manager.getStorage()) !== storage)
		return undefined;
	return manager;
}

export async function scanPersistedSubagents(
	registry: AgentRegistryApi,
	sessionFile: string,
	options: PersistedScanOptions,
): Promise<void> {
	const shouldContinue = options.shouldContinue ?? (() => true);
	const hydrateHistory = options.hydrateHistory ?? true;
	const storage = customSessionStorage(options.storage);
	if (!shouldContinue()) return;
	// Looked for when a value is needed, not before: the session may have moved to another file in between.
	const liveRoot = () =>
		storage ? liveStoredRootManager(registry, options.rootParentId, sessionFile, storage) : undefined;
	// The main transcript can be large: index it at most once per scan, and only for a transcript the registry does not hold yet.
	let vibeOwnedIds: Promise<ReadonlySet<string>> | undefined;
	const vibeOwned = (): Promise<ReadonlySet<string>> => {
		if (vibeOwnedIds) return vibeOwnedIds;
		if (options.vibeChildIds) return (vibeOwnedIds = Promise.resolve(options.vibeChildIds()));
		const live = liveRoot();
		vibeOwnedIds = live
			? Promise.resolve(persistedVibeChildIds(live.getEntriesView()))
			: storage
				? retryRacedRead(() => readStoredVibeChildIds(sessionFile, shouldContinue, storage))
				: readPersistedVibeChildIds(sessionFile, shouldContinue);
		return vibeOwnedIds;
	};
	const root = sessionFile.slice(0, -6);
	// A fork, or a session that moved to a sibling file, copies its children here in the background: a part of them
	// listed now would settle as the whole roster.
	if (!(await awaitSessionArtifactsCopied(sessionFile, shouldContinue))) return;
	// A key-indexed store lists only the keys it has read, and an earlier process may have written this tree, under any
	// of the spellings `artifactsTreeStems` gives. A store may have `load` and no `refresh`.
	if (storage) {
		const scope = artifactsTreeScope(...artifactsTreeStems(root));
		await storage.refresh?.({ ...scope, paths: [sessionFile] });
		await storage.load?.(scope);
	}
	// The main session a restored agent's record names (`history.rootSessionId`): the one whose tree this restores.
	let rootSessionId: Promise<string | undefined> | undefined =
		options.rootSessionId === undefined ? undefined : Promise.resolve(options.rootSessionId);
	// A subagent's own transcript names that subagent's session in its header, which is no main session's.
	const scanner = options.rootParentId === undefined ? undefined : registry.get(options.rootParentId);
	const readRootSessionId = (): Promise<string | undefined> => {
		if (rootSessionId) return rootSessionId;
		if (options.rootParentId !== undefined && scanner?.kind !== "main") {
			rootSessionId = Promise.resolve(scanner?.history?.rootSessionId);
		} else {
			const live = liveRoot();
			rootSessionId = live ? Promise.resolve(live.getSessionId()) : readPersistedHeaderId(sessionFile, storage);
		}
		return rootSessionId;
	};
	const transcripts: PersistedTranscript[] = [];
	const register = () =>
		registerPersistedSubagentsFromDir(
			registry,
			root,
			options.rootParentId,
			vibeOwned,
			readRootSessionId,
			transcripts,
			shouldContinue,
			sessionFile,
			storage,
			options.rootParentId !== undefined,
			new ScanYieldClock(),
			options.owned,
			options.onCopiedRef,
		);
	// A roster listing reads the same heads, and its scans run one at a time in the registry's queue (the listing's
	// own scan, without history, is already in it): this registration takes its turn there, so whichever of the two
	// runs second finds the transcripts registered. The history reads below do not wait in the queue.
	await (hydrateHistory ? queuePersistedScan(registry, register) : register());
	if (!hydrateHistory || !shouldContinue()) return;
	let nextTranscript = 0;
	const workers = Array.from({ length: Math.min(4, transcripts.length) }, async () => {
		for (;;) {
			if (!shouldContinue()) return;
			const index = nextTranscript++;
			const transcript = transcripts[index];
			if (!transcript) return;
			const ref = registry.get(transcript.id);
			if (!ref || ref.sessionFile !== transcript.sessionFile || agentTranscriptStorage(ref) !== storage) continue;
			const stamp = await transcriptStamp(transcript.sessionFile, storage);
			if (stamp !== undefined && historyStamps.get(ref) === stamp) continue;
			const history = await retryRacedRead(() =>
				readPersistedAgentHistory(transcript, shouldContinue, storage),
			).catch(error => {
				// Another process keeps rewriting it: unstamped, it is read again by the next scan, and the rest hydrate.
				if (error instanceof SessionReadConflictError) return undefined;
				throw error;
			});
			if (!shouldContinue()) return;
			if (!history || registry.get(transcript.id) !== ref) continue;
			if (registry.setHistory(transcript.id, history, transcript.sessionFile) && stamp !== undefined) {
				historyStamps.set(ref, stamp);
			}
		}
	});
	await Promise.all(workers);
}

/** Keep a transcript's existing scoped key, or choose a free key without replacing another generation. */
function scopedPersistedAgentId(
	registry: AgentRegistryApi,
	ownerId: string,
	fsId: string,
	sessionFile: string,
): string {
	// Reuse identity even if an earlier generation's bare or qualified slot was released.
	for (const ref of registry.list()) {
		if (ref.parentId === ownerId && ref.sessionFile === sessionFile && bareAgentId(ref.id, ownerId) === fsId) {
			return ref.id;
		}
	}
	const bare = registry.get(fsId);
	if (
		!bare ||
		(collectAgentFamily(registry, ownerId).has(fsId) &&
			(bare.sessionFile === null || bare.sessionFile === sessionFile))
	) {
		return fsId;
	}
	for (let ordinal = 1; ; ordinal++) {
		const id = qualifyPersistedAgentId(ownerId, fsId, ordinal);
		if (!registry.get(id)) return id;
	}
}

/**
 * The id an unscoped scan registers a transcript under: its bare name, unless a scoped scan already gave the transcript
 * a qualified id. A second ref for one transcript would let two wakes open it twice.
 */
function rosterPersistedAgentId(
	registry: AgentRegistryApi,
	ownerId: string,
	fsId: string,
	sessionFile: string,
): string {
	if (registry.get(fsId)?.sessionFile === sessionFile) return fsId;
	for (let ordinal = 1; ; ordinal++) {
		const id = qualifyPersistedAgentId(ownerId, fsId, ordinal);
		const ref = registry.get(id);
		if (!ref) return fsId;
		if (ref.sessionFile === sessionFile) return id;
	}
}

/** Whether a tombstone marks the agent of `sessionFile` as killed. A fault other than a missing marker is thrown. */
async function transcriptTombstoned(sessionFile: string, storage: SessionStorage | undefined): Promise<boolean> {
	try {
		if (storage) {
			return (
				(await storage.exists(getAgentTombstonePath(sessionFile))) ||
				localMarkerOfStoredAgent(sessionFile) !== undefined
			);
		}
		await fs.promises.access(getAgentTombstonePath(sessionFile));
		return true;
	} catch (error) {
		// A missing tombstone is the normal case. Any other fault (EACCES/
		// EMFILE/EIO) is transient: surface it so the roster latch drops and
		// the next call retries instead of silently skipping this transcript.
		if (isFilesystemError(error)) throw error;
		return false;
	}
}

/**
 * What a roster walk reads of a transcript it may register, each read settled: whether it is tombstoned, and its
 * metadata, undefined where a store's batched head did not settle it (the walk then reads the transcript alone).
 */
interface TranscriptRead {
	tombstoned: PromiseSettledResult<boolean>;
	metadata: PromiseSettledResult<PersistedAgentMetadata | undefined>;
	/** The modification time the store held for the transcript before its head was read, with a metadata from it. */
	headMtime?: number;
}

/** A stored transcript's head from a batched read, with the modification time the store held before the read. */
interface StoredHead {
	text: string;
	mtime: number | undefined;
}

/**
 * Reads what the walk needs of `sessionFile`, both reads at once, each settled, so a read ahead of the transcript's
 * turn neither rejects unhandled nor throws before the transcripts listed ahead of it are registered. On disk it reads
 * the metadata from the transcript; in a store, only from `head`, its batched head, so the walk asks the store for
 * nothing else ahead.
 */
async function readTranscript(
	sessionFile: string,
	nestedPatchPaths: Promise<readonly string[]>,
	storage: SessionStorage | undefined,
	head: Promise<StoredHead | undefined> | undefined,
): Promise<TranscriptRead> {
	let headMtime: number | undefined;
	const [tombstoned, metadata] = await Promise.allSettled([
		transcriptTombstoned(sessionFile, storage),
		nestedPatchPaths.then(async patches => {
			if (!storage) return await retryRacedRead(() => readPersistedAgentMetadata(sessionFile, patches));
			const stored = await head;
			if (stored === undefined) return undefined;
			headMtime = stored.mtime;
			return await readPersistedAgentMetadata(sessionFile, patches, storage, stored.text);
		}),
	]);
	return { tombstoned, metadata, headMtime };
}

/**
 * Whether a scan of the tree of `rootSessionFile` in `storage` may replace `existing`: a parked transcript ref with no
 * session, from another store or outside that tree.
 */
function replaceableByScan(existing: AgentRef, storage: SessionStorage | undefined, rootSessionFile: string): boolean {
	return (
		existing.kind === "sub" &&
		existing.status === "parked" &&
		existing.session === null &&
		typeof existing.sessionFile === "string" &&
		(agentTranscriptStorage(existing) !== storage || !sessionFileBelongsToRoot(existing.sessionFile, rootSessionFile))
	);
}

async function registerPersistedSubagentsFromDir(
	registry: AgentRegistryApi,
	dir: string,
	parentId: string | undefined,
	vibeOwned: () => Promise<ReadonlySet<string>>,
	rootSessionId: () => Promise<string | undefined>,
	transcripts: PersistedTranscript[],
	shouldContinue: () => boolean,
	rootSessionFile: string,
	storage: SessionStorage | undefined,
	// Unscoped roster refreshes retain their existing cross-root supersession behavior.
	scoped: boolean,
	// One for the whole walk, shared through recursion.
	clock: ScanYieldClock,
	owned?: Map<string, string>,
	onCopiedRef?: (ref: AgentRef) => void,
): Promise<void> {
	if (!shouldContinue()) return;
	let entries: readonly (fs.Dirent | string)[];
	try {
		entries = storage
			? storage.listFilesSync(dir, "*.jsonl")
			: await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
		throw error;
	}
	if (!shouldContinue()) return;
	const childDirectories = new Set<string>();
	for (const entry of entries) {
		if (typeof entry !== "string" && entry.isDirectory()) childDirectories.add(entry.name);
	}
	// The files beside the transcripts: a store lists transcripts alone, so a key-indexed one's are read from disk.
	let localEntries: Promise<readonly fs.Dirent[]> | undefined;
	const sidecarEntries = async (): Promise<readonly fs.Dirent[]> => {
		if (!storage) return entries as readonly fs.Dirent[];
		if (!hasLocalSidecars(storage)) return [];
		localEntries ??= localDirEntries(dir);
		return await localEntries;
	};
	let patchNames: Promise<ReadonlyMap<string, readonly string[]>> | undefined;
	const patchNamesByStem = () => (patchNames ??= sidecarEntries().then(nestedPatchNamesByStem));
	const resolvedDir = storage ? path.resolve(dir) : dir;
	const ownerId = parentId ?? MAIN_AGENT_ID;
	const agentIdFor = scoped ? scopedPersistedAgentId : rosterPersistedAgentId;
	const transcriptAt = (index: number): { name: string; sessionFile: string } | undefined => {
		const entry = entries[index];
		const name =
			typeof entry === "string" ? childKeyName(resolvedDir, entry, 1) : entry.isFile() ? entry.name : undefined;
		if (!name || !isSubSessionTranscriptName(name, { includeAdvisors: true })) return undefined;
		return { name, sessionFile: typeof entry === "string" ? entry : path.join(dir, name) };
	};
	const readTranscriptOf = (name: string, sessionFile: string, head?: Promise<StoredHead | undefined>) =>
		readTranscript(
			sessionFile,
			patchNamesByStem().then(byStem => nestedPatchFilesFor(dir, name, byStem)),
			storage,
			head,
		);
	// The reads of the transcripts this walk may register, started at most two steps ahead of the one it registers: a
	// step is a half of TRANSCRIPT_READS_AHEAD reads, or in a store that reads many heads in one query the heads of
	// STORED_HEADS_PER_READ entries, one query of the walk after another with a turn of the loop between two. A transcript the
	// registry already holds under its id needs no read (see the branch below). Each read is taken at its own entry's
	// turn, in the listing's order, which stays the order of registration; a walk that stops leaves the rest to settle
	// unread.
	const readHeads = storage?.scanLines && storage.readTextHeads ? storage.readTextHeads.bind(storage) : undefined;
	const step = readHeads ? STORED_HEADS_PER_READ : TRANSCRIPT_READS_AHEAD / 2;
	const readsAhead = new Map<number, Promise<TranscriptRead>>();
	let readsAheadEnd = 0;
	const readAhead = (index: number): void => {
		if (readsAheadEnd - index > step) return;
		const batch: Array<{ at: number; name: string; sessionFile: string }> = [];
		for (const end = Math.min(entries.length, readsAheadEnd + step); readsAheadEnd < end; readsAheadEnd++) {
			const transcript = transcriptAt(readsAheadEnd);
			if (!transcript || isAdvisorTranscriptName(transcript.name)) continue;
			const fsId = transcript.name.slice(0, -".jsonl".length);
			const existing = registry.get(agentIdFor(registry, ownerId, fsId, transcript.sessionFile));
			if (existing && !replaceableByScan(existing, storage, rootSessionFile)) continue;
			batch.push({ at: readsAheadEnd, ...transcript });
		}
		if (batch.length === 0) return;
		let heads: Promise<{ read: Map<string, string>; mtimes: Map<string, number | undefined> }> | undefined;
		if (readHeads && storage) {
			const files = batch.map(transcript => transcript.sessionFile);
			heads = clock.afterLastHeads(async () => {
				// Taken before the query: a write after it leaves the store a later time than the head's.
				const mtimes = new Map(files.map(file => [file, storedMtime(storage, file)]));
				return { read: await readHeads(files, METADATA_HEAD_BYTES), mtimes };
			});
		}
		for (const { at, name, sessionFile } of batch) {
			// A head the batch did not read, or a batch that failed as a whole, leaves the transcript to its own read.
			const head = heads?.then(
				({ read, mtimes }): StoredHead | undefined => {
					const text = read.get(sessionFile);
					read.delete(sessionFile);
					return text === undefined ? undefined : { text, mtime: mtimes.get(sessionFile) };
				},
				() => undefined,
			);
			readsAhead.set(at, readTranscriptOf(name, sessionFile, head));
		}
	};
	for (let index = 0; index < entries.length; index++) {
		if (!shouldContinue()) return;
		if (clock.due()) await clock.pause();
		if (!shouldContinue()) return;
		readAhead(index);
		const transcript = transcriptAt(index);
		if (!transcript) continue;
		const { name, sessionFile } = transcript;
		// The advisor transcript is observability-only: register it as a non-peer
		// `advisor` kind under its owning session so the Hub can show its read-only
		// transcript, but it never joins agent-facing rosters and is not revivable.
		if (isAdvisorTranscriptName(name)) {
			const owner = parentId ?? MAIN_AGENT_ID;
			// `__advisor.jsonl` → the default advisor (no slug); `__advisor.<slug>.jsonl`
			// → a named advisor, keyed and labeled by its slug.
			const slug = name === ADVISOR_TRANSCRIPT_FILENAME ? "" : name.slice("__advisor.".length, -".jsonl".length);
			const advisorId = slug ? `${owner}/advisor:${slug}` : `${owner}/advisor`;
			const displayName = slug ? `advisor:${slug}` : "advisor";
			const existing = registry.get(advisorId);
			// Never clobber a non-advisor ref that happens to share this id (a freak
			// user task literally named `<owner>/advisor`): leave it, skip the advisor.
			if (existing && existing.kind !== "advisor") continue;
			if (!existing || existing.sessionFile !== sessionFile || agentTranscriptStorage(existing) !== storage) {
				const [metadata, rootId] = await Promise.all([
					retryRacedRead(() => readPersistedAgentMetadata(sessionFile, [], storage)),
					rootSessionId(),
				]);
				if (!shouldContinue()) return;
				// The id is reused across `/new`; refresh it to the current session's file.
				if (existing) registry.unregister(advisorId);
				registry.register({
					id: advisorId,
					displayName,
					kind: "advisor",
					parentId: owner,
					session: null,
					sessionFile,
					sessionStorage: storage,
					activity: metadata.activity,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
					history: { ...metadata.history, readOnly: true, rootSessionId: rootId },
					status: "parked",
				});
				owned?.set(advisorId, sessionFile);
				transcripts.push({
					id: advisorId,
					sessionFile,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
				});
			} else if (existing) {
				owned?.set(advisorId, sessionFile);
				transcripts.push({
					id: advisorId,
					sessionFile,
					createdAt: existing.createdAt,
					lastActivity: existing.lastActivity,
				});
			}
			continue;
		}
		const fsId = name.slice(0, -6);
		let id = agentIdFor(registry, ownerId, fsId, sessionFile);
		const existing = registry.get(id);
		const sameStorage = !!existing && agentTranscriptStorage(existing) === storage;
		if ((!sameStorage || existing?.sessionFile !== sessionFile) && (await vibeOwned()).has(fsId)) continue;
		if (existing && !replaceableByScan(existing, storage, rootSessionFile)) {
			// A fork or rewind can copy a running, idle or killed transcript without
			// detaching its source ref (a killed one revived after the copy runs again
			// from its source). The copy keeps the source transcript's header id; a
			// separately created same-id agent does not. Report only proven copies,
			// and never replace the live owner.
			if (
				sameStorage &&
				existing.kind === "sub" &&
				existing.sessionFile !== null &&
				existing.sessionFile !== sessionFile &&
				existing.status !== "parked"
			) {
				const [sourceHeaderId, copiedHeaderId] = await Promise.all([
					readPersistedHeaderId(existing.sessionFile, storage),
					readPersistedHeaderId(sessionFile, storage),
				]);
				if (!shouldContinue()) return;
				if (sourceHeaderId !== undefined && sourceHeaderId === copiedHeaderId && registry.get(id) === existing) {
					onCopiedRef?.(existing);
				}
			}
			if (sameStorage && existing.sessionFile === sessionFile) {
				// A fork that copied this tree moved the live ref onto its own id; its transcript still names this root.
				const rootId = await rootSessionId();
				if (!shouldContinue()) return;
				if (rootId !== undefined && existing.history?.rootSessionId !== rootId) {
					registry.setHistory(id, { rootSessionId: rootId }, sessionFile);
				}
				owned?.set(id, sessionFile);
				transcripts.push({
					id,
					sessionFile,
					createdAt: existing.createdAt,
					lastActivity: existing.lastActivity,
				});
			}
		} else {
			const expected = existing ?? null;
			// Read only here and ahead, for a transcript this scan may register: a registered ref needs no read. A
			// transcript that was registered when the walk came near it, and is no longer, is read now.
			const read = await (readsAhead.get(index) ?? readTranscriptOf(name, sessionFile));
			readsAhead.delete(index);
			// The faults surface in the order the reads used to run: the tombstone's, then the metadata's.
			if (read.tombstoned.status === "rejected") throw read.tombstoned.reason;
			const tombstoned = read.tombstoned.value;
			if (!shouldContinue()) return;
			if (read.metadata.status === "rejected") throw read.metadata.reason;
			let metadata = read.metadata.value;
			// A stored transcript written or removed since its head was read is read again, as a read at its turn would
			// see it. A write by another process that this process's store index has not seen yet, and on disk any
			// rewrite within the read-ahead, is not: until the next scan, the ref keeps the task and model of the first
			// records as they were read, a moment before its turn (appends do not change them).
			if (storage && metadata !== undefined) {
				const mtime = storedMtime(storage, sessionFile);
				if (mtime === undefined || mtime !== read.headMtime) metadata = undefined;
			}
			metadata ??= await retryRacedRead(async () =>
				readPersistedAgentMetadata(sessionFile, nestedPatchFilesFor(dir, name, await patchNamesByStem()), storage),
			);
			const rootId = await rootSessionId();
			if (!shouldContinue()) return;
			// Metadata reads yield. A spawn may claim the id, or another scan register
			// this transcript, while this scan is inspecting the file; never replace
			// that generation with a transcript-derived parked ref.
			id = agentIdFor(registry, ownerId, fsId, sessionFile);
			const current = registry.get(id);
			const stillUnclaimed = expected === null && !current;
			const stillReplaceable =
				expected !== null && current === expected && current.status === "parked" && current.session === null;
			// SessionManager.open writes title+session before createAgentSession
			// claims the id. Parking that stub makes the spawn's expectedAgentRef:null
			// CAS fail with "already owned by another session generation".
			if ((stillUnclaimed || stillReplaceable) && !(metadata.incomplete && !tombstoned)) {
				const input = {
					id,
					displayName: fsId,
					kind: "sub" as const,
					parentId: ownerId,
					session: null,
					sessionFile,
					sessionStorage: storage,
					activity: metadata.activity,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
					history: { ...metadata.history, rootSessionId: rootId },
					status: tombstoned ? ("aborted" as const) : ("parked" as const),
					...(metadata.ranElsewhere ? { runsElsewhere: true as const } : {}),
				};
				const vacated = stillUnclaimed || (expected !== null && registry.unregister(id, expected));
				if (vacated && registry.registerIfAvailable(input, null)) {
					const ref = registry.get(id);
					owned?.set(id, sessionFile);
					transcripts.push({
						id,
						sessionFile,
						createdAt: ref?.createdAt,
						lastActivity: ref?.lastActivity,
					});
				}
			}
		}
		// A transcript stem is not proof of a child directory: "." and ".."
		// revisit ancestors, and symlinks can point back into the same tree.
		if (storage ? fsId && fsId !== "." && fsId !== ".." : childDirectories.has(fsId)) {
			await registerPersistedSubagentsFromDir(
				registry,
				sessionFile.slice(0, -6),
				id,
				vibeOwned,
				rootSessionId,
				transcripts,
				shouldContinue,
				rootSessionFile,
				storage,
				scoped,
				clock,
				owned,
				onCopiedRef,
			);
		}
	}
}

/**
 * Registers the one transcript `<root>/<fsId>.jsonl`, a direct child of the root session `rootSessionFile`, as a
 * parked ref, as the roster scan ({@link scanPersistedSubagents}) would, reading only that transcript's first
 * records, its tombstone, the root's header (unless this thread runs the root's session) and, on disk, the listing of
 * the root's own folder: a message to one known agent need not walk every transcript of the tree. Returns `fsId` once
 * the registry holds that transcript under it, or undefined when this cannot tell without the scan: no transcript of
 * exactly that name, a Vibe child (`vibeChildIds`, the root's own spawn records), an incomplete transcript, a copy
 * into the tree still running, or the id held by another ref (a ref of another tree or store is the scan's to replace).
 */
export async function registerPersistedRootChild(
	registry: AgentRegistryApi,
	rootSessionFile: string,
	fsId: string,
	options: { storage?: SessionStorage; vibeChildIds: () => ReadonlySet<string> },
): Promise<string | undefined> {
	const storage = customSessionStorage(options.storage);
	const name = `${fsId}.jsonl`;
	// A name with a separator or a dot segment is no child of the root; an advisor transcript is never a message target.
	if (path.basename(name) !== name || !isSubSessionTranscriptName(name) || isAdvisorTranscriptName(name)) {
		return undefined;
	}
	// The scan waits for a copy into the tree; a transcript read meanwhile can be a part of one.
	if (pendingArtifactCopyInto(rootSessionFile)) return undefined;
	const dir = rootSessionFile.slice(0, -".jsonl".length);
	// The key a store lists the transcript under in the scan.
	const sessionFile = path.join(storage ? path.resolve(dir) : dir, name);
	// The id the scan gives it: its bare name, or the qualified id a scoped scan gave this transcript before.
	const heldAs = (): string | undefined => {
		const id = rosterPersistedAgentId(registry, MAIN_AGENT_ID, fsId, sessionFile);
		const ref = registry.get(id);
		if (!ref) return undefined;
		return id === fsId && ref.sessionFile === sessionFile && agentTranscriptStorage(ref) === storage ? id : undefined;
	};
	const claimed = () => registry.get(rosterPersistedAgentId(registry, MAIN_AGENT_ID, fsId, sessionFile)) !== undefined;
	if (claimed()) return heldAs();
	if (options.vibeChildIds().has(fsId)) return undefined;
	// The files beside the transcript, and on disk the transcript itself: a store compares keys exactly, but a folder
	// on a filesystem that ignores case (macOS, Windows) opens `Worker.jsonl` for `worker.jsonl`, the transcript of
	// another agent the registry may hold. So on disk only the root's own listing, by its exact name, finds it.
	const sidecars = hasLocalSidecars(storage) ? await localDirEntries(dir) : [];
	const stored = storage
		? await storage.exists(sessionFile)
		: sidecars.some(entry => entry.isFile() && entry.name === name);
	if (!stored) return undefined;
	let tombstoned = false;
	try {
		if (storage) {
			tombstoned =
				(await storage.exists(getAgentTombstonePath(sessionFile))) ||
				localMarkerOfStoredAgent(sessionFile) !== undefined;
		} else {
			await fs.promises.access(getAgentTombstonePath(sessionFile));
			tombstoned = true;
		}
	} catch (error) {
		// A missing tombstone is the normal case; the scan rethrows any other fault, and so does this.
		if (isFilesystemError(error)) throw error;
	}
	// The root's id: from the session this thread runs on the stored root, as the scan takes it, else from its header.
	const live = storage ? liveStoredRootManager(registry, undefined, rootSessionFile, storage) : undefined;
	const [metadata, rootId] = await Promise.all([
		retryRacedRead(() =>
			readPersistedAgentMetadata(
				sessionFile,
				nestedPatchFilesFor(dir, name, nestedPatchNamesByStem(sidecars)),
				storage,
			),
		),
		live ? live.getSessionId() : readPersistedHeaderId(rootSessionFile, storage),
	]);
	if (metadata.incomplete && !tombstoned) return undefined;
	// The reads yield: a spawn or a scan may have claimed the id meanwhile.
	if (claimed()) return heldAs();
	const registered = registry.registerIfAvailable(
		{
			id: fsId,
			displayName: fsId,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile,
			sessionStorage: storage,
			activity: metadata.activity,
			createdAt: metadata.createdAt,
			lastActivity: metadata.lastActivity,
			history: { ...metadata.history, rootSessionId: rootId },
			status: tombstoned ? "aborted" : "parked",
			...(metadata.ranElsewhere ? { runsElsewhere: true as const } : {}),
		},
		null,
	);
	return registered ? fsId : heldAs();
}

/**
 * Whether the tree of the root session `rootSessionFile` holds the transcript the roster scan would register under
 * exactly `fsId`: `<root>/<fsId>.jsonl`, or for a nested agent, whose id holds its parent's id and a dot, the file of
 * that name in its parent's folder (`<root>/a/a.b/a.b.c.jsonl` for `a.b.c`). It reads one folder listing on disk, whose
 * names compare exactly where the filesystem ignores case, or one key of a store. Undefined when only the scan can
 * tell: a name no such transcript can have, or a copy into the tree still running.
 */
export async function treeTranscriptExists(
	rootSessionFile: string,
	fsId: string,
	storage: SessionStorage | undefined,
): Promise<boolean | undefined> {
	storage = customSessionStorage(storage);
	const name = `${fsId}.jsonl`;
	const segments = fsId.split(".");
	if (
		path.basename(name) !== name ||
		segments.some(segment => !segment) ||
		!isSubSessionTranscriptName(name) ||
		isAdvisorTranscriptName(name)
	) {
		return undefined;
	}
	if (pendingArtifactCopyInto(rootSessionFile)) return undefined;
	let dir = rootSessionFile.slice(0, -".jsonl".length);
	for (let depth = 1; depth < segments.length; depth++) dir = path.join(dir, segments.slice(0, depth).join("."));
	if (storage) return await storage.exists(path.join(path.resolve(dir), name));
	return (await localDirEntries(dir)).some(entry => entry.isFile() && entry.name === name);
}
