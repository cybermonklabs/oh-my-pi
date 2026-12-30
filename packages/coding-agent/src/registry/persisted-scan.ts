import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ConcatSink, logger } from "@oh-my-pi/pi-utils";
import { type EntryPatchContent, entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { assistantTurnContent } from "../session/entry-patches";
import { ADVISOR_TRANSCRIPT_FILENAME, isAdvisorTranscriptName } from "../advisor/transcript-names";
import { resolveExplicitModelRole } from "../config/model-resolver";
import { type AiuTotals, addCallAiu, callAiu } from "../session/aiu-billing";
import { assistantTurnProducedOutput, usageContextTokens } from "../session/messages";
import { modelRoleOf } from "../session/session-entries";
import { readSessionHeaderId, visitEntriesFromFileStream } from "../session/session-loader";
import { awaitSessionArtifactsCopied } from "../session/artifact-copies";
import {
	artifactsTreeScope,
	artifactsTreeStems,
	defaultSessionStorage,
	FileSessionStorage,
	isSameJournalFile,
	retryRacedRead,
	SessionReadConflictError,
	type SessionJournalLiveness,
	sessionJournalLiveness,
	type SessionStorage,
	type SessionStorageStat,
	type TranscriptDirectorySnapshot,
	transcriptStorageKey,
} from "../session/session-storage";
import { isSubSessionTranscriptName } from "../session/sub-sessions";
import { loadBundledAgents } from "../task/agents";
import { isReadOnlyAgent } from "../task/read-only-policy";
import { isVibeChildIdForm, persistedVibeChildIds } from "../vibe/lifecycle";
import {
	type AgentHistorySummary,
	type AgentMetricsSummary,
	type AgentRef,
	type AgentRegistryApi,
	bareAgentId,
	collectAgentFamily,
	MAIN_AGENT_ID,
	qualifyPersistedAgentId,
	type RegisterInput,
} from "./agent-registry";
import {
	EXTENSION_AGENT_ENTRY,
	findAttachedJournalRef,
	isRefInStorage,
	type LiveOwnedEntry,
	localDirEntries,
	noteSuppressedTranscript,
	persistedPeerJournalId,
	type PersistedScanOptions,
	sessionFileBelongsToRoot,
} from "./persisted-agents";
import { getAgentTombstonePath, hasLocalSidecars } from "./agent-tombstone";
import { metadataPrefixChunks, metadataWindowChunks } from "./persisted-agent-prefix";

/** Maximum prefix entries inspected for task metadata. */
const MAX_METADATA_LINES = 64;
/** Longest a roster scan runs between two yields to the event loop: one frame. */
const SCAN_YIELD_MS = 16;

/**
 * When a roster walk last let the event loop run: at a yield, or once an
 * awaited read came back (which waits for a turn of the loop). One clock for
 * the whole walk, so a tree of many small directories still yields every
 * {@link SCAN_YIELD_MS}: a transcript whose ref is registered costs no awaited
 * read, and a yield for every 16 of them made a rescan of a large tree wait on
 * hundreds of event-loop turns, each as long as the slowest task the loop runs.
 */
interface ScanYieldClock {
	lastYield: number;
}
/** Bytes of a transcript a key-indexed store reads first for a roster row. */
const METADATA_FIRST_READ_BYTES = 64 * 1024;
/** Bytes of the bounded prefix read after it, and of each window read past it. */
const MAX_METADATA_PREFIX_BYTES = 1024 * 1024;
/** Retries after a rewrite. Exhaustion throws so the roster latch permits a later scan. */
const METADATA_WINDOW_RETRIES = 3;
/**
 * Upper bound on records scanned to compute an advisor transcript's Hub metrics.
 * Well above any healthy advisor file (post issue #9553 the file grows O(new
 * content)); it exists only so a legacy multi-GB transcript can't stall the
 * render thread when the Hub roster is built.
 */
const MAX_ADVISOR_HISTORY_LINES = 200_000;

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

function transcriptStamp(sessionFile: string, storage: SessionStorage): string | undefined {
	const stat = transcriptStat(sessionFile, storage);
	return stat && `${stat.size}:${stat.mtimeMs}`;
}

/**
 * Read size, mtime and any filesystem birth time from the transcript's own
 * storage. ENOENT means a listed transcript vanished; coded non-ENOENT faults
 * must fail the scan, not look absent, so a foreground roster latch is
 * dropped and a later call retries.
 */
function transcriptStat(sessionFile: string, storage: SessionStorage): SessionStorageStat | undefined {
	try {
		return storage.statSync(sessionFile);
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
 * error means the read itself failed and must propagate — failing the scan
 * so a later call scans again — instead of masquerading as an
 * incomplete transcript.
 */
function isFilesystemError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === "string" && code !== "ENOENT";
}

/** Storage faults and exhausted rewrite races fail a roster scan rather than inventing empty metadata. */
function isReadFailure(error: unknown): boolean {
	return isFilesystemError(error) || error instanceof SessionReadConflictError;
}

async function readPersistedAgentHistory(
	transcript: PersistedTranscript,
	shouldContinue: () => boolean,
	storage: SessionStorage,
): Promise<AgentHistorySummary> {
	const parents = new Map<string, string | undefined>();
	const assistantById = new Map<string, AssistantMetrics>();
	const modelChangeById = new Map<string, { model: string; role?: string; resolvedModelIsFallback: boolean }>();
	const contentBeforeTurn = new Map<string, EntryPatchContent>();
	const usageOrigins = new Set<string>();
	// Raw-record copy of `sessionEntryLeafId`/`resolveSessionLeafId` (session-entries.ts); keep them in sync.
	let leafId: string | undefined;
	let selfSelectedLeafId: string | undefined;
	let leafTimestamp: number | undefined;
	let directCost = 0;
	const directAiu: AiuTotals = { nano: 0, unknownCalls: 0 };
	// Direct cost and credits mirror lifetime SessionManager usage, each copied call counted once; legacy metrics stay leaf-scoped.
	try {
		await retryRacedRead(() => {
			parents.clear();
			assistantById.clear();
			modelChangeById.clear();
			contentBeforeTurn.clear();
			usageOrigins.clear();
			leafId = undefined;
			selfSelectedLeafId = undefined;
			leafTimestamp = undefined;
			directCost = 0;
			directAiu.nano = 0;
			directAiu.unknownCalls = 0;
			return visitEntriesFromFileStream(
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
						const usage = recordOf(record.usage);
						const cost = recordOf(usage?.cost);
						if (!usageOrigins.has(usageOrigin)) {
							usageOrigins.add(usageOrigin);
							directCost += finiteNumber(cost?.total);
							addCallAiu(directAiu, callAiu(record));
						}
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
						if (!usageOrigins.has(usageOrigin)) {
							usageOrigins.add(usageOrigin);
							directCost += assistant.cost;
							addCallAiu(directAiu, callAiu(message));
						}
					}
				},
				// Advisor transcripts are the one file that can grow pathologically large
				// (issue #9553); cap their scan so one bad transcript can't stall the Hub
				// on the render thread. Healthy advisor files sit far below this bound,
				// so their metrics stay exact; a capped legacy file reports approximate
				// (lower-bound) cost/tokens rather than freezing `hub list`.
				{
					shouldContinue,
					storage,
					maxRecords: isAdvisorTranscriptName(path.basename(transcript.sessionFile))
						? MAX_ADVISOR_HISTORY_LINES
						: undefined,
				},
			);
		});
	} catch (error) {
		// Malformed and truncated records are skipped in-band by the stream
		// visitor. ENOENT can leave incomplete history; coded non-ENOENT storage
		// faults and reads raced past their retries surface instead of looking
		// like a transcript with no history.
		if (isReadFailure(error)) throw error;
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
 * Names of the nested-repo patch files the isolation runner wrote beside
 * transcripts (`<id>.nested-<n>-<path>.patch`), by the stem of the transcript
 * each belongs to, in listing order. Picked out of the directory listing the
 * scan already holds, once per directory rather than once per transcript.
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

/** The nested-repo patch files of the transcript `<stem>.jsonl` in `dir`, in capture order. */
function nestedPatchFiles(dir: string, stem: string, byStem: ReadonlyMap<string, readonly string[]>): string[] {
	const start = `${stem}.nested-`.length;
	return [...(byStem.get(stem) ?? [])]
		.sort((a, b) => Number.parseInt(a.slice(start), 10) - Number.parseInt(b.slice(start), 10))
		.map(name => path.join(dir, name));
}

/**
 * The few records a roster row needs: a subagent's first `session_init`, or an advisor's header.
 * A key-indexed store supplies a bounded prefix, then windows when the init lies past that prefix.
 */
async function readPersistedAgentMetadata(
	sessionFile: string,
	nestedPatchPaths: readonly string[] = [],
	storage: SessionStorage,
): Promise<PersistedAgentMetadata> {
	// Read before the transcript so a coded non-ENOENT stat fault fails the
	// scan instead of being mistaken for incomplete metadata. A listed
	// transcript can vanish before this read; ENOENT is a tolerated race that
	// can leave an incomplete record.
	const stat = transcriptStat(sessionFile, storage);
	const artifactBase = sessionFile.slice(0, -".jsonl".length);
	const outputPath = `${artifactBase}.md`;
	const patchPath = `${artifactBase}.patch`;
	const localSidecars = hasLocalSidecars(storage);
	const artifactFiles = localSidecars
		? Promise.all([Bun.file(outputPath).exists(), Bun.file(patchPath).exists()])
		: [false, false];
	let createdAt: number | undefined;
	let activity: string | undefined;
	let history: AgentHistorySummary = {};
	let hasSessionInit = false;
	let hasConversation = false;
	let ranElsewhere = false;
	let records = 0;
	const advisor = isAdvisorTranscriptName(path.basename(sessionFile));
	const scan = (chunks?: () => AsyncIterable<Uint8Array>) => {
		createdAt = undefined;
		activity = undefined;
		history = {};
		hasSessionInit = false;
		hasConversation = false;
		ranElsewhere = false;
		records = 0;
		return visitEntriesFromFileStream(
			sessionFile,
			entry => {
				records++;
				const record = recordOf(entry);
				if (!record) return;
				if (record.type === "session") {
					createdAt ??= timestampOf(record.timestamp);
					// Advisor discovery needs only the header, not the growing conversation.
					if (advisor) return false;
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
			},
			{ maxRecords: MAX_METADATA_LINES, storage, chunks: chunks?.() },
		);
	};
	try {
		if (storage instanceof FileSessionStorage) {
			await retryRacedRead(() => scan());
		} else {
			await retryRacedRead(() => scan(() => metadataPrefixChunks(storage, sessionFile, METADATA_FIRST_READ_BYTES)));
			if (!advisor && !hasSessionInit && (stat?.size ?? 0) > METADATA_FIRST_READ_BYTES) {
				await retryRacedRead(() =>
					scan(() => metadataPrefixChunks(storage, sessionFile, MAX_METADATA_PREFIX_BYTES)),
				);
			}
			// A record longer than a MiB can precede the init, such as a large tool output.
			// With ranged reads, fetch one window at a time until the init or record bound is reached.
			if (!advisor && !hasSessionInit && records < MAX_METADATA_LINES) {
				const windows = storage.readTextFrom
					? () => metadataWindowChunks(storage, sessionFile, MAX_METADATA_PREFIX_BYTES)
					: undefined;
				for (let retries = 0; ; retries++) {
					try {
						await scan(windows);
						break;
					} catch (error) {
						if (!(error instanceof SessionReadConflictError) || retries >= METADATA_WINDOW_RETRIES) throw error;
					}
				}
			}
		}
	} catch (error) {
		// Malformed and truncated records are skipped in-band by the stream
		// visitor. ENOENT races can leave incomplete metadata; coded non-ENOENT
		// storage faults and rewrites through every retry must fail the scan
		// rather than settle an incomplete roster.
		if (isReadFailure(error)) throw error;
	}
	const [hasOutput, hasPatch] = await artifactFiles;
	return {
		activity,
		// A key-indexed store records no birth time, so creation time must come
		// from the transcript's header or session_init timestamp instead.
		createdAt: createdAt ?? stat?.birthtimeMs,
		lastActivity: stat?.mtimeMs,
		incomplete: !hasSessionInit && !hasConversation,
		ranElsewhere,
		history: {
			...history,
			...(hasOutput ? { outputPath } : {}),
			...(hasPatch ? { patchPath } : {}),
			...(localSidecars && nestedPatchPaths.length > 0 ? { nestedPatchPaths: [...nestedPatchPaths] } : {}),
		},
	};
}

/** Vibe child ids the root transcript's spawn records name in a store other than plain file storage. */
async function readStoredVibeChildIds(
	sessionFile: string,
	shouldContinue: () => boolean,
	storage: SessionStorage,
): Promise<Set<string>> {
	const ids = new Set<string>();
	try {
		await retryRacedRead(() => {
			ids.clear();
			return visitEntriesFromFileStream(
				sessionFile,
				entry => {
					for (const id of persistedVibeChildIds([entry])) ids.add(id);
				},
				{ shouldContinue, storage },
			);
		});
		return ids;
	} catch (error) {
		if (isReadFailure(error)) throw error;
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

export async function scanPersistedSubagents(
	registry: AgentRegistryApi,
	sessionFile: string,
	options: PersistedScanOptions,
): Promise<void> {
	const shouldContinue = options.shouldContinue ?? (() => true);
	const hydrateHistory = options.hydrateHistory ?? true;
	if (!shouldContinue()) return;
	const storage = options.storage ?? defaultSessionStorage();
	const root = sessionFile.slice(0, -6);
	const scope = artifactsTreeScope(...(options.readStems ?? artifactsTreeStems(root)));
	await storage.refresh?.({ ...scope, paths: [sessionFile] });
	// A session this process moved onto `sessionFile` (a reopened journal another manager here still holds goes on in
	// a sibling) copies its subagent transcripts into the sibling's artifacts in the background: list them once there.
	// A copy still running past the wait throws, so the caller's roster stays retryable instead of caching a part.
	if (!(await awaitSessionArtifactsCopied(sessionFile, shouldContinue))) return;
	// A custom store can implement `load` without `refresh`, and its listings refuse a directory it has not loaded.
	await storage.load?.(scope);
	// The main transcript can be large: index it at most once per scan, and only for a transcript the registry does not hold yet.
	let vibeOwnedIds: Promise<ReadonlySet<string>> | undefined;
	const vibeOwned = () =>
		(vibeOwnedIds ??= options.vibeChildIds
			? Promise.resolve(options.vibeChildIds())
			: transcriptStorageKey(storage) === FileSessionStorage
				? readPersistedVibeChildIds(sessionFile, shouldContinue)
				: readStoredVibeChildIds(sessionFile, shouldContinue, storage));
	const indexSnapshot = options.onTranscriptIndex && storage.trackTranscriptIndex?.(root);
	// The main session a restored agent's record names (`history.rootSessionId`): the one whose tree this restores.
	// A subagent's own transcript names that subagent's session in its header, which is no main session's.
	const scanner = options.rootParentId === undefined ? undefined : registry.get(options.rootParentId);
	let rootSessionId: Promise<string | undefined> | undefined =
		options.rootSessionId === undefined ? undefined : Promise.resolve(options.rootSessionId);
	const readRootSessionId = () =>
		(rootSessionId ??=
			options.rootParentId !== undefined && scanner?.kind !== "main"
				? Promise.resolve(scanner?.history?.rootSessionId)
				: readSessionHeaderId(sessionFile, storage));
	const transcripts: PersistedTranscript[] = [];
	await registerPersistedSubagentsFromDir(
		registry,
		root,
		options.rootParentId,
		vibeOwned,
		readRootSessionId,
		transcripts,
		shouldContinue,
		sessionFile,
		storage,
		options.owned,
		options.rootParentId !== undefined,
		{ lastYield: performance.now() },
		options.suppressed,
		options.onCopiedRef,
		options.live,
		options.directorySnapshot,
	);
	options.onTranscriptIndex?.(indexSnapshot);
	if (!hydrateHistory || !shouldContinue()) return;
	let nextTranscript = 0;
	const workers = Array.from({ length: Math.min(4, transcripts.length) }, async () => {
		for (;;) {
			if (!shouldContinue()) return;
			const index = nextTranscript++;
			const transcript = transcripts[index];
			if (!transcript) return;
			const ref = registry.get(transcript.id);
			if (!ref || ref.sessionFile !== transcript.sessionFile || !isRefInStorage(ref, storage)) continue;
			const stamp = transcriptStamp(transcript.sessionFile, storage);
			if (stamp !== undefined && historyStamps.get(ref) === stamp) continue;
			let history: AgentHistorySummary;
			try {
				history = await readPersistedAgentHistory(transcript, shouldContinue, storage);
			} catch (error) {
				if (!(error instanceof SessionReadConflictError)) throw error;
				// Do not stamp a raced history. Other subagents still hydrate; the next scan reads this one again.
				logger.warn("Persisted subagent history read raced by rewrites", {
					sessionFile: transcript.sessionFile,
					error: error.message,
				});
				continue;
			}
			if (!shouldContinue()) return;
			if (registry.get(transcript.id) !== ref) continue;
			if (registry.setHistory(transcript.id, history, transcript.sessionFile) && stamp !== undefined) {
				historyStamps.set(ref, stamp);
			}
		}
	});
	await Promise.all(workers);
}

function replaceableParkedRef(
	ref: AgentRef | undefined,
	rootSessionFile: string,
	storage: SessionStorage,
): boolean {
	return (
		ref?.kind === "sub" &&
		ref.status === "parked" &&
		ref.session === null &&
		typeof ref.sessionFile === "string" &&
		(!isRefInStorage(ref, storage) || !sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile))
	);
}

async function transcriptTombstoned(sessionFile: string, storage: SessionStorage): Promise<boolean> {
	const tombstone = getAgentTombstonePath(sessionFile);
	try {
		if (!hasLocalSidecars(storage)) return await storage.exists(tombstone);
		await fs.promises.access(tombstone);
		return true;
	} catch (error) {
		// A missing tombstone is normal; do not revive a transcript on permission or I/O failure.
		if (isFilesystemError(error)) throw error;
		return false;
	}
}

function registerPersistedGeneration(
	registry: AgentRegistryApi,
	input: RegisterInput,
	expected: AgentRef | null,
): AgentRef | undefined {
	const current = registry.get(input.id);
	if (expected === null) return current ? undefined : registry.registerIfAvailable(input, null);
	if (current !== expected || current.status !== "parked" || current.session !== null) return undefined;
	if (!registry.unregister(input.id, expected)) return undefined;
	return registry.registerIfAvailable(input, null);
}

/** The journals expected for a restore target's logical parent chain, including ancestors without refs. */
export interface RestoreTranscriptOwner {
	id: string;
	sessionFile: string;
	parent?: RestoreTranscriptOwner;
}

/**
 * Offer a selected journal without refreshing a roster latch. Return null when the
 * journal is not offered but its name has no conflicting owner, or undefined on refusal.
 */
export async function registerRestoreTranscript(
	registry: AgentRegistryApi,
	target: { id: string; parentId: string; sessionFile: string },
	rootSessionFile: string,
	storage: SessionStorage,
	rootSessionId: () => Promise<string | undefined>,
	expectedParent?: RestoreTranscriptOwner,
): Promise<AgentRef | null | undefined> {
	const { id, sessionFile, parentId } = target;
	if (!sessionFileBelongsToRoot(sessionFile, rootSessionFile)) return undefined;
	const tombstoned = await transcriptTombstoned(sessionFile, storage);
	// Any await can let a foreign owner take an ancestor's name, so every ancestor is checked, not only the parent.
	const parentsMatch = () => {
		for (let owner = expectedParent; owner; owner = owner.parent) {
			const ref = registry.get(owner.id);
			if (ref && (ref.sessionFile !== owner.sessionFile || !isRefInStorage(ref, storage))) return false;
		}
		return true;
	};
	if (!parentsMatch()) return undefined;
	const matching = (ref: AgentRef | undefined) =>
		ref?.kind === "sub" &&
		ref.sessionFile === sessionFile &&
		isRefInStorage(ref, storage) &&
		ref.parentId === parentId &&
		ref.status !== "aborted"
			? ref
			: undefined;
	const unoffered = (ref: AgentRef | undefined) => (ref && !matching(ref) ? undefined : null);
	const existing = registry.get(id);
	if (tombstoned) return unoffered(existing);
	const holder = sessionJournalLiveness(sessionFile);
	if (holder !== "free") {
		return existing?.session && findAttachedJournalRef(registry, sessionFile, holder) === existing
			? matching(existing)
			: unoffered(existing);
	}
	if (existing) {
		const known = matching(existing);
		if (known) return known;
		if (!replaceableParkedRef(existing, rootSessionFile, storage)) return undefined;
	}
	const dir = path.dirname(sessionFile);
	// The metadata read stats the journal synchronously, which a key-indexed store answers only for a key it
	// loaded: load this one by its key, as the scan loads its directory before listing it.
	const [localEntries] = await Promise.all([localDirEntries(dir), storage.load?.({ paths: [sessionFile] })]);
	const [metadata, rootId] = await Promise.all([
		readPersistedAgentMetadata(
			sessionFile,
			nestedPatchFiles(
				dir,
				path.basename(sessionFile).slice(0, -".jsonl".length),
				nestedPatchNamesByStem(localEntries),
			),
			storage,
		),
		rootSessionId(),
	]);
	const killed = await transcriptTombstoned(sessionFile, storage);
	if (!parentsMatch()) return undefined;
	const current = registry.get(id);
	if (killed || metadata.incomplete || sessionJournalLiveness(sessionFile) !== "free") {
		return unoffered(current);
	}
	return (
		matching(current) ??
		registerPersistedGeneration(
			registry,
			{
				...target,
				displayName: id,
				kind: "sub",
				status: "parked",
				session: null,
				activity: metadata.activity,
				createdAt: metadata.createdAt,
				lastActivity: metadata.lastActivity,
				history: { ...metadata.history, rootSessionId: rootId },
				sessionStorage: storage,
				...(metadata.ranElsewhere ? { runsElsewhere: true as const } : {}),
			},
			existing ?? null,
		)
	);
}

/** Keep a transcript's existing scoped key, or choose a free key without replacing another generation. */
function scopedPersistedAgentId(
	registry: AgentRegistryApi,
	ownerId: string,
	fsId: string,
	sessionFile: string,
	storage: SessionStorage,
): string {
	// Reuse identity even if an earlier generation's bare or qualified slot was released.
	for (const ref of registry.list()) {
		if (
			ref.parentId === ownerId &&
			ref.sessionFile === sessionFile &&
			isRefInStorage(ref, storage) &&
			bareAgentId(ref.id, ownerId) === fsId
		) {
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

async function registerPersistedSubagentsFromDir(
	registry: AgentRegistryApi,
	dir: string,
	parentId: string | undefined,
	vibeOwned: () => Promise<ReadonlySet<string>>,
	rootSessionId: () => Promise<string | undefined>,
	transcripts: PersistedTranscript[],
	shouldContinue: () => boolean,
	rootSessionFile: string,
	storage: SessionStorage,
	owned: Map<string, string> | undefined,
	// Unscoped roster refreshes retain their existing cross-root supersession behavior.
	scoped: boolean,
	// When the walk last gave the event loop a turn; one for the whole walk,
	// shared through recursion (see {@link ScanYieldClock}).
	clock: ScanYieldClock,
	suppressed?: Map<string, string>,
	onCopiedRef?: (ref: AgentRef) => void,
	liveOwned?: Map<string, LiveOwnedEntry>,
	directorySnapshot?: TranscriptDirectorySnapshot,
): Promise<void> {
	if (!shouldContinue()) return;
	// Transcripts belong to the owning storage, not necessarily the local
	// directory: with `session.storage: sql` they are rows, while local
	// artifacts are sidecars. Name order makes the restored roster deterministic.
	// Listing faults must fail the scan rather than settle an incomplete roster;
	// a failed foreground scan drops its latch so a later call retries.
	directorySnapshot?.observe(dir);
	const names = storage
		.listFilesSync(dir, "*.jsonl")
		.map(file => path.basename(file))
		.filter(name => isSubSessionTranscriptName(name, { includeAdvisors: true }))
		.sort();
	// Nested-repo patch sidecars stay local regardless of transcript storage.
	// Missing local directories are normal for row-backed transcripts; other
	// listing faults must fail the scan rather than hide sidecars.
	// Listed only once this scan registers a transcript from here: an awaited
	// listing is an event-loop turn, and a rescan of a tree whose refs are
	// registered needs none.
	let localEntries: Promise<fs.Dirent[]> | undefined;
	const readLocalEntries = () => (localEntries ??= localDirEntries(dir));
	// Grouped once, when this scan first registers a transcript from here.
	let localPatchNames: Map<string, string[]> | undefined;
	if (!shouldContinue() || (names.length === 0 && !directorySnapshot)) return;
	// A snapshot needs this listing even without transcripts here: a transcript
	// symlink, which the file listing skips, can gain its target unseen.
	const dirs = storage.listDirsSync(dir, directorySnapshot);
	if (names.length === 0) return;
	const childDirectories = new Set(dirs);
	// Only real child directories from this listing may be traversed: transcript
	// stems such as "." and "..", or symlinks, must not revisit ancestors.
	// Child directories retain their on-disk stems, not qualified registry keys.
	const registerChildrenOf = async (fsId: string, id = fsId): Promise<void> => {
		if (!childDirectories.has(fsId)) return;
		await registerPersistedSubagentsFromDir(
			registry,
			path.join(dir, fsId),
			id,
			vibeOwned,
			rootSessionId,
			transcripts,
			shouldContinue,
			rootSessionFile,
			storage,
			owned,
			scoped,
			clock,
			suppressed,
			onCopiedRef,
			liveOwned,
			directorySnapshot,
		);
	};
	const recordExistingTranscript = async (ref: AgentRef, sessionFile: string): Promise<void> => {
		// Latched before the root id read below: the caller decided on the
		// liveness of the journal it has just read, and a session can claim the
		// journal while that read awaits.
		owned?.set(ref.id, sessionFile);
		transcripts.push({
			id: ref.id,
			sessionFile,
			createdAt: ref.createdAt,
			lastActivity: ref.lastActivity,
		});
		// A fork that copied this tree moved the ref onto its own id; its transcript still names this root.
		const rootId = await rootSessionId();
		if (!shouldContinue()) return;
		if (rootId !== undefined && ref.history?.rootSessionId !== rootId) {
			registry.setHistory(ref.id, { rootSessionId: rootId }, sessionFile);
		}
	};
	// A held journal is not a parked transcript. Callers that offer a free journal must recheck liveness
	// synchronously after awaiting this helper, because another task can claim it during that await.
	const takeLiveJournal = async (
		entryName: string,
		sessionFile: string,
		liveness: SessionJournalLiveness,
	): Promise<boolean> => {
		if (liveness === "free") return false;
		const id = persistedPeerJournalId(entryName);
		if (id === undefined) return true;
		const live = findAttachedJournalRef(registry, sessionFile, liveness);
		if (live?.sessionFile) {
			noteSuppressedTranscript(id, sessionFile, "free");
			suppressed?.delete(id);
			// A run here ends with a writer release here, and a subagent
			// worker's with the release it reports to this thread; either moves
			// the writer generation a missed lookup waits on, so the latch can
			// answer its end as old.
			liveOwned?.set(id, { runner: live.id, sessionFile, elsewhere: liveness === "elsewhere" });
			if (live.id === id && live.sessionFile === sessionFile) {
				await recordExistingTranscript(live, sessionFile);
			} else {
				if (live.id !== id) {
					const phantom = registry.get(id);
					if (
						phantom &&
						!phantom.session &&
						phantom.sessionFile &&
						isSameJournalFile(phantom.sessionFile, sessionFile)
					) {
						registry.unregister(id, phantom);
					}
					registry.bindLiveName(id, live.id, live.sessionFile);
				}
				owned?.set(id, live.sessionFile);
			}
		} else if (liveness === "here") {
			// An opening revive or a disposing park already owns this transition.
			logger.debug("Roster scan skipped a journal this process is opening", { id, sessionFile });
		} else {
			noteSuppressedTranscript(id, sessionFile, liveness);
			suppressed?.set(id, sessionFile);
			// Preserve fork/rewind copy reporting without offering the copy as
			// another agent. Only matching header ids prove it is this ref's copy.
			const existing = registry.get(id);
			if (
				onCopiedRef &&
				existing?.kind === "sub" &&
				existing.sessionFile &&
				isRefInStorage(existing, storage) &&
				!isSameJournalFile(existing.sessionFile, sessionFile) &&
				existing.status !== "parked"
			) {
				const [sourceId, copiedId] = await Promise.all([
					readSessionHeaderId(existing.sessionFile, storage),
					readSessionHeaderId(sessionFile, storage),
				]);
				if (!shouldContinue()) return true;
				if (sourceId !== undefined && sourceId === copiedId && registry.get(id) === existing) onCopiedRef(existing);
			}
		}
		await registerChildrenOf(id);
		return true;
	};
	for (const name of names) {
		if (!shouldContinue()) return;
		if (performance.now() - clock.lastYield >= SCAN_YIELD_MS) {
			await Bun.sleep(0);
			clock.lastYield = performance.now();
		}
		if (!shouldContinue()) return;
		const sessionFile = path.join(dir, name);
		const entryLiveness = sessionJournalLiveness(sessionFile);
		if (entryLiveness !== "free") {
			await takeLiveJournal(name, sessionFile, entryLiveness);
			continue;
		}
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
			if (!existing || existing.sessionFile !== sessionFile || !isRefInStorage(existing, storage)) {
				const [metadata, rootId] = await Promise.all([
					readPersistedAgentMetadata(sessionFile, [], storage),
					rootSessionId(),
				]);
				clock.lastYield = performance.now();
				if (!shouldContinue()) return;
				// The metadata read yields, and a session can take this journal
				// while it does: register on a free answer with nothing awaited
				// in between, as for a subagent transcript below.
				const advisorLiveness = sessionJournalLiveness(sessionFile);
				if (advisorLiveness !== "free") {
					await takeLiveJournal(name, sessionFile, advisorLiveness);
					continue;
				}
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
		noteSuppressedTranscript(fsId, sessionFile, "free");
		const existingBare = registry.get(fsId);
		// The Vibe children are read from the root transcript, which in a long
		// session holds over 100 MB; a nested (dotted) id is never one of them.
		const registered = existingBare?.sessionFile === sessionFile && isRefInStorage(existingBare, storage);
		const vibeLookup = !registered && isVibeChildIdForm(fsId);
		if (vibeLookup) {
			// Not a turn of the loop when the scan's memo already holds the ids.
			const vibeIds = await vibeOwned();
			if (vibeIds.has(fsId)) continue;
		}
		const ownerId = parentId ?? MAIN_AGENT_ID;
		let id = scoped ? scopedPersistedAgentId(registry, ownerId, fsId, sessionFile, storage) : fsId;
		const existing = scoped ? registry.get(id) : existingBare;
		const sameStorage = existing !== undefined && isRefInStorage(existing, storage);
		// The vibe lookup yields: a session can take the journal while it
		// does. Both branches below speak for this transcript from here on —
		// one latches the ref it finds, the other goes on to register a new
		// one — so ask again here, and decide on a free answer before anything
		// else can run.
		const liveness = sessionJournalLiveness(sessionFile);
		if (liveness !== "free") {
			await takeLiveJournal(name, sessionFile, liveness);
			continue;
		}
		const replaceable = replaceableParkedRef(existing, rootSessionFile, storage);
		if (existing && !replaceable) {
			// A fork or rewind can copy a running, idle or killed transcript without
			// detaching its source ref (a killed one revived after the copy runs again
			// from its source). The copy keeps the source transcript's header id; a
			// separately created same-id agent does not. Report only proven copies,
			// and never replace the live owner.
			if (
				sameStorage &&
				existing.kind === "sub" &&
				existing.sessionFile !== null &&
				!isSameJournalFile(existing.sessionFile, sessionFile) &&
				existing.status !== "parked"
			) {
				const [sourceHeaderId, copiedHeaderId] = await Promise.all([
					readSessionHeaderId(existing.sessionFile, storage),
					readSessionHeaderId(sessionFile, storage),
				]);
				clock.lastYield = performance.now();
				if (!shouldContinue()) return;
				if (sourceHeaderId !== undefined && sourceHeaderId === copiedHeaderId && registry.get(id) === existing) {
					onCopiedRef?.(existing);
				}
			}
			if (sameStorage && existing.sessionFile === sessionFile) {
				await recordExistingTranscript(existing, sessionFile);
			}
		} else {
			const expected = existing ?? null;
			// Probed only here, for a transcript this scan may register: the probe
			// is an awaited filesystem call, and a registered ref needs no answer from it.
			const tombstoned = await transcriptTombstoned(sessionFile, storage);
			if (!shouldContinue()) return;
			const [metadata, rootId] = await Promise.all([
				readPersistedAgentMetadata(
					sessionFile,
					nestedPatchFiles(dir, fsId, (localPatchNames ??= nestedPatchNamesByStem(await readLocalEntries()))),
					storage,
				),
				rootSessionId(),
			]);
			clock.lastYield = performance.now();
			if (!shouldContinue()) return;
			if (await takeLiveJournal(name, sessionFile, sessionJournalLiveness(sessionFile))) continue;
			if (!shouldContinue()) return;
			// A resume can claim the journal before its session is registered; use a fresh answer without an await.
			const registerLiveness = sessionJournalLiveness(sessionFile);
			if (registerLiveness !== "free") {
				await takeLiveJournal(name, sessionFile, registerLiveness);
				continue;
			}
			// A spawn may claim the id while metadata is read: never replace it.
			const current = registry.get(id);
			// A scan or spawn can claim any candidate while metadata is read.
			// Resolve again before attributing descendants to that candidate.
			if (scoped && expected === null && current !== undefined && current.sessionFile !== sessionFile) {
				id = scopedPersistedAgentId(registry, ownerId, fsId, sessionFile, storage);
			}
			// SessionManager.open writes title+session before createAgentSession
			// claims the id. Parking that stub makes the spawn's expectedAgentRef:null
			// CAS fail with "already owned by another session generation".
			if (!metadata.incomplete || tombstoned) {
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
				const ref = registerPersistedGeneration(registry, input, expected);
				if (ref) {
					owned?.set(id, sessionFile);
					transcripts.push({
						id,
						sessionFile,
						createdAt: ref.createdAt,
						lastActivity: ref.lastActivity,
					});
				}
			}
		}
		await registerChildrenOf(fsId, id);
	}
}
