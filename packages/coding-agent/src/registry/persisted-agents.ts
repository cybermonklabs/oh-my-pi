import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { type EntryPatchContent, entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { ADVISOR_TRANSCRIPT_FILENAME, isAdvisorTranscriptName } from "../advisor/transcript-recorder";
import { resolveExplicitModelRole } from "../config/model-resolver";
import { assistantTurnContent } from "../session/entry-patches";
import { assistantTurnProducedOutput } from "../session/messages";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE } from "../session/session-entries";
import { readSessionHeaderId, visitEntriesFromFileStream } from "../session/session-loader";
import {
	defaultSessionStorage,
	FileSessionStorage,
	isSameJournalFile,
	localSessionWriterChanges,
	retryRacedRead,
	type SessionJournalLiveness,
	sessionJournalLiveness,
	SessionReadConflictError,
	sessionWriterClaimGeneration,
	SessionWriterChanges,
	type SessionStorage,
	type SessionStorageStat,
	type TranscriptDirectorySnapshot,
	transcriptStorageKey,
} from "../session/session-storage";
import { loadBundledAgents } from "../task/agents";
import { isReadOnlyAgent } from "../task/read-only-policy";
import { isVibeChildIdForm, persistedVibeChildIds } from "../vibe/lifecycle";
import {
	type AgentHistorySummary,
	type AgentMetricsSummary,
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	collectAgentFamily,
	MAIN_AGENT_ID,
	qualifyPersistedAgentId,
	onRefReopened,
	type RegisterInput,
	refSessionStorage,
} from "./agent-registry";
import { getAgentTombstonePath } from "./agent-tombstone";
import { metadataPrefixChunks, metadataWindowChunks } from "./persisted-agent-prefix";

/** Maximum prefix entries inspected for task metadata. */
const MAX_METADATA_LINES = 64;
/** Longest a roster scan runs between two yields to the event loop: one frame. */
const SCAN_YIELD_MS = 16;
/**
 * A background re-scan starts once no roster call has come for this long
 * ({@link refreshHold}): a burst of subagent starts and ends then shares one
 * re-scan, and its calls do not share the event loop with one.
 */
const REFRESH_QUIET_MS = 100;
/** A background re-scan never waits longer than this after the call that started it. */
const REFRESH_HOLD_MAX_MS = 1_000;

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
/**
 * Largest transcript in a key-indexed store that a roster scan reads before it
 * registers it. `SessionManager.open` writes a title and a session line before
 * the agent's own records, and a transcript holding only those is not offered
 * ({@link PersistedAgentMetadata.incomplete}); those two lines stay under this
 * even with long paths. A larger transcript is registered from the store's
 * index, and its other metadata is read later ({@link deferPersistedMetadata}).
 */
const HEADER_ONLY_MAX_BYTES = 16 * 1024;
/**
 * Upper bound on records scanned to compute an advisor transcript's Hub metrics.
 * Well above any healthy advisor file (post issue #9553 the file grows O(new
 * content)); it exists only so a legacy multi-GB transcript can't stall the
 * render thread when the Hub roster is built.
 */
const MAX_ADVISOR_HISTORY_LINES = 200_000;

/** Where the live agent loop that holds a transcript's journal runs. */
export type LiveJournalHolder = Exclude<SessionJournalLiveness, "free">;

/**
 * Why a transcript whose journal a live session holds is not revivable here,
 * and what to do with it instead. A journal running in another process cannot
 * be reached locally at all; one running here under a different file is a copy
 * carrying the live session's id, which a second loop must not take; and the
 * journal of a session this process is still opening is nobody's to revive
 * until that session attaches.
 */
export function liveJournalRefusal(id: string, sessionFile: string, holder: LiveJournalHolder): string {
	switch (holder) {
		case "elsewhere":
			return `Agent "${id}" is the transcript of a session another omp process is running, so it cannot be revived here. Reach it in that process, or read history://${id}.`;
		case "copy":
			return `Agent "${id}" is a copy of the transcript this session is running and carries its session id, so reviving it here would run a second agent loop on that session. Open it in its own process (\`omp --resume ${sessionFile}\`), or read history://${id}.`;
		case "here":
			return `Agent "${id}" is the transcript of a session this process is opening right now; it is not revivable while that session takes it. Retry in a moment, or read history://${id}.`;
	}
}

/**
 * Transcripts the scan refused to offer as revivable, by the id a sender would
 * address them with. Without them a name the roster deliberately left out
 * reads as a name that never existed, and the sender is told to consult a
 * roster that will never list it. Bounded, and re-checked on read, so an entry
 * whose session has since exited disappears instead of lying.
 */
const suppressedTranscripts = new Map<string, { sessionFile: string; holder: LiveJournalHolder }>();

/** How many refusals are remembered; a tree with more live transcripts forgets the least recently met. */
const MAX_SUPPRESSED_TRANSCRIPTS = 256;

function noteSuppressedTranscript(id: string, sessionFile: string, holder: LiveJournalHolder): void {
	// Re-inserted so the bound below drops the least recently met entry.
	suppressedTranscripts.delete(id);
	suppressedTranscripts.set(id, { sessionFile, holder });
	for (const oldest of suppressedTranscripts.keys()) {
		if (suppressedTranscripts.size <= MAX_SUPPRESSED_TRANSCRIPTS) break;
		suppressedTranscripts.delete(oldest);
	}
}

/**
 * What to tell someone who addressed `id` and found no agent, when the last
 * roster scan met its transcript and refused to offer it as revivable.
 * Undefined when no scan refused that name, and when the session holding its
 * journal has since exited — the transcript is revivable again then, and the
 * next scan registers it.
 */
export function suppressedTranscriptNote(id: string): string | undefined {
	const refusal = suppressedTranscripts.get(id);
	if (!refusal) return undefined;
	if (sessionJournalLiveness(refusal.sessionFile) === "free") {
		suppressedTranscripts.delete(id);
		return undefined;
	}
	return liveJournalRefusal(id, refusal.sessionFile, refusal.holder);
}

interface PersistedAgentMetadata {
	activity?: string;
	createdAt?: number;
	lastActivity?: number;
	history?: AgentHistorySummary;
	/** True when the file is only a SessionManager header (no session_init, no messages). */
	incomplete?: boolean;
	/**
	 * True when the row comes from the store's index alone: the transcript was
	 * not read, so its task, its start time and its agent and model are still to
	 * read ({@link deferPersistedMetadata}).
	 */
	deferred?: boolean;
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
 * Size, mtime and (on a file backend) birth time of a transcript, read from
 * the storage that holds it. A vanished transcript reads as `undefined`, as
 * before; a real storage fault propagates so the scan fails and a later call scans again.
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
	/** The turn's stop reason, which with its content decides {@link served}. */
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
		contextTokens: finiteNumber(usage.totalTokens) || undefined,
		resolvedModel: provider && model ? `${provider}/${model}` : undefined,
		stopReason: message.stopReason,
		served: false,
	};
	setAssistantContent(metrics, message.content);
	return metrics;
}

/**
 * Set the tool count and the output verdict of `metrics` from `content`: the
 * turn's content as its line holds it, or as an `entry_patch` record set it.
 */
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

/**
 * A transcript read failure the roster must not swallow: a storage fault
 * ({@link isFilesystemError}), or a read full rewrites raced on every pass
 * {@link retryRacedRead} made. The roster scan's metadata reads throw it, so
 * the scan fails and a later scan reads again; the history
 * hydration logs a raced read and goes on with the other subagents.
 */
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
	// The content an `entry_patch` record set on a turn read after it, by the turn's id; the later record wins.
	const contentBeforeTurn = new Map<string, EntryPatchContent>();
	const usageOrigins = new Set<string>();
	// Raw-record copy of `sessionEntryLeafId`/`resolveSessionLeafId` (session-entries.ts); keep them in sync.
	let leafId: string | undefined;
	let selfSelectedLeafId: string | undefined;
	let leafTimestamp: number | undefined;
	let directCost = 0;
	// Direct cost mirrors lifetime SessionManager usage, a copied call counted once; legacy metrics below stay leaf-scoped.
	try {
		// A full rewrite between two chunks fails the read: read it again from its start.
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
						// A record that sets a turn's content sets its tool calls, and whether it produced output.
						for (const patch of entryPatchesOf(record) ?? []) {
							const content = assistantTurnContent(patch);
							if (content === undefined) continue;
							const assistant = assistantById.get(patch.entryId);
							if (assistant) setAssistantContent(assistant, content);
							// A record may come before the turn it names.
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
		// Malformed and truncated records are skipped in-band; a vanished file
		// (ENOENT) degrades to empty history. Any other filesystem fault is
		// transient and surfaces to the caller instead of masquerading as a
		// transcript with no history, as does a read raced past its retries.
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
			if (
				modelChange.role &&
				modelChange.role !== EPHEMERAL_MODEL_CHANGE_ROLE &&
				modelChange.role !== PREWALK_MODEL_CHANGE_ROLE
			) {
				modelRole ??= modelChange.role;
			}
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
 * Directory entries beside a session's transcripts, for the sidecars that are
 * local files whatever the session storage (kill tombstones, isolation-run
 * patches). A directory that does not exist — the ordinary case for a session
 * whose transcripts are rows and which wrote no artifact — lists as empty;
 * any other fault propagates so the scan fails and a later call scans
 * again.
 */
async function localDirEntries(dir: string): Promise<fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
}

function peerJournalId(name: string): string | undefined {
	if (
		path.basename(name) !== name ||
		!name.endsWith(".jsonl") ||
		name.includes(".bak") ||
		isAdvisorTranscriptName(name)
	) {
		return undefined;
	}
	return name.slice(0, -".jsonl".length);
}

export function samePersistedPeer(
	firstId: string,
	secondId: string,
	firstJournal: string | null,
	secondJournal: string | null,
): boolean {
	return (
		firstId === secondId ||
		(firstJournal !== null && secondJournal !== null && isSameJournalFile(firstJournal, secondJournal))
	);
}

async function namedJournalEntries(root: string, name: string): Promise<string[]> {
	const candidates: string[] = [];
	const directories = [root];
	while (directories.length > 0) {
		const dir = directories.pop()!;
		const entries = await localDirEntries(dir);
		const stems = new Set<string>();
		for (const entry of entries) {
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const stem = peerJournalId(entry.name);
			if (stem === undefined) continue;
			stems.add(stem);
			if (stem === name) candidates.push(path.join(dir, entry.name));
		}
		// The roster follows directories belonging to an actual child journal.
		for (const entry of entries) {
			if (entry.isDirectory() && stems.has(entry.name)) directories.push(path.join(dir, entry.name));
		}
	}
	return candidates;
}

export type PersistedJournalAliasMatch = (journal: string) => Promise<boolean>;

async function localArtifactRoot(hint: string): Promise<string> {
	let journal = path.resolve(hint);
	for (;;) {
		const parent = path.resolve(`${path.dirname(journal)}.jsonl`);
		if (parent === journal) break;
		try {
			if (!(await fs.promises.stat(parent)).isFile()) break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") break;
			throw error;
		}
		journal = parent;
	}
	return journal.slice(0, -".jsonl".length);
}

/** Probe possible aliases without waiting for roster discovery to bind the name. */
export function persistedJournalAliasMatcher(
	hint: string,
	name: string,
	lookupRoot?: () => Promise<string | undefined>,
): PersistedJournalAliasMatch | undefined {
	const filename = `${name}.jsonl`;
	if (!hint.endsWith(".jsonl") || peerJournalId(filename) !== name) return undefined;
	let root: Promise<string> | undefined;
	let candidates: Promise<string[]> | undefined;
	return async journal => {
		const file = path.resolve(journal);
		const sameName = path.basename(file) === filename;
		const onDisk = fs.existsSync(file);
		if (!sameName && !onDisk) return false;
		// Roster discovery cannot bind a different-name copy of a locally held journal to its live writer.
		if (lookupRoot && !sameName && sessionJournalLiveness(file) === "copy") return false;
		// Indexed roots can still contain materialized journals with physical aliases.
		root ??= lookupRoot
			? lookupRoot().then(stored =>
					stored ? path.resolve(stored).slice(0, -".jsonl".length) : localArtifactRoot(hint),
				)
			: localArtifactRoot(hint);
		const artifactRoot = await root;
		if (sameName && file.startsWith(`${artifactRoot}${path.sep}`)) return true;
		if (!onDisk) return false;
		if (isSameJournalFile(path.join(artifactRoot, filename), file)) return true;
		candidates ??= namedJournalEntries(artifactRoot, name);
		return (await candidates).some(entry => isSameJournalFile(entry, file));
	};
}

/**
 * The few records a roster row needs: a subagent's first `session_init`,
 * which normally precedes its conversation, or an advisor's header (its
 * recorder writes no `session_init`). A key-indexed store has no stream to
 * open, so its prefix comes from a bounded query and reaches the parser one
 * record at a time, and past a subagent transcript's first MiB it is read on
 * a window at a time where the store reads windows (`readTextFrom`).
 */
async function readPersistedAgentMetadata(
	sessionFile: string,
	nestedPatchPaths: readonly string[] = [],
	storage: SessionStorage = defaultSessionStorage(),
): Promise<PersistedAgentMetadata> {
	// Read before the transcript, so a storage fault (EACCES/EMFILE/EIO, or an
	// unreachable session database) fails the scan and a later call scans
	// again. A vanished transcript stays the tolerated race — one listed by
	// the scan can be deleted before its metadata is read — and degrades to an
	// incomplete record.
	const stat = transcriptStat(sessionFile, storage);
	const sidecars = transcriptSidecars(sessionFile, nestedPatchPaths);
	let createdAt: number | undefined;
	let activity: string | undefined;
	let history: AgentHistorySummary = {};
	let hasSessionInit = false;
	let hasConversation = false;
	let records = 0;
	// The advisor recorder writes a header and messages, never a `session_init`
	// or a `model_change`, so an advisor row takes only the header's timestamp.
	const advisor = isAdvisorTranscriptName(path.basename(sessionFile));
	// A full rewrite between two chunks fails the read: read it again from its start.
	const scan = (chunks?: () => AsyncIterable<Uint8Array>) =>
		retryRacedRead(() => {
			createdAt = undefined;
			activity = undefined;
			history = {};
			hasSessionInit = false;
			hasConversation = false;
			records = 0;
			return visitEntriesFromFileStream(
				sessionFile,
				entry => {
					records++;
					const record = recordOf(entry);
					if (!record) return;
					if (record.type === "session") {
						createdAt ??= timestampOf(record.timestamp);
						if (advisor) return false;
						return;
					}
					if (record.type === "model_change") {
						if (typeof record.model === "string") history.resolvedModel = record.model;
						if (
							typeof record.role === "string" &&
							record.role !== EPHEMERAL_MODEL_CHANGE_ROLE &&
							record.role !== PREWALK_MODEL_CHANGE_ROLE
						) {
							history.modelRole = record.role;
						}
						if (typeof record.resolvedModelIsFallback === "boolean") {
							history.resolvedModelIsFallback = record.resolvedModelIsFallback;
						}
						return;
					}
					if (record.type === "message" || record.type === "custom_message") {
						hasConversation = true;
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
							typeof record.modelRole === "string"
								? record.modelRole
								: (history.modelRole ?? inferred.modelRole),
						resolvedModel:
							typeof record.resolvedModel === "string" ? record.resolvedModel : history.resolvedModel,
						readOnly: typeof record.readOnly === "boolean" ? record.readOnly : inferred.readOnly,
					};
					return false;
				},
				{
					maxRecords: MAX_METADATA_LINES,
					storage,
					chunks: chunks?.(),
				},
			);
		});
	try {
		if (storage instanceof FileSessionStorage) {
			await scan();
		} else {
			await scan(() => metadataPrefixChunks(storage, sessionFile, METADATA_FIRST_READ_BYTES));
			if (!advisor && !hasSessionInit && (stat?.size ?? 0) > METADATA_FIRST_READ_BYTES) {
				await scan(() => metadataPrefixChunks(storage, sessionFile, MAX_METADATA_PREFIX_BYTES));
			}
			// A record of more than a MiB can come before the init (a large tool
			// output, a seance fork's copied conversation). Read on a window at a
			// time: `readText` would hold the whole transcript. A scan that already
			// visited the record cap would only end where it did.
			if (!advisor && !hasSessionInit && records < MAX_METADATA_LINES) {
				const windows = storage.readTextFrom
					? () => metadataWindowChunks(storage, sessionFile, MAX_METADATA_PREFIX_BYTES)
					: undefined;
				// A transcript rewritten between two windows is read again from its start.
				await scan(windows);
			}
		}
	} catch (error) {
		// Malformed and truncated records are skipped in-band by the stream
		// visitor, so the only errors reaching this catch are storage faults
		// and reads raced past their retries. ENOENT races degrade to an
		// incomplete record; transient faults (EACCES/EMFILE/EIO) and raced
		// reads surface so the scan fails and a later call scans again.
		// A readable transcript with a malformed metadata prefix still yields
		// what it can.
		if (isReadFailure(error)) throw error;
	}
	return {
		activity,
		// A key-indexed store records no birth time, so a transcript there
		// dates itself by its own header timestamp.
		createdAt: createdAt ?? stat?.birthtimeMs,
		lastActivity: stat?.mtimeMs,
		incomplete: !hasSessionInit && !hasConversation,
		history: { ...history, ...(await sidecars) },
	};
}

/**
 * The output, patch and nested-repo patch files beside a transcript, as a
 * roster row names them. They are local files whatever the session storage.
 */
async function transcriptSidecars(
	sessionFile: string,
	nestedPatchPaths: readonly string[],
): Promise<AgentHistorySummary> {
	const artifactBase = sessionFile.slice(0, -".jsonl".length);
	const outputPath = `${artifactBase}.md`;
	const patchPath = `${artifactBase}.patch`;
	const [hasOutput, hasPatch] = await Promise.all([Bun.file(outputPath).exists(), Bun.file(patchPath).exists()]);
	return {
		...(hasOutput ? { outputPath } : {}),
		...(hasPatch ? { patchPath } : {}),
		...(nestedPatchPaths.length > 0 ? { nestedPatchPaths: [...nestedPatchPaths] } : {}),
	};
}

/**
 * The metadata a roster scan registers a subagent transcript with. A
 * key-indexed store pays a round trip for each transcript it reads, and a
 * first scan that read thousands of them one at a time held every lookup that
 * waited for it for many minutes. So a transcript there that is larger than a
 * header ({@link HEADER_ONLY_MAX_BYTES}) is registered from what the store's
 * index and the local sidecars say, and its task, its start time and its agent
 * and model are read later ({@link deferPersistedMetadata}). Until then the row
 * dates itself by the store's write time. A transcript the deferred read found
 * holding no record of its own is read before a later scan offers it, as a
 * short one is ({@link incompleteTranscripts}).
 */
async function rosterMetadata(
	sessionFile: string,
	nestedPatchPaths: readonly string[],
	storage: SessionStorage,
	canDefer: boolean,
): Promise<PersistedAgentMetadata> {
	if (!canDefer || storage instanceof FileSessionStorage) {
		return readPersistedAgentMetadata(sessionFile, nestedPatchPaths, storage);
	}
	const stat = transcriptStat(sessionFile, storage);
	if (
		!stat ||
		stat.size <= HEADER_ONLY_MAX_BYTES ||
		incompleteTranscripts.get(transcriptStorageKey(storage))?.get(sessionFile) === `${stat.size}:${stat.mtimeMs}`
	) {
		return readPersistedAgentMetadata(sessionFile, nestedPatchPaths, storage);
	}
	return {
		createdAt: stat.birthtimeMs ?? stat.mtimeMs,
		lastActivity: stat.mtimeMs,
		history: await transcriptSidecars(sessionFile, nestedPatchPaths),
		deferred: true,
	};
}

/** What the deferred metadata read of a parked ref needs ({@link deferPersistedMetadata}). */
interface DeferredMetadata {
	registry: AgentRegistry;
	storage: SessionStorage;
	sessionFile: string;
	nestedPatchPaths: readonly string[];
	/**
	 * The ref's {@link AgentRegistry.attachCount} when the scan registered it. A session that ran it since,
	 * even one detached again, wrote what is newer than its transcript's task and identity: only the start
	 * time is left to read then.
	 */
	attaches: number;
	/**
	 * The start time the scan gave the ref from the store's write time. A session that ran the ref keeps it,
	 * so the read still replaces it with the transcript's own start while the ref still has it.
	 */
	indexCreatedAt: number;
	/**
	 * Moved here from the killed generation this ref reopens ({@link AgentRegistry.reopen}), which copied that
	 * start time: only the start time is left to read, as for a ref a session ran.
	 */
	reopened: boolean;
	/** The read once it started: one read per ref at a time, whoever asks for it. */
	loading?: Promise<void>;
	/** Reads of it that failed; the background reader tries it again until {@link MAX_DEFERRED_READS}. */
	failures: number;
}

/**
 * Reads the background reader makes of one transcript's metadata. A read that
 * failed (a storage fault, or rewrites raced every retry of it) is tried again
 * after the rest of the queue, as a failed eager scan was tried again by the
 * next roster call; past this, only a caller that needs it asks again
 * ({@link loadPersistedAgentMetadata}).
 */
const MAX_DEFERRED_READS = 3;

/** Refs a roster scan registered from a store's index, whose metadata is still to read. */
const deferredMetadata = new WeakMap<AgentRef, DeferredMetadata>();
/** The refs of {@link deferredMetadata} in the order scans met them, for the background reader. */
const deferredQueue: AgentRef[] = [];
/**
 * The background reader of {@link deferredQueue} while it runs. There is one,
 * and it reads one transcript at a time, so it takes one store connection.
 */
let deferredReader: Promise<void> | undefined;

/**
 * Transcripts a deferred read found holding only a header, by store
 * ({@link transcriptStorageKey}: two stores can hold the same path) and path,
 * with the size and write time they had then: a later scan of that store reads
 * one before it offers it while both stay the same, as it reads a short one.
 * So it is offered again once it holds a record, also one another process
 * wrote after the read, which this store's index may not show yet. Bounded per
 * store: past the bound the least recently found is forgotten, and a scan that
 * meets it again offers it until its read.
 */
const incompleteTranscripts = new WeakMap<object, Map<string, string>>();
const MAX_INCOMPLETE_TRANSCRIPTS = 1024;

function noteIncompleteTranscript(storage: SessionStorage, sessionFile: string, stamp: string): void {
	const key = transcriptStorageKey(storage);
	let found = incompleteTranscripts.get(key);
	if (!found) {
		found = new Map();
		incompleteTranscripts.set(key, found);
	}
	found.delete(sessionFile);
	found.set(sessionFile, stamp);
	for (const oldest of found.keys()) {
		if (found.size <= MAX_INCOMPLETE_TRANSCRIPTS) break;
		found.delete(oldest);
	}
}

/** Queue the metadata read {@link rosterMetadata} deferred for `ref`, for the background reader. */
function deferPersistedMetadata(
	ref: AgentRef,
	entry: Omit<DeferredMetadata, "failures" | "attaches" | "indexCreatedAt" | "reopened">,
): void {
	deferredMetadata.set(ref, {
		...entry,
		attaches: entry.registry.attachCount(ref),
		indexCreatedAt: ref.createdAt,
		reopened: false,
		failures: 0,
	});
	deferredQueue.push(ref);
	startDeferredReader();
}

// A killed row reopened before its deferred read copies the start time the scan took from the store's
// write time: the read moves to the reopened generation and puts its transcript's start on it.
onRefReopened((killed, reopened) => {
	const entry = deferredMetadata.get(killed);
	if (!entry || reopened.sessionFile !== entry.sessionFile) return;
	deferredMetadata.delete(killed);
	deferredMetadata.set(reopened, { ...entry, reopened: true, loading: undefined, failures: 0 });
	deferredQueue.push(reopened);
	startDeferredReader();
});

function startDeferredReader(): void {
	if (deferredReader) return;
	deferredReader = (async () => {
		for (let ref = deferredQueue.shift(); ref; ref = deferredQueue.shift()) {
			await loadPersistedAgentMetadata(ref);
			const entry = deferredMetadata.get(ref);
			if (entry && !entry.loading && entry.failures < MAX_DEFERRED_READS) deferredQueue.push(ref);
		}
	})().finally(() => {
		deferredReader = undefined;
		if (deferredQueue.length > 0) startDeferredReader();
	});
}

/**
 * Read now the metadata a roster scan deferred for `ref` ({@link rosterMetadata}),
 * and put it on the ref while it is still the detached generation the scan
 * registered. Resolves at once for a ref with nothing deferred. One read per
 * ref at a time, whoever asks; the background reader asks for each in turn.
 * A read that fails leaves the row as the store's index gave it, and a later
 * call reads again.
 */
export function loadPersistedAgentMetadata(ref: AgentRef): Promise<void> {
	const entry = deferredMetadata.get(ref);
	if (!entry) return Promise.resolve();
	entry.loading ??= readDeferredMetadata(ref, entry).then(done => {
		entry.loading = undefined;
		if (done) deferredMetadata.delete(ref);
		else entry.failures++;
	});
	return entry.loading;
}

/** Waits until the background reader has read the metadata of every row a scan deferred. For tests. */
export async function waitForPersistedMetadataForTests(): Promise<void> {
	while (deferredReader) await deferredReader;
}

/** Whether the deferred read of `ref` is done: read, or no longer `ref`'s to make. False when it failed. */
async function readDeferredMetadata(ref: AgentRef, entry: DeferredMetadata): Promise<boolean> {
	const { registry, storage, sessionFile } = entry;
	// Still this id's ref, on the transcript the scan registered: a ref revived on another transcript,
	// replaced or released since has its session or its successor to say what is true.
	const current = () => registry.get(ref.id) === ref && ref.sessionFile === sessionFile;
	// The generation the scan registered, and no session has run it since.
	const untouched = () =>
		!entry.reopened && current() && ref.session === null && registry.attachCount(ref) === entry.attaches;
	// A session ran it, or it reopens a killed generation, and it still dates itself by the store's write time.
	const startOnly = () => current() && !untouched() && ref.createdAt === entry.indexCreatedAt;
	if (!untouched() && !startOnly()) return true;
	let metadata: PersistedAgentMetadata;
	let stamp: string | undefined;
	try {
		stamp = transcriptStamp(sessionFile, storage);
		metadata = await readPersistedAgentMetadata(sessionFile, entry.nestedPatchPaths, storage);
	} catch (error) {
		logger.warn("Persisted subagent metadata read failed; its roster row keeps what the store's index gave", {
			sessionFile,
			error: rosterScanError(error),
		});
		return false;
	}
	if (!untouched()) {
		if (startOnly() && metadata.createdAt !== undefined) {
			registry.setPersistedStart(ref, entry.indexCreatedAt, metadata.createdAt);
		}
		return true;
	}
	// Only a header after all: not a transcript to offer, as an eager scan finds. A killed one stays listed.
	if (metadata.incomplete) {
		if (ref.status !== "parked") return true;
		// Another process can have written it since the read: judge by its row as the store has it now.
		try {
			await storage.refresh?.({ paths: [sessionFile] });
		} catch (error) {
			logger.warn("Persisted subagent row refresh failed; its roster row stays and is read again", {
				sessionFile,
				error: rosterScanError(error),
			});
			return false;
		}
		// A session ran it or a kill ended it meanwhile: a killed one stays listed.
		if (!untouched() || ref.status !== "parked") return true;
		// Written since the read began: it may hold its records now, so the row stays and is read again.
		if (transcriptStamp(sessionFile, storage) !== stamp) return false;
		if (stamp !== undefined) noteIncompleteTranscript(storage, sessionFile, stamp);
		registry.unregister(ref.id, ref);
		return true;
	}
	registry.setPersistedMetadata(ref, {
		activity: metadata.activity,
		createdAt: metadata.createdAt,
		history: metadata.history,
	});
	return true;
}

/**
 * The Vibe child ids the root transcript's spawn records claim, read from its
 * start on each call. A per-scan memo ({@link registerPersistedSubagents})
 * reads it at most once per scan, and only a scan that meets a transcript with
 * no registered ref and an id that can be a Vibe child reads it at all. A
 * cursor kept across scans cannot tell an appended journal from a rewritten
 * one (a session rewrites its whole journal at times), so none is kept.
 */
async function readPersistedVibeChildIds(
	sessionFile: string,
	shouldContinue: () => boolean,
	storage: SessionStorage,
): Promise<Set<string>> {
	const ids = new Set<string>();
	try {
		// A full rewrite between two chunks fails the read: read it again from its start.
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

/**
 * Upper bound on remembered roster latches. Once the bound is reached, only
 * settled entries are forgotten (oldest first), so an in-flight scan is never
 * evicted and a root whose latch was pruned is simply re-scanned on its next
 * ensure call.
 */
const MAX_PERSISTED_ROSTER_LATCHES = 32;

const kPersistedRosterLatches = Symbol("persistedRosterLatches");

/**
 * Failure-tolerant serialization tail for scan bodies. Distinct roots share one
 * process-global registry, so their scans must not interleave: a child
 * basename present in two roots' trees would otherwise be captured as
 * unregistered by both, and whichever registers last would CAS-skip the other,
 * leaving that root with a settled latch that never saw its own transcript.
 * The tail always stores a settled wrapper, so a failed scan can never poison
 * the queue for the next root.
 */
const kPersistedRosterScanTail = Symbol("persistedRosterScanTail");
/** Background roster re-scans still running, whether or not their latch is still cached. */
const kPersistedRosterRefreshes = Symbol("persistedRosterRefreshes");
/** When the last roster call came (`performance.now()`), for {@link refreshHold}. */
const kPersistedRosterLastCall = Symbol("persistedRosterLastCall");
/** Releases for the background re-scans still held before they start. */
const kPersistedRosterHolds = Symbol("persistedRosterHolds");
/** Roster scan bodies started in this thread, every root's: orders a scan against the calls it answers. */
let rosterScanStarts = 0;
/** Roster scan bodies this registry ended, every root's, failed ones too: a lookup that missed while one ended looks again. */
const kPersistedRosterScanEnds = Symbol("persistedRosterScanEnds");
/**
 * Where a registry's persisted roster lives when another thread keeps it: a
 * subagent worker's proxy of the main thread's registry names the main
 * thread here. Roster calls on such a registry go to that thread, which
 * scans for every thread and holds the only latch, so a worker never walks
 * the tree itself, and its first subagent start answers from the roster the
 * main thread already holds. The owner reads the tree through its own
 * default storage: a worker run is always file-backed.
 */
export const kPersistedRosterOwner = Symbol("persistedRosterOwner");

/** What a lookup on a roster reads before its first look ({@link lookOnceMore}). */
export interface RosterLookupMark {
	/** The roster thread's {@link sessionWriterClaimGeneration}. */
	since: number;
	/** The roster registry's scan ends. */
	scansEnded: number;
}

/** The roster calls a registry's owner thread answers ({@link kPersistedRosterOwner}). */
export interface PersistedRosterOwner {
	ensure(sessionFileHint: string | null, verifyDirectories?: boolean): Promise<string | undefined>;
	lookupMark(): RosterLookupMark;
	lookupWait(scope: RosterWaitScope, mark: RosterLookupMark, waitMs: number): Promise<boolean>;
	settledRevision(rootSessionFile: string, verifyDirectories?: boolean): number | undefined;
	restorePending(rootSessionFile: string, id: string): boolean;
}

interface PersistedRosterLatch {
	/** Settles when the root's roster scan finishes (success or logged failure). */
	pending: Promise<void>;
	/** True once `pending` has settled; only settled latches are evictable. */
	settled: boolean;
	storageKey: object;
	directories?: TranscriptDirectorySnapshot;
	indexedTranscriptsCurrent?: () => boolean;
	/** Whether the scan requested a fresh storage index rather than loading a cached view. */
	refreshedDirectories: boolean;
	/**
	 * Narrowest root-ownership token: every (id → sessionFile) pair this root's
	 * scan restored as a parked ref — registered fresh, replaced from another
	 * root, or confirmed already pointing at this root's own transcript. A
	 * settled latch is reusable only while every recorded ref still matches
	 * registry identity/session; a missing or re-targeted ref means another
	 * root's scan (or a release) moved the id, so this root must be re-scanned.
	 * Rebuilt per scan, the token stays bounded by the root's own transcript
	 * tree — no reverse global map.
	 */
	owned: Map<string, string>;
	/**
	 * The other half of the token: every (id → sessionFile) pair this scan
	 * refused to offer because a live session holds that journal. They are in
	 * no registry, so `owned` cannot speak for them, and a settled latch that
	 * ignored them would keep a sibling pane's transcript out of the roster
	 * for the rest of this process's life — long after that pane exited. One
	 * of them freed makes the latch old, not stale: its holder ended, in
	 * another process or in another thread of this one (a subagent worker
	 * keeps its leases in its own table, so this thread meets them as
	 * `elsewhere`), and nothing here moved the writer generation.
	 */
	suppressed: Map<string, string>;
	/**
	 * The entries of `owned` whose journal the scan met running in this
	 * process ({@link LiveOwnedEntry}). Once the ref that ran one is gone and
	 * no other ref holds the name, the agent here has ended: its writer
	 * release also moves the writer generation, the entry changing makes the
	 * latch old, not stale, and the re-scan that follows offers its
	 * transcript as parked. A lookup that misses the name meanwhile waits for
	 * that re-scan ({@link lookOnceMore}). While that ref
	 * still exists (a session that switched to another journal), or another
	 * ref holds the name, the change is stale as for any other entry.
	 */
	live: Map<string, LiveOwnedEntry>;
	/**
	 * {@link sessionWriterClaimGeneration} when the scan behind this latch
	 * started. A holder in this process that starts or stops writing a journal,
	 * or moves its writer, changes what the scan would decide for it while the
	 * parked ref's id and path stay the same, so `owned` alone cannot see it.
	 * Any such change since makes the latch's roster old: calls still get it
	 * at once, and a re-scan runs in the background ({@link refresh}).
	 */
	claimGeneration: number;
	/** Writer histories already checked for changes in this root. */
	localScopeGeneration: number;
	remoteScopeGeneration: number;
	/**
	 * The {@link rosterScanStarts} count this latch's scan took when its body
	 * started: a roster call that came before then is answered by this scan,
	 * whatever has changed since.
	 */
	scanStart: number;
	/**
	 * The background re-scan a writer change started while this latch keeps
	 * answering, from its hold to its end; the latch it fills replaces this
	 * one when it ends. It resolves to that scan's {@link scanStart} when the
	 * scan succeeded, `undefined` when it failed, so a call that waited for it
	 * knows whether it answers the call even when other roots' calls evicted
	 * this latch meanwhile. One at a time per latch: a writer change while it
	 * is held or runs starts no other.
	 */
	refresh?: Promise<number | undefined>;
	/** Starts {@link refresh} now if it is still held ({@link refreshHold}). */
	releaseRefresh?: () => void;
}

/** An `owned` entry whose journal a roster scan met running in this process. */
interface LiveOwnedEntry {
	/** The id of the ref that ran the journal: the entry's own id, or the one it was bound to. */
	runner: string;
	/** The transcript in this root's tree. */
	sessionFile: string;
}

/** Whether `ref` is this root's own parked ref for `entry`: no session, on the same transcript. */
function isOwnParkedRef(ref: AgentRef, entry: LiveOwnedEntry): boolean {
	return ref.session === null && ref.sessionFile === entry.sessionFile;
}

interface RegistryWithPersistedRosterLatches extends AgentRegistryApi {
	[kPersistedRosterLatches]?: Map<string, PersistedRosterLatch>;
	[kPersistedRosterScanTail]?: Promise<void>;
	[kPersistedRosterRefreshes]?: Set<Promise<unknown>>;
	[kPersistedRosterLastCall]?: number;
	[kPersistedRosterHolds]?: Set<() => void>;
	[kPersistedRosterScanEnds]?: number;
	[kPersistedRosterOwner]?: PersistedRosterOwner;
	[kRemoteWriterChanges]?: SessionWriterChanges;
}

/** Journal writer changes subagent workers reported to this registry ({@link noteRemoteWriterChange}). */
const kRemoteWriterChanges = Symbol("remoteWriterChanges");

/**
 * The writer generation a roster on `registry` is built against: this
 * thread's ({@link sessionWriterClaimGeneration}) plus every change a
 * subagent worker reported. A worker's leases live in its own table, so
 * without its reports this thread would read a worker's new or ended
 * journal as a change to nothing.
 */
function rosterGeneration(registry: AgentRegistryApi): number {
	return (
		sessionWriterClaimGeneration() +
		((registry as RegistryWithPersistedRosterLatches)[kRemoteWriterChanges]?.generation ?? 0)
	);
}

/** Records that a subagent worker started, stopped or moved a journal writer: the roster on `registry` is old. */
export function noteRemoteWriterChange(registry: AgentRegistryApi, before?: string, after?: string): void {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	(taggedRegistry[kRemoteWriterChanges] ??= new SessionWriterChanges()).record(before, after);
}

/**
 * What a settled latch still answers for.
 * - `"stale"`: a parked ref its scan restored no longer matches registry
 *   identity/session. The caller waits for a re-scan that restores this
 *   root's own transcripts. Refs the scan did not restore are not this
 *   root's to police.
 * - `"old"`: only a journal writer here started, stopped or moved since its
 *   scan started, an agent the scan met running here ended and nothing else
 *   took its name, or a journal the scan refused as held is free now. The
 *   latch's roster is the one a latch that ignored those would still answer,
 *   so the caller gets it at once while a re-scan runs; a lookup that misses
 *   a name waits for that re-scan.
 * - `"current"`: nothing changed.
 */
function latchState(
	registry: AgentRegistryApi,
	latch: PersistedRosterLatch,
	writerChanged = rosterGeneration(registry) !== latch.claimGeneration,
): "stale" | "old" | "current" {
	let old = writerChanged;
	for (const [id, sessionFile] of latch.owned) {
		const ref = registry.get(id);
		if (ref && ref.sessionFile === sessionFile) continue;
		const live = latch.live.get(id);
		if (live === undefined) return "stale";
		// The run is over only once its runner is gone; for a run under the
		// entry's own id, the runner may be this root's own parked ref.
		const runner = registry.get(live.runner);
		if (runner !== undefined && !(live.runner === id && isOwnParkedRef(runner, live))) return "stale";
		// Any ref under the name but this root's own parked one (another
		// root's transcript) is stale.
		if (ref !== undefined && !isOwnParkedRef(ref, live)) return "stale";
		old = true;
	}
	return old || refusedJournalFreed(latch) ? "old" : "current";
}

/**
 * A settled revision can justify a known fallback without waiting on writers in
 * other trees. Unknown changes, changes within this root, and invalidated refs
 * still require discovery. This does not change the wait for a genuine miss.
 * On success the latch advances its checked-writer marks past those unrelated changes.
 */
export function settledRosterRevision(
	registry: AgentRegistryApi,
	rootSessionFile: string,
	verifyStorage?: SessionStorage,
): number | undefined {
	const tagged = registry as RegistryWithPersistedRosterLatches;
	const owner = tagged[kPersistedRosterOwner];
	if (owner) return owner.settledRevision(rootSessionFile, verifyStorage !== undefined);
	const latch = tagged[kPersistedRosterLatches]?.get(rootSessionFile);
	if (
		!latch?.settled ||
		(verifyStorage && (latch.storageKey !== transcriptStorageKey(verifyStorage) || !latch.directories?.isCurrent()))
	) {
		return undefined;
	}
	const remote = tagged[kRemoteWriterChanges];
	const localGeneration = sessionWriterClaimGeneration();
	const remoteGeneration = remote?.generation ?? 0;
	if (localGeneration !== latch.localScopeGeneration || remoteGeneration !== latch.remoteScopeGeneration) {
		const belongs = (file: string) => sessionFileBelongsToRoot(file, rootSessionFile);
		if (
			localSessionWriterChanges.affectsSince(latch.localScopeGeneration, belongs) ||
			remote?.affectsSince(latch.remoteScopeGeneration, belongs)
		)
			return undefined;
	}
	if (latchState(registry, latch, false) !== "current") return undefined;
	latch.localScopeGeneration = localGeneration;
	latch.remoteScopeGeneration = remoteGeneration;
	return latch.scanStart;
}

/** Whether a journal `latch`'s scan refused as held by a live session is free now. */
function refusedJournalFreed(latch: PersistedRosterLatch): boolean {
	for (const sessionFile of latch.suppressed.values()) {
		if (sessionJournalLiveness(sessionFile) === "free") return true;
	}
	return false;
}

/**
 * The root transcript of the session tree `hint` (else the main session) lives in, found by climbing parent
 * transcripts. It restores nothing, so its cost does not grow with the transcripts in the tree. A fault
 * degrades to `undefined`, which leaves the caller with in-memory peers.
 */
export async function resolveRosterRoot(
	registry: AgentRegistryApi,
	hint?: string | null,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | undefined> {
	try {
		// The main session is asked for only without a usable hint: on a subagent worker the lookup crosses to
		// the main thread.
		const candidate =
			typeof hint === "string" && hint.endsWith(".jsonl") ? hint : registry.get(MAIN_AGENT_ID)?.sessionFile;
		if (typeof candidate !== "string" || !candidate.endsWith(".jsonl")) return undefined;
		let current: string = path.resolve(candidate);
		// The climb is unbounded: a subagent can nest arbitrarily deep (there is no
		// fixed depth ceiling in this tree), and stopping early would make parked
		// top-level siblings invisible to deep children. Asked asynchronously: a
		// key-indexed store reads a path it has not loaded (the parent of a
		// top-level session lies outside its directory) by its key.
		for (;;) {
			const parentFile: string = `${path.dirname(current)}.jsonl`;
			if (parentFile === current || !(await storage.exists(parentFile))) return current;
			current = parentFile;
		}
	} catch (error) {
		logger.warn("Persisted agent roster root resolution failed; using in-memory peers", {
			error: rosterScanError(error),
		});
		return undefined;
	}
}

function rosterScanError(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length <= 200 ? text : `${text.slice(0, 197)}...`;
}

/** Whether `sessionFile` is the root transcript or lives in its artifacts tree. */
export function sessionFileBelongsToRoot(sessionFile: string, rootSessionFile: string): boolean {
	const file = path.resolve(sessionFile);
	const root = path.resolve(rootSessionFile);
	const artifactRoot = root.slice(0, -".jsonl".length);
	return file === root || file.startsWith(`${artifactRoot}${path.sep}`);
}

/**
 * Whether `ref`'s transcript is in `storage`: two key-indexed stores can hold the same path. A ref whose
 * storage this thread does not know (a worker's copy of main's ref) counts only for file storage, where a
 * path names one file.
 */
export function refTranscriptInStore(ref: AgentRef, storage: SessionStorage = defaultSessionStorage()): boolean {
	const known = refSessionStorage(ref);
	const key = transcriptStorageKey(storage);
	return known ? transcriptStorageKey(known) === key : key === FileSessionStorage;
}

/**
 * Whether `ref` is `chosen`, or a later generation of `chosen`'s transcript in the same store (a killed agent
 * reopened): what a message addressed to `chosen` may still go to after it waited. Another agent that took the
 * name meanwhile, another tree's or another store's, is not.
 */
export function sameTranscriptAgent(chosen: AgentRef, ref: AgentRef | undefined): boolean {
	if (ref === undefined) return false;
	if (ref === chosen) return true;
	if (chosen.sessionFile === null || ref.sessionFile !== chosen.sessionFile) return false;
	const chosenStorage = refSessionStorage(chosen);
	const refStorage = refSessionStorage(ref);
	return (chosenStorage && transcriptStorageKey(chosenStorage)) === (refStorage && transcriptStorageKey(refStorage));
}

/** Why a message to `id` was refused: another agent took the name while the message waited. */
export function recipientReplacedNote(id: string): string {
	return `The agent "${id}" this message was for left the roster while the message waited, and another agent of that name took its place. Nothing was delivered; send again in a moment.`;
}

/** Keep old parked trees out of a new/current session's model-facing roster. */
export function isCurrentSessionRosterRef(
	ref: { status: string; sessionFile: string | null },
	rootSessionFile: string | undefined,
): boolean {
	if (ref.status !== "parked" || !rootSessionFile || !ref.sessionFile) return true;
	return sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile);
}

/**
 * Restore parked sibling transcripts once per current root session. Scans are
 * latched per root: concurrent calls for the same root share one in-flight
 * scan, while distinct roots stay latched independently but serialize their
 * scan bodies behind a failure-tolerant tail (a child basename shared across
 * roots must be observed as already-registered, never raced unseen). A settled
 * latch is reusable only while every parked ref its scan restored still matches
 * registry identity/session: a shared id another root's scan replaced (or a
 * released ref) invalidates the latch, so returning to this root re-scans
 * through the tail and restores its own transcripts instead of leaving the
 * other root's refs in this roster. A holder here that starts, stops or moves
 * a journal writer, or the end of a holder elsewhere of a journal the scan
 * refused, makes the latch's roster old without invalidating it: the call
 * gets that roster at once, and a full re-scan runs in the background, one at
 * a time per root, so a later call sees what it found rather than reason
 * about which ref that writer touched. A call that must wait for a re-scan
 * waits for none past the first that started after the call came: that scan
 * answers it even when its roster is stale again by the time it settles, so
 * a stream of changes cannot hold one call through scan after scan. The latch
 * cache is bounded by forgetting settled roots oldest-first, so a switch back
 * to an old root re-scans only once its latch was pruned. IO failure degrades
 * roster counts, never task startup, and remains retryable. With `bound`,
 * a call that would wait for a scan waits until its deadline at most and
 * ends when its signal aborts ({@link waitForRosterScan}); a call the roster
 * answers at once is not held to it.
 */
export async function ensurePersistedRoster(
	registry: AgentRegistryApi,
	sessionFileHint?: string | null,
	storage: SessionStorage = defaultSessionStorage(),
	verifyDirectories = false,
	bound?: RosterCallBound,
): Promise<string | undefined> {
	const owner = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterOwner];
	// Another thread keeps this roster: its latch answers, and nothing scans here. The wait for it is
	// bounded as a scan here would be.
	if (owner) return waitForRosterScan(owner.ensure(sessionFileHint ?? null, verifyDirectories), bound);
	(registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLastCall] = performance.now();
	// A scan whose body starts after this count moved read everything this
	// call could ask about.
	const calledAt = rosterScanStarts;
	// On a key-indexed store the climb asks the store for each parent's key: the bound covers it too.
	const root = await waitForRosterScan(resolveRosterRoot(registry, sessionFileHint, storage), bound);
	if (!root) return undefined;
	const storageKey = transcriptStorageKey(storage);

	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	let latches = taggedRegistry[kPersistedRosterLatches];
	if (!latches) {
		latches = new Map();
		taggedRegistry[kPersistedRosterLatches] = latches;
	}
	for (;;) {
		const existing = latches.get(root);
		if (!existing) break;
		await waitForRosterScan(existing.pending, existing.settled ? undefined : bound, root);
		// A failed scan already dropped its own latch; degrade to in-memory
		// peers and let the next call retry.
		if (!existing.settled) return root;
		// A scan that started after the call came answers it, also when a
		// later call's scan replaced its latch or other roots' calls evicted
		// it; a latch still cached answers it below.
		const canAnswerWithFreshScan =
			!verifyDirectories || (existing.refreshedDirectories && existing.storageKey === storageKey);
		if (canAnswerWithFreshScan && existing.scanStart > calledAt && latches.get(root) !== existing) return root;
		// A re-scan replaced this latch while the call waited: judge that one.
		if (latches.get(root) !== existing) continue;
		// A settled latch is reusable only while every parked ref its scan
		// restored still matches registry identity/session. Another root's
		// scan can replace a shared id globally while this root's latch sits
		// settled; reusing the latch then would leave this root's roster
		// pointing at the other root's transcripts. On such a change, drop the
		// latch and refresh this root through the same serialized scan tail so
		// its own transcripts win again. A journal writer change alone, or a
		// refused journal now free, leaves the roster as a latch that ignored
		// writers would answer it, so this call returns it and the re-scan
		// runs in the background. The decision is made on what the registry
		// and the journals say now, with nothing awaited between reading them
		// and returning.
		const state =
			verifyDirectories && (existing.storageKey !== storageKey || !existing.directories?.isCurrent())
				? "stale"
				: latchState(registry, existing);
		if (state === "current") return root;
		if (state === "old") {
			refreshInBackground(registry, latches, root, existing, storage);
			return root;
		}
		// This scan started after the call came, so it answers the call: what
		// changed since is a later call's to wait for.
		if (canAnswerWithFreshScan && existing.scanStart > calledAt) return root;
		// A re-scan of this root already runs or is held, and a scan queued now
		// would only start after it: start it now, wait for it, and judge the
		// latch it leaves, which already answers for what changed before that
		// re-scan read it.
		if (existing.refresh) {
			existing.releaseRefresh?.();
			// A re-scan that succeeded and started after the call came answers
			// it, also when other roots' calls evicted this latch meanwhile, so
			// the latch it filled was dropped; a failed one answers nothing.
			const refreshed = await waitForRosterScan(existing.refresh, bound, root);
			if (!verifyDirectories && (refreshed ?? 0) > calledAt) return root;
			continue;
		}
		latches.delete(root);
		break;
	}
	// Forget settled latches oldest-first once the bound is reached, so a
	// process that visits many roots doesn't accumulate one entry per root.
	// In-flight scans are never evicted: their latch is the single-flight guard.
	// A settled latch whose background re-scan still runs can be; that re-scan's
	// result is then dropped, and the next call for its root scans anew.
	if (latches.size >= MAX_PERSISTED_ROSTER_LATCHES) {
		for (const [latchedRoot, latch] of latches) {
			if (latches.size < MAX_PERSISTED_ROSTER_LATCHES) break;
			if (latch.settled) latches.delete(latchedRoot);
		}
	}
	const { latch, scan } = scanRoot(registry, root, storage, verifyDirectories);
	latch.pending = scan.then(
		() => {
			const current = latches.get(root);
			if (current) current.settled = true;
		},
		error => {
			// A failed scan drops its latch so the next call retries; the failure
			// itself degrades to in-memory peers, never task startup.
			const current = latches.get(root);
			if (current && current.pending === latch.pending) {
				latches.delete(root);
			} else if (current) {
				current.settled = true;
			}
			logger.warn("Persisted agent roster scan failed; using in-memory peers", {
				rootSessionFile: root,
				error: rosterScanError(error),
			});
		},
	);
	latches.set(root, latch);
	await waitForRosterScan(latch.pending, bound, root);
	return root;
}

/**
 * Waits for every background roster re-scan running now to end, so the next
 * {@link ensurePersistedRoster} call answers from what it found; resolves
 * `false` at once when none runs. For tests: a lookup waits through
 * {@link lookOnceMore}, for its own root only.
 */
export async function waitForPersistedRosterRefresh(registry: AgentRegistryApi): Promise<boolean> {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const running = taggedRegistry[kPersistedRosterRefreshes];
	if (!running || running.size === 0) return false;
	// A caller waits: a held re-scan starts now, so the wait is one re-scan.
	// Each release deletes itself from the set, which iteration allows.
	for (const release of taggedRegistry[kPersistedRosterHolds] ?? []) release();
	await Promise.all(running);
	return true;
}

/** Longest a missed roster lookup waits for the re-scans that would answer it. */
const LOOKUP_WAIT_DEFAULT_MS = 30_000;
let lookupWaitMs = LOOKUP_WAIT_DEFAULT_MS;

/** Sets how long a missed roster lookup waits ({@link lookOnceMore}); `undefined` restores the default. */
export function setRosterLookupWaitForTests(ms: number | undefined): void {
	lookupWaitMs = ms ?? LOOKUP_WAIT_DEFAULT_MS;
}

/**
 * A roster lookup's wait ended while the scan it waited for still ran: the
 * name may be on its way, so the caller is told to ask again, not that no
 * such agent exists. The scan goes on in the background. It crosses a worker
 * link as itself (registered in the agents thread service).
 */
export class RosterLoadingError extends Error {
	/**
	 * The root transcript of the caller's tree, when the wait got past finding it: a ref the
	 * roster holds already is the caller's only when its transcript is in that tree.
	 */
	rootSessionFile?: string;

	constructor(
		message = "The parked agents of this session are still loading; try again in a moment.",
		rootSessionFile?: string,
	) {
		super(message);
		this.name = "RosterLoadingError";
		if (rootSessionFile !== undefined) this.rootSessionFile = rootSessionFile;
	}
}

/** How long a roster call may wait for a scan ({@link ensurePersistedRoster}), and what ends the wait early. */
export interface RosterCallBound {
	/** A `performance.now()` time. */
	deadline: number;
	signal?: AbortSignal;
}

/**
 * The bound of a tool call's roster waits, from its root lookup to its last
 * look: the lookup bound ({@link lookOnceMore}) from now, ended early by `signal`.
 */
export function rosterCallBound(signal?: AbortSignal): RosterCallBound {
	return { deadline: performance.now() + lookupWaitMs, signal };
}

/**
 * Wait for a roster scan or root lookup: past `bound`'s deadline throw
 * {@link RosterLoadingError} (naming `rootSessionFile` when the caller found
 * it), and on its signal's abort an abort error. What it waited for goes on
 * in the background.
 */
async function waitForRosterScan<T>(
	scan: Promise<T>,
	bound: RosterCallBound | undefined,
	rootSessionFile?: string,
): Promise<T> {
	if (bound && !(await untilAborted(bound.signal, settlesBefore(scan, bound.deadline)))) {
		throw new RosterLoadingError(undefined, rootSessionFile);
	}
	return scan;
}

/**
 * {@link resolveRosterRoot} within `bound`: a key-indexed store asks for each
 * parent's key, so a slow store ends the call as a scan past the bound does.
 */
export function resolveRosterRootWithin(
	registry: AgentRegistryApi,
	hint: string | null | undefined,
	storage: SessionStorage | undefined,
	bound: RosterCallBound,
): Promise<string | undefined> {
	return waitForRosterScan(resolveRosterRoot(registry, hint, storage), bound);
}

/** The roster a lookup answers from: the caller's session file and the storage its tree is in. */
export interface RosterLookupScope {
	sessionFile?: string | null;
	storage?: SessionStorage;
	/** A foreign fallback must first check the caller tree against current storage. */
	verifyDirectories?: boolean;
	/**
	 * The tool call's bound ({@link rosterCallBound}): its deadline ends the lookup's wait (else the lookup bound
	 * from the lookup's start), and its signal ends it with an abort error. The scans it waited for go on.
	 */
	bound?: RosterCallBound;
}

export type RosterWaitScope = Omit<RosterLookupScope, "storage" | "bound"> & { sessionFile: string };

/**
 * Look for what a roster lookup needs. When it is missing, wait until the
 * caller root's settled roster covers every journal writer change from before
 * this lookup began, and every end of a holder elsewhere (another process, or
 * another thread of this one) of a journal it refused, then look once more.
 * With the roster already covering them, the miss stands at once.
 *
 * `look` answers `undefined` only when the thing is missing from a search that
 * covered where it lives. A ref proves a search only for its own paths: the
 * ref, its transcript, and the output beside that transcript. An agent here
 * that just ended is absent until a re-scan that read the writer state after
 * its end offers it as parked, and a nested agent's output dir is listed only
 * through a ref, so a miss before such a re-scan settles is not an honest
 * one. A re-scan already running may have read that state before the end: the
 * wait is that re-scan and, when it does not cover the lookup, at most one
 * more, which a roster call starts; a held re-scan ({@link refreshHold})
 * starts at once. Nothing tells a name that never existed from an agent that
 * just ended, so a miss for one also pays that wait after a writer change. A
 * re-scan that never settles is waited for at most {@link LOOKUP_WAIT_DEFAULT_MS};
 * {@link rosterRestorePending} then says whether the name is still on its way.
 * A first scan of the root that has not settled by then throws
 * {@link RosterLoadingError}, and so does a worker's wait that main has not
 * answered by then. `scope.bound` sets the deadline and ends the wait on its signal.
 * A miss also looks once more when a scan of this registry ended while the
 * lookup ran: a re-scan that settled mid-look leaves nothing to wait for, but
 * may have registered what that look had already missed.
 */
export async function lookOnceMore<T>(
	registry: AgentRegistryApi,
	look: () => T | undefined | Promise<T | undefined>,
	scope: RosterLookupScope,
): Promise<T | undefined> {
	const owner = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterOwner];
	const mark = owner ? owner.lookupMark() : rosterLookupMark(registry);
	const deadline = scope.bound?.deadline ?? performance.now() + lookupWaitMs;
	const found = await look();
	if (found !== undefined || !scope.sessionFile) return found;
	const lookup = { sessionFile: scope.sessionFile, verifyDirectories: scope.verifyDirectories };
	const waitMs = Math.max(0, deadline - performance.now());
	const again = await untilAborted(
		scope.bound?.signal,
		owner
			? replyBefore(() => owner.lookupWait(lookup, mark, waitMs), deadline)
			: rosterLookupWait(registry, { ...lookup, storage: scope.storage }, mark, waitMs),
	);
	return again ? look() : found;
}

/**
 * Main's answer to a worker's roster wait, by the worker's `deadline`: main counts the wait from when it
 * takes the call, and the answer crosses the link after that. Past the deadline the name may still be on
 * its way: {@link RosterLoadingError}. A deadline already past asks main nothing. An answer that comes
 * after the deadline is dropped, a failure in it too. (The worker's sync calls, the lookup mark and the
 * looks, hold the thread until main answers them, and main answers them from what it holds, waiting for
 * no scan.)
 */
async function replyBefore(ask: () => Promise<boolean>, deadline: number): Promise<boolean> {
	if (deadline <= performance.now()) throw new RosterLoadingError();
	const reply = ask();
	if (await settlesBefore(reply, deadline)) return reply;
	throw new RosterLoadingError();
}

/** `registry`'s {@link RosterLookupMark} now: what a lookup reads before its first look. */
export function rosterLookupMark(registry: AgentRegistryApi): RosterLookupMark {
	return {
		since: rosterGeneration(registry),
		scansEnded: (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterScanEnds] ?? 0,
	};
}

/**
 * After a first look marked at `mark` missed: wait for the re-scans that could
 * answer it, at most `waitMs`, and say whether to look once more: when it
 * waited, or when a scan of `registry` ended since the mark.
 */
export async function rosterLookupWait(
	registry: AgentRegistryApi,
	scope: RosterWaitScope & { storage?: SessionStorage },
	mark: RosterLookupMark,
	waitMs: number,
): Promise<boolean> {
	const waited = await waitForRosterCovering(
		registry,
		scope,
		scope.sessionFile,
		mark.since,
		performance.now() + waitMs,
	);
	return (
		waited || ((registry as RegistryWithPersistedRosterLatches)[kPersistedRosterScanEnds] ?? 0) !== mark.scansEnded
	);
}

/** Verify a foreign fallback against a fresh index without re-reading transcript bodies. */
async function skipIndexedRosterWait(
	registry: AgentRegistryApi,
	sessionFile: string,
	storage: SessionStorage,
	deadline: number,
): Promise<boolean> {
	if (!storage.trackTranscriptIndex || !storage.refresh) return false;
	const root = await resolveRosterRootWithin(registry, sessionFile, storage, { deadline });
	if (!root) return false;
	const latch = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLatches]?.get(root);
	if (!latch?.indexedTranscriptsCurrent || latch.storageKey !== transcriptStorageKey(storage)) return false;
	const revision = settledRosterRevision(registry, root);
	if (revision === undefined) return false;
	let refreshed: Promise<boolean>;
	try {
		// Treat refresh errors as a miss so normal discovery handles and reports them.
		refreshed = storage.refresh({ dirs: [root.slice(0, -".jsonl".length)] }).then(
			() => true,
			() => false,
		);
	} catch {
		return false;
	}
	if (!(await settlesBefore(refreshed, deadline))) {
		// The caller may have a match we have not seen. Do not serve the foreign
		// result or start another refresh outside the lookup's wait bound.
		throw new Error("The caller's session index refresh is pending; try again in a moment.");
	}
	return (await refreshed) && settledRosterRevision(registry, root) === revision && latch.indexedTranscriptsCurrent();
}

/**
 * Wait until the roster of `sessionFile`'s root has settled on a scan that
 * read the writer generation at `since` or later and freed no journal it
 * refused since: the re-scan running now, and at most one more, which this
 * wait starts when the settled latch is still old and no re-scan runs.
 * Resolves whether it waited; stops at `deadline`. A first roster call that
 * would wait for a scan past it throws {@link RosterLoadingError}.
 */
async function waitForRosterCovering(
	registry: AgentRegistryApi,
	scope: RosterLookupScope,
	sessionFile: string,
	since: number,
	deadline: number,
): Promise<boolean> {
	if (
		scope.verifyDirectories &&
		(await skipIndexedRosterWait(registry, sessionFile, scope.storage ?? defaultSessionStorage(), deadline))
	) {
		return false;
	}
	let waited = false;
	for (let round = 0; round < 2; round++) {
		let root: string | undefined;
		try {
			root = await ensurePersistedRoster(registry, sessionFile, scope.storage, scope.verifyDirectories, {
				deadline,
			});
		} catch (error) {
			// After a re-scan this wait waited for, a roster busy again answers with what it holds.
			if (round > 0 && error instanceof RosterLoadingError) return waited;
			throw error;
		}
		const latches = (registry as RegistryWithPersistedRosterLatches)[kPersistedRosterLatches];
		const latch = root ? latches?.get(root) : undefined;
		if (!root || !latches || !latch?.settled) return waited;
		// A holder elsewhere of a journal the scan refused moves no writer
		// generation here when it ends; the freed journal says it instead.
		if (latch.claimGeneration >= since && !refusedJournalFreed(latch)) return waited;
		// The roster call may have answered from a scan that started after it
		// came and left this latch's re-scan to a later call: start it here.
		refreshInBackground(registry, latches, root, latch, scope.storage ?? defaultSessionStorage());
		const refresh = latch.refresh;
		if (!refresh) return waited;
		waited = true;
		// A caller waits: a held re-scan starts now ({@link refreshHold}).
		latch.releaseRefresh?.();
		if (!(await settlesBefore(refresh, deadline))) return waited;
	}
	return waited;
}

/**
 * Whether the re-scan of `rootSessionFile`'s roster that is pending now may
 * offer `id`: `id` has no ref, that roster refused its transcript while a
 * holder elsewhere (another process, or another thread of this one) ran it,
 * the transcript is still there and free now, and the re-scan has not
 * settled. The re-scan still decides whether it offers it (a transcript
 * with only a header is not offered). A lookup that missed `id` past its
 * bound can then say to try again, rather than that no such agent exists.
 */
export function rosterRestorePending(registry: AgentRegistryApi, rootSessionFile: string, id: string): boolean {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const owner = taggedRegistry[kPersistedRosterOwner];
	if (owner) return owner.restorePending(rootSessionFile, id);
	if (registry.get(id) !== undefined) return false;
	const latch = taggedRegistry[kPersistedRosterLatches]?.get(rootSessionFile);
	if (!latch?.refresh) return false;
	const sessionFile = latch.suppressed.get(id);
	return sessionFile !== undefined && fs.existsSync(sessionFile) && sessionJournalLiveness(sessionFile) === "free";
}

/**
 * Whether `promise` settles (fulfils or fails) before `deadline` (`performance.now()` time). The caller
 * that wants its value or error awaits `promise` itself; a failure after the deadline is nobody's to report.
 */
async function settlesBefore(promise: Promise<unknown>, deadline: number): Promise<boolean> {
	// Subscribed first: a deadline already past still leaves the promise handled.
	const settled = promise.then(
		() => true,
		() => true,
	);
	const remaining = deadline - performance.now();
	if (remaining <= 0) return false;
	const { promise: timedOut, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), remaining);
	try {
		return await Promise.race([settled, timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Scan `root` into a new latch, behind any other root's in-flight scan. The
 * tail always stores a settled wrapper, so a failed scan settles it and the
 * next root still proceeds. The caller sets the latch's `pending`.
 */
function scanRoot(
	registry: AgentRegistryApi,
	root: string,
	storage: SessionStorage,
	verifyDirectories = false,
): { latch: PersistedRosterLatch; scan: Promise<void> } {
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const latch: PersistedRosterLatch = {
		pending: undefined!,
		settled: false,
		storageKey: transcriptStorageKey(storage),
		refreshedDirectories: verifyDirectories,
		owned: new Map(),
		suppressed: new Map(),
		live: new Map(),
		// Read when the scan body starts, after any other root's scan ahead of it.
		claimGeneration: 0,
		localScopeGeneration: 0,
		remoteScopeGeneration: 0,
		scanStart: 0,
	};
	const tail = taggedRegistry[kPersistedRosterScanTail] ?? Promise.resolve();
	const scanOptions = {
		hydrateHistory: false,
		owned: latch.owned,
		suppressed: latch.suppressed,
		live: latch.live,
		storage,
		directorySnapshot: undefined as TranscriptDirectorySnapshot | undefined,
	};
	const markWriters = () => {
		latch.localScopeGeneration = sessionWriterClaimGeneration();
		latch.remoteScopeGeneration = taggedRegistry[kRemoteWriterChanges]?.generation ?? 0;
		latch.claimGeneration = latch.localScopeGeneration + latch.remoteScopeGeneration;
	};
	const scanWithCurrentWriters = async () => {
		markWriters();
		const artifactDir = root.slice(0, -".jsonl".length);
		if (verifyDirectories && storage.refresh) {
			await storage.refresh({ dirs: [artifactDir] });
		} else if (storage.trackTranscriptIndex) {
			await storage.load?.({ dirs: [artifactDir] });
		}
		const indexedTranscriptsCurrent = storage.trackTranscriptIndex?.(artifactDir);
		scanOptions.directorySnapshot = latch.directories = storage.trackTranscriptDirectories?.();
		await registerPersistedSubagents(registry, root, scanOptions);
		if (indexedTranscriptsCurrent) {
			const registeredPaths = new Set(latch.owned.values());
			latch.indexedTranscriptsCurrent = () => indexedTranscriptsCurrent(registeredPaths);
		} else {
			latch.indexedTranscriptsCurrent = undefined;
		}
	};
	const scan = tail.then(async () => {
		latch.scanStart = ++rosterScanStarts;
		try {
			await scanWithCurrentWriters();
			// The scan decides on a free journal before anything else can run, so a
			// writer here can start, stop or move after it decided on that journal.
			// When one did, scan once more now, so a caller that waits already gets
			// the name given to that session; a change during the second scan is
			// for a later call.
			if (rosterGeneration(registry) === latch.claimGeneration) return;
			latch.owned.clear();
			latch.suppressed.clear();
			latch.live.clear();
			await scanWithCurrentWriters();
		} finally {
			taggedRegistry[kPersistedRosterScanEnds] = (taggedRegistry[kPersistedRosterScanEnds] ?? 0) + 1;
		}
	});
	taggedRegistry[kPersistedRosterScanTail] = scan.then(
		() => {},
		() => {},
	);
	return { latch, scan };
}

/**
 * Hold a background re-scan until no roster call has come for
 * {@link REFRESH_QUIET_MS}, or {@link REFRESH_HOLD_MAX_MS} after now,
 * whichever comes first. A caller that needs the re-scan ends the hold at
 * once with `release` (a stale call joining it, or a lookup waiting on a
 * miss). The timer does not keep the process alive.
 */
function refreshHold(registry: RegistryWithPersistedRosterLatches): { ready: Promise<void>; release(): void } {
	const { promise, resolve } = Promise.withResolvers<void>();
	const started = performance.now();
	const holds = (registry[kPersistedRosterHolds] ??= new Set());
	let timer: NodeJS.Timeout | undefined;
	const release = () => {
		clearTimeout(timer);
		holds.delete(release);
		resolve();
	};
	const check = () => {
		const quietAt = (registry[kPersistedRosterLastCall] ?? started) + REFRESH_QUIET_MS;
		const due = Math.min(quietAt, started + REFRESH_HOLD_MAX_MS);
		const now = performance.now();
		if (now >= due) {
			release();
			return;
		}
		timer = setTimeout(check, due - now);
		timer.unref?.();
	};
	holds.add(release);
	check();
	return { ready: promise, release };
}

/**
 * Re-scan `root` in the background for a settled latch whose roster only a
 * journal writer change made old: the latch keeps answering meanwhile, and
 * the latch the scan fills replaces it when the scan ends, unless a call has
 * dropped it since. The scan is held first ({@link refreshHold}), outside the
 * scan tail, so no other root's scan waits on the hold. One re-scan at a time
 * per latch; a writer change while it is held is in its scan, and one while
 * it runs makes it scan once more ({@link scanRoot}). A failure keeps the old
 * latch, and a later call starts another.
 */
function refreshInBackground(
	registry: AgentRegistryApi,
	latches: Map<string, PersistedRosterLatch>,
	root: string,
	old: PersistedRosterLatch,
	storage: SessionStorage,
): void {
	if (old.refresh) return;
	const taggedRegistry = registry as RegistryWithPersistedRosterLatches;
	const hold = refreshHold(taggedRegistry);
	old.releaseRefresh = hold.release;
	const refresh = hold.ready.then(() => {
		old.releaseRefresh = undefined;
		const { latch, scan } = scanRoot(registry, root, storage);
		latch.pending = scan.then(
			() => {
				latch.settled = true;
				if (latches.get(root) === old) latches.set(root, latch);
			},
			error => {
				old.refresh = undefined;
				logger.warn("Persisted agent roster background re-scan failed; keeping the last roster", {
					rootSessionFile: root,
					error: rosterScanError(error),
				});
			},
		);
		// Only the scan's start number leaves: the old latch keeps no part of
		// a failed scan's roster.
		return latch.pending.then(() => (latch.settled ? latch.scanStart : undefined));
	});
	old.refresh = refresh;
	const running = (taggedRegistry[kPersistedRosterRefreshes] ??= new Set());
	running.add(refresh);
	void refresh.then(() => running.delete(refresh));
}

function replaceableParkedRef(ref: AgentRef | undefined, rootSessionFile: string): boolean {
	return (
		ref?.kind === "sub" &&
		ref.status === "parked" &&
		ref.session === null &&
		typeof ref.sessionFile === "string" &&
		!sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)
	);
}

async function transcriptTombstoned(sessionFile: string): Promise<boolean> {
	try {
		await fs.promises.access(getAgentTombstonePath(sessionFile));
		return true;
	} catch (error) {
		// ENOENT is normal; permission and I/O failures must not revive a killed agent.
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

/** The expected journals of the logical parent chain, including ancestors without refs. */
export interface RestoreTranscriptOwner {
	id: string;
	sessionFile: string;
	parent?: RestoreTranscriptOwner;
}

/** Unavailable journals can be descended through; an ownership conflict cannot. */
export type RestoreTranscriptRegistration = AgentRef | "ownership-conflict" | undefined;

/**
 * Offer one discovered journal to restore, without completing or refreshing a roster latch.
 * A same-id peer from another root is usable only if its detached parked generation can be replaced.
 */
export async function registerRestoreTranscript(
	registry: AgentRegistryApi,
	target: { id: string; parentId: string; sessionFile: string },
	rootSessionFile: string,
	storage: SessionStorage,
	rootSessionId: () => Promise<string | undefined>,
	expectedParent?: RestoreTranscriptOwner,
): Promise<RestoreTranscriptRegistration> {
	const { id, sessionFile, parentId } = target;
	const parentsMatch = () => {
		for (let owner = expectedParent; owner; owner = owner.parent) {
			const ref = registry.get(owner.id);
			if (ref && ref.sessionFile !== owner.sessionFile) return false;
		}
		return true;
	};
	const unavailable = (): RestoreTranscriptRegistration => {
		const current = registry.get(id);
		return !parentsMatch() || (current && current.sessionFile !== sessionFile) ? "ownership-conflict" : undefined;
	};
	if (!sessionFileBelongsToRoot(sessionFile, rootSessionFile)) return "ownership-conflict";
	if (await transcriptTombstoned(sessionFile)) return unavailable();
	if (!parentsMatch()) return "ownership-conflict";
	const matching = (ref: AgentRef | undefined) =>
		ref?.kind === "sub" && ref.sessionFile === sessionFile && ref.parentId === parentId && ref.status !== "aborted"
			? ref
			: undefined;
	const existing = registry.get(id);
	const holder = sessionJournalLiveness(sessionFile);
	if (holder !== "free") {
		return (holder === "here" && existing?.session ? matching(existing) : undefined) ?? unavailable();
	}
	if (existing) {
		const known = matching(existing);
		if (known) return known;
		if (!replaceableParkedRef(existing, rootSessionFile)) return unavailable();
	}
	const dir = path.dirname(sessionFile);
	const patchNames = nestedPatchNamesByStem(await localDirEntries(dir));
	const stem = path.basename(sessionFile).slice(0, -".jsonl".length);
	const [metadata, rootId] = await Promise.all([
		readPersistedAgentMetadata(sessionFile, nestedPatchFiles(dir, stem, patchNames), storage),
		rootSessionId(),
	]);
	if (metadata.incomplete || (await transcriptTombstoned(sessionFile))) return unavailable();
	if (!parentsMatch()) return "ownership-conflict";
	if (sessionJournalLiveness(sessionFile) !== "free") return unavailable();
	return (
		matching(registry.get(id)) ??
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
				storage,
			},
			existing ?? null,
		) ??
		unavailable()
	);
}

/**
 * Register persisted subagent and advisor transcripts as parked registry refs.
 *
 * `rootParentId` attributes freshly-discovered DIRECT children of `sessionFile`'s
 * own directory to that id instead of the {@link MAIN_AGENT_ID} default. A
 * caller scanning under its own session file (e.g. an ACP extension rescanning
 * `parentSessionFile`) should pass its own agent id so the scan cannot
 * misattribute another session's children to `MAIN_AGENT_ID` in a process with
 * several concurrent top-level sessions. Nested grandchildren are unaffected —
 * they already inherit their direct parent's id from the recursive scan.
 *
 * Each agent a scan restores records the main session whose tree it joins
 * (`history.rootSessionId`): the one `sessionFile`'s header names, when that
 * is a main session's transcript. A scan scoped to a subagent's own transcript
 * (`rootParentId` names a subagent or advisor) takes the main session that
 * agent's record names instead, or records none: that header names the
 * subagent's own session, which is no main session's. A scan scoped to an
 * agent the registry does not hold records none too, since it cannot tell
 * which kind of transcript it reads.
 */
export async function registerPersistedSubagents(
	registry: AgentRegistryApi,
	sessionFile: string | null | undefined,
	options: {
		shouldContinue?: () => boolean;
		hydrateHistory?: boolean;
		rootParentId?: string;
		/**
		 * When supplied, every (id → sessionFile) pair this scan restores or
		 * confirms as this root's parked ref is recorded here: the narrowest
		 * root-ownership token `ensurePersistedRoster` validates settled latches
		 * against, bounded by this root's own transcript tree.
		 */
		owned?: Map<string, string>;
		/**
		 * The same token for the transcripts this scan refused to offer because
		 * a live session holds their journal: no ref exists for them, so a
		 * settled latch re-probes these instead.
		 */
		suppressed?: Map<string, string>;
		/**
		 * The entries this scan records in `owned` for a journal it met running
		 * in this process, with the ref that ran it and the parked ref a
		 * settled latch answers with once that run ends.
		 */
		live?: Map<string, LiveOwnedEntry>;
		/** Storage holding the transcripts; defaults to the configured one. */
		storage?: SessionStorage;
		directorySnapshot?: TranscriptDirectorySnapshot;
		/** Observe refs already registered from a different root whose transcript is also present in this root. */
		onCopiedRef?: (ref: AgentRef) => void;
	} = {},
): Promise<void> {
	if (!sessionFile?.endsWith(".jsonl")) return;
	const shouldContinue = options.shouldContinue ?? (() => true);
	const hydrateHistory = options.hydrateHistory ?? true;
	if (!shouldContinue()) return;
	// The main transcript can be large: read it once, and only for a transcript the registry does not hold yet.
	const storage = options.storage ?? defaultSessionStorage();
	let vibeOwnedIds: Promise<Set<string>> | undefined;
	const vibeOwned = () => (vibeOwnedIds ??= readPersistedVibeChildIds(sessionFile, shouldContinue, storage));
	const root = sessionFile.slice(0, -6);
	// The main session a restored agent's record names (`history.rootSessionId`): the one whose tree this restores.
	const scanner = options.rootParentId === undefined ? undefined : registry.get(options.rootParentId);
	let rootSessionId: Promise<string | undefined> | undefined;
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
	if (!hydrateHistory || !shouldContinue()) return;
	let nextTranscript = 0;
	const workers = Array.from({ length: Math.min(4, transcripts.length) }, async () => {
		for (;;) {
			if (!shouldContinue()) return;
			const index = nextTranscript++;
			const transcript = transcripts[index];
			if (!transcript) return;
			const ref = registry.get(transcript.id);
			if (!ref || ref.sessionFile !== transcript.sessionFile) continue;
			const stamp = transcriptStamp(transcript.sessionFile, storage);
			if (stamp !== undefined && historyStamps.get(ref) === stamp) continue;
			// A row the scan registered from the store's index takes its start time from its metadata, which
			// the history's duration counts from. When that read failed, the row still dates itself by the
			// store's write time: its history is kept without a stamp, so the next hydration reads both again.
			await loadPersistedAgentMetadata(ref);
			if (!shouldContinue()) return;
			const metadataRead = !deferredMetadata.has(ref);
			transcript.createdAt = ref.createdAt;
			let history: AgentHistorySummary;
			try {
				history = await readPersistedAgentHistory(transcript, shouldContinue, storage);
			} catch (error) {
				if (!(error instanceof SessionReadConflictError)) throw error;
				// Raced on every pass: the other subagents' metrics still load, and with no stamp
				// recorded for this one, the next hydration of the roster reads it again.
				logger.warn("Persisted subagent history read raced by rewrites", {
					sessionFile: transcript.sessionFile,
					error: error.message,
				});
				continue;
			}
			if (!shouldContinue()) return;
			if (
				registry.setHistory(transcript.id, history, transcript.sessionFile) &&
				stamp !== undefined &&
				metadataRead
			) {
				historyStamps.set(ref, stamp);
			}
		}
	});
	await Promise.all(workers);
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
	// Whether the top-level `registerPersistedSubagents` caller explicitly
	// passed `rootParentId` (an ACP extension rescanning its own session under
	// its own agent id) rather than defaulting to `MAIN_AGENT_ID` (a plain
	// roster refresh, e.g. `ensurePersistedRoster`, where distinct roots
	// legitimately supersede each other's same-named children via the
	// `replaceable`/`sessionFileBelongsToRoot` check below). Bare-id
	// disambiguation only makes sense once a caller has opted into
	// session-scoped identity; otherwise every un-scoped root nominally
	// shares the same `MAIN_AGENT_ID` owner, and treating a superseding root's
	// child as a foreign collision would leave the old root's bare id in
	// place instead of letting the new root replace it. Threaded unchanged
	// through recursion so a scoped scan's descendants stay scoped too.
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
	// Transcripts come from the storage that holds them, not from the local
	// directory: under `session.storage: sql` a resumed session's subagent
	// transcripts are rows, and the artifacts directory holds only their
	// sidecars. Name order makes the restored roster deterministic. A listing
	// fault (EACCES, EMFILE, EIO) throws rather than listing as empty, so the
	// scan fails and a later call scans again instead of settling a
	// roster that is missing transcripts. A key-indexed store lists only a
	// directory it loaded: one the launch's directory load did not cover (a
	// session of another project's directory) is loaded here, once.
	await storage.load?.({ dirs: [dir] });
	directorySnapshot?.observe(dir);
	const names = storage
		.listFilesSync(dir, "*.jsonl")
		.map(file => path.basename(file))
		.filter(name => !name.includes(".bak"))
		.sort();
	// The local directory holds the sidecars (nested-repo patches) whatever the
	// storage; a fault reading it propagates the same way. Listed only once
	// this scan registers a transcript from here: an awaited listing is an
	// event-loop turn, and a rescan of a tree whose refs are registered needs none.
	let localPatchNames: Promise<Map<string, string[]>> | undefined;
	const readNestedPatchNames = () => (localPatchNames ??= localDirEntries(dir).then(nestedPatchNamesByStem));
	if (!shouldContinue() || (names.length === 0 && !directorySnapshot)) return;
	const dirs = storage.listDirsSync(dir, directorySnapshot);
	if (names.length === 0) return;
	const childDirectories = new Set(dirs);
	/**
	 * Restore the transcripts in `<dir>/<id>/`, the artifacts directory of the
	 * transcript `<id>.jsonl`. A transcript stem is not proof of a child
	 * directory: "." and ".." revisit ancestors, and symlinks can point back
	 * into the same tree.
	 */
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
	/**
	 * Handle a transcript whose journal a live agent loop holds (`liveness` is
	 * any answer but "free"): the scan derives nothing from it. A journal a live
	 * agent loop writes is not a parked transcript. The tree this walks holds
	 * the journal this process is itself running (`omp --resume <name>.jsonl`
	 * resumes a subagent's transcript, and the scan climbs to the root above
	 * it) and those of sibling panes in other processes. A `parked` ref derived
	 * from one of those offers a running agent as a revivable transcript, and
	 * reviving it runs a second agent loop on that session. Its own parked
	 * children stay restorable.
	 *
	 * The caller reads `liveness` itself, synchronously, and calls this only
	 * for a held journal: for a free one it must decide on that answer before
	 * anything else runs, since a session can claim the journal in any task
	 * that runs in between.
	 */
	const takeLiveJournal = async (
		entryName: string,
		sessionFile: string,
		liveness: LiveJournalHolder,
	): Promise<void> => {
		const liveId = peerJournalId(entryName);
		if (liveId === undefined) return;
		let live: AgentRef | undefined;
		if (liveness === "here") {
			for (const ref of registry.list()) {
				if (!ref.session || !ref.sessionFile) continue;
				if (!isSameJournalFile(ref.sessionFile, sessionFile)) continue;
				live = ref;
				break;
			}
		}
		const liveFile = live?.sessionFile;
		if (live && liveFile) {
			// The session running here is what this name means. Under its own
			// id it already is that agent; under another (a pane resumed on a
			// subagent's transcript runs it as `Main`) bind the name, so a
			// peer's `agent://<name>`, Hub focus and a `task` resume reach the
			// running agent, and drop the phantom an earlier scan left on the
			// journal before the session went live.
			if (live.id !== liveId) {
				const phantom = registry.get(liveId);
				if (phantom && !phantom.session && phantom.sessionFile === sessionFile) {
					registry.unregister(liveId, phantom);
				}
				registry.bindLiveName(liveId, live.id, liveFile);
			}
			// This root's to keep: the entry changes exactly when that agent
			// stops running this journal. If its ref is then gone and nothing
			// else holds the name, the agent ended and the latch is old (a
			// re-scan runs in the background); if it runs another journal now,
			// or another ref holds the name, the latch is stale.
			owned?.set(liveId, liveFile);
			liveOwned?.set(liveId, { runner: live.id, sessionFile });
		} else if (liveness === "here") {
			// This process writes this very journal, and no live ref owns it
			// yet: a revive that has claimed the file but not attached its
			// session, or an agent parking after its ref detached. Both are
			// this process's own transitions, and both end in a ref on this
			// file — touch nothing and let them finish.
			logger.debug("Roster scan skipped a journal this process is opening", { id: liveId, sessionFile });
		} else {
			// A copy of a journal running here, or a journal another omp
			// process runs: not ours to offer, and the note says why to
			// whoever addresses the name.
			noteSuppressedTranscript(liveId, sessionFile, liveness);
			suppressed?.set(liveId, sessionFile);
		}
		await registerChildrenOf(liveId);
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
			if (existing?.sessionFile !== sessionFile) {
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
					activity: metadata.activity,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
					history: { ...metadata.history, readOnly: true, rootSessionId: rootId },
					status: "parked",
					storage,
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
		// Revivable again: whatever ran this journal is gone.
		suppressedTranscripts.delete(fsId);
		const existingBare = registry.get(fsId);
		// The Vibe children are read from the root transcript, which in a long
		// session holds over 100 MB; a nested (dotted) id is never one of them.
		const vibeLookup = existingBare?.sessionFile !== sessionFile && isVibeChildIdForm(fsId);
		if (vibeLookup) {
			// Not a turn of the loop when the scan's memo already holds the ids.
			const vibeIds = await vibeOwned();
			if (vibeIds.has(fsId)) continue;
		}
		const ownerId = parentId ?? MAIN_AGENT_ID;
		// A bare filename-derived id can collide with an unrelated top-level
		// session's identically-named agent: `AgentRegistry` is a flat,
		// process-global map, but a subagent name is only unique within its own
		// owning session's tree (`AgentOutputManager` allocates names
		// per-session). Register under the disambiguated key instead of
		// clobbering — or silently losing — a foreign entry that already holds
		// the bare id. Only once this scan is `scoped` (the caller passed its
		// own `rootParentId`, e.g. an ACP extension rescanning its own
		// session): an un-scoped scan (`ensurePersistedRoster`'s plain roster
		// refresh) has every root nominally sharing `MAIN_AGENT_ID`, and here
		// the bare id must stay a straightforward supersession target — the
		// `replaceable`/`sessionFileBelongsToRoot` check below already retires
		// a dead root's ref in favor of the current one; disambiguating it
		// instead would leave the old root's bare id in place and strand the
		// new root's own child under a sibling key nothing else resolves to.
		//
		// A same-family match (the bare id is already this owner's own
		// descendant) is normally the very entry this scan is re-confirming —
		// but only when it is still backed by THIS `sessionFile`. A same-family
		// match backed by a *different*, already-persisted transcript is a
		// sibling kept alive only because it shares `ownerId` across a `/new`
		// or `ctx.switchSession()` transition (the owning top-level session id
		// is stable across those transitions); it must be qualified too, or the
		// current transcript's own same-named child can never be registered —
		// the bare id stays permanently claimed by the superseded generation.
		const sameFamily = scoped && existingBare !== undefined && collectAgentFamily(registry, ownerId).has(fsId);
		const staleSameFamily =
			sameFamily && existingBare?.sessionFile !== null && existingBare?.sessionFile !== sessionFile;
		let id =
			scoped && existingBare && (!sameFamily || staleSameFamily) ? qualifyPersistedAgentId(ownerId, fsId) : fsId;
		const existing = id === fsId ? existingBare : registry.get(id);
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
		const replaceable = replaceableParkedRef(existing, rootSessionFile);
		if (existing && !replaceable) {
			// A fork can copy a live idle or killed transcript without detaching its
			// source ref. The copy keeps the source transcript's header id; a
			// separately created same-id agent does not. Report only proven copies,
			// and never replace the live owner.
			if (
				existing.kind === "sub" &&
				existing.sessionFile !== null &&
				existing.sessionFile !== sessionFile &&
				(existing.status === "idle" || existing.status === "aborted")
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
			if (existing.sessionFile === sessionFile) {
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
			// Probed only here, for a transcript this scan may register: the probe
			// is an awaited filesystem call, and a registered ref needs no answer from it.
			const tombstoned = await transcriptTombstoned(sessionFile);
			if (!shouldContinue()) return;
			const nestedPatchPaths = nestedPatchFiles(dir, fsId, await readNestedPatchNames());
			const [metadata, rootId] = await Promise.all([
				rosterMetadata(sessionFile, nestedPatchPaths, storage, registry instanceof AgentRegistry),
				rootSessionId(),
			]);
			clock.lastYield = performance.now();
			if (!shouldContinue()) return;
			// Metadata reads yield, and a session can take this journal while
			// they do: a resume claims its file before it registers its agent.
			// A parked ref derived from the answer this iteration started with
			// would be a phantom on a live session, and `owned` below would
			// latch it, so later scans keep it instead of replacing it. Ask
			// again, as late as anything is derived from the answer, and
			// register on a free answer with nothing awaited in between.
			const registerLiveness = sessionJournalLiveness(sessionFile);
			if (registerLiveness !== "free") {
				await takeLiveJournal(name, sessionFile, registerLiveness);
				continue;
			}
			// A spawn may claim the id while this scan is inspecting the file;
			// never replace that live generation with a transcript-derived
			// parked ref.
			const current = registry.get(id);
			// `existingBare` was read before this function's own await points
			// (the tombstone check above, and this metadata read), so a
			// CONCURRENT scan — this session's own, or an unrelated one under a
			// different `ownerId` — can register the SAME bare id in the
			// meantime: both scans then reach here having chosen `id === fsId`.
			// Recursing into descendants below under an id this scan never
			// actually claimed would graft them onto the WINNING scan's family
			// instead of just losing the bare slot; retry once under this
			// scan's own disambiguated key rather than accepting that. Scoped
			// scans only: an un-scoped caller's lookups never resolve a
			// qualified key, so retrying under one here would only orphan this
			// entry instead of leaving it as the ordinary lost race the
			// exact-generation registration below already handles.
			// `expected === null` only: `existing` (and so `expected`) was a
			// real ref means this is the ordinary `replaceable` supersession
			// path, which must run its own CAS against that specific ref, not
			// this fallback for a bare id we upfront believed was free.
			if (
				scoped &&
				expected === null &&
				id === fsId &&
				current !== undefined &&
				current.sessionFile !== sessionFile
			) {
				id = qualifyPersistedAgentId(ownerId, fsId);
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
					activity: metadata.activity,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
					history: { ...metadata.history, rootSessionId: rootId },
					status: tombstoned ? ("aborted" as const) : ("parked" as const),
					// A kill of the parked agent writes its sidecar beside the transcript this storage holds.
					storage,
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
					if (metadata.deferred && registry instanceof AgentRegistry) {
						deferPersistedMetadata(ref, { registry, storage, sessionFile, nestedPatchPaths });
					}
				}
			}
		}
		// A transcript stem is not proof of a child directory: "." and ".."
		// revisit ancestors, and symlinks can point back into the same tree.
		// The directory is named after the on-disk stem (`fsId`), not the
		// possibly-qualified registry id.
		await registerChildrenOf(fsId, id);
	}
}
