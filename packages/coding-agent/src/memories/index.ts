import type { Database } from "bun:sqlite";
import { errorDisplayText } from "@oh-my-pi/pi-ai/error";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AgentMessage, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import {
	type ApiKey,
	type AssistantMessage,
	type CacheRetention,
	completeSimple,
	Effort,
	type Model,
	retryTransientCompletion,
} from "@oh-my-pi/pi-ai";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	getAgentDbPath,
	getMemoriesDir,
	isEnoent,
	isRecord,
	logger,
	parseJsonlLenient,
	prompt,
	readFileRange,
	stringifyDeepJson,
} from "@oh-my-pi/pi-utils";
import {
	applyEntryPatches,
	type EntryPatchRecord,
	entryPatchMarkerAt,
	entryPatchRecordsIn,
	isEntryPatchRecord,
} from "@oh-my-pi/pi-utils/entry-patches";

import { cfgOffline } from "../config/auxiliary-model-policy";
import { type ModelRegistry, probeModelApiKey } from "../config/model-registry";
import { formatModelRoleAlias } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { redactMemorySecrets as redactSecrets } from "../memory-backend/redact";
import type { MemoryBackendSaveInput, MemoryBackendSaveResult } from "../memory-backend/types";
import consolidationTemplate from "../prompts/memories/consolidation.md" with { type: "text" };
import consolidationSystemTemplate from "../prompts/memories/consolidation_system.md" with { type: "text" };
import readPathTemplate from "../prompts/memories/read-path.md" with { type: "text" };
import stageOneInputTemplate from "../prompts/memories/stage_one_input.md" with { type: "text" };
import stageOneSystemTemplate from "../prompts/memories/stage_one_system.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { journalCompletion } from "../session/model-usage-journal";
import { resolveTypedModelSelector } from "../session/retry-fallback-chains";
import { transcriptByteChunks } from "../session/session-loader";
import {
	defaultSessionStorage,
	FileSessionStorage,
	readStoredSlices,
	readStoredText,
	retryRacedRead,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageStat,
} from "../session/session-storage";
import {
	claimStage1Jobs,
	clearMemoryData as clearMemoryDataInDb,
	closeMemoryDb,
	enqueueGlobalWatermark,
	findThreadIdentitiesByRolloutPath,
	heartbeatGlobalJob,
	listRecentThreads,
	listStage1OutputsForGlobal,
	type MemoryThread,
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	markGlobalPhase2Succeeded,
	markStage1Failed,
	markStage1SucceededNoOutput,
	markStage1SucceededWithOutput,
	normalizeScopeCwd,
	openMemoryDb,
	type Stage1Claim,
	type Stage1OutputRow,
	type ThreadIdentity,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "./storage";

import {
	cfgMemoriesFallbackTokenLimit,
	cfgMemoriesMaxRawMemoriesForGlobal,
	cfgMemoriesMaxRolloutAgeDays,
	cfgMemoriesMaxRolloutsPerStartup,
	cfgMemoriesMinRolloutIdleHours,
	cfgMemoriesPhase1InputTokenLimit,
	cfgMemoriesPhase2HeartbeatSeconds,
	cfgMemoriesPhase2LeaseSeconds,
	cfgMemoriesPhase2RetryDelaySeconds,
	cfgMemoriesRolloutPayloadPercent,
	cfgMemoriesStage1Concurrency,
	cfgMemoriesStage1LeaseSeconds,
	cfgMemoriesStage1RetryDelaySeconds,
	cfgMemoriesSummaryInjectionTokenLimit,
	cfgMemoriesThreadScanLimit,
} from "./settings";
import { cfgMemoryBackend } from "../memory-backend/settings";

interface MemoryRuntimeConfig {
	enabled: boolean;
	maxRolloutsPerStartup: number;
	maxRolloutAgeDays: number;
	minRolloutIdleHours: number;
	threadScanLimit: number;
	maxRawMemoriesForGlobal: number;
	stage1Concurrency: number;
	stage1LeaseSeconds: number;
	stage1RetryDelaySeconds: number;
	phase2LeaseSeconds: number;
	phase2RetryDelaySeconds: number;
	phase2HeartbeatSeconds: number;
	rolloutPayloadPercent: number;
	phase1InputTokenLimit: number;
	fallbackTokenLimit: number;
	summaryInjectionTokenLimit: number;
}

interface Stage1Stats {
	claimed: number;
	succeeded: number;
	succeededNoOutput: number;
	failed: number;
	produced: number;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

interface Stage1OutputSchema {
	raw_memory: string;
	rollout_summary: string;
	rollout_slug: string | null;
}

interface ConsolidationSkillFileSchema {
	path: string;
	content: string;
}

interface ConsolidationSkillSchema {
	name: string;
	content?: string;
	scripts?: ConsolidationSkillFileSchema[];
	templates?: ConsolidationSkillFileSchema[];
	examples?: ConsolidationSkillFileSchema[];
}
interface ConsolidationOutputSchema {
	memory_md: string;
	memory_summary: string;
	skills: ConsolidationSkillSchema[];
}

/**
 * Start the background memory startup pipeline.
 *
 * Skips for ephemeral sessions, subagent sessions, disabled settings, or DB failures.
 */
export function startMemoryStartupTask(options: {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
}): void {
	const { session, settings, modelRegistry, agentDir, taskDepth } = options;
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return;
	if (taskDepth > 0) return;
	if (!session.sessionManager.getSessionFile()) return;

	const dbPath = getAgentDbPath(agentDir);
	try {
		const db = openMemoryDb(dbPath);
		closeMemoryDb(db);
	} catch (error) {
		logger.debug("Memory startup skipped: state DB unavailable", { error: String(error) });
		return;
	}

	const signal = session.beginLocalMemoryStartup?.() ?? new AbortController().signal;
	void runMemoryStartup({ session, settings, modelRegistry, agentDir, config: cfg, signal })
		.catch(error => {
			if (!signal.aborted) logger.warn("Memory startup failed", { error: String(error) });
		})
		.finally(() => session.endLocalMemoryStartup?.(signal));
}

interface MemoryInstructionSession {
<<<<<<< HEAD
	sessionManager: Pick<
		AgentSession["sessionManager"],
		"getSessionFile" | "getBranch" | "appendCustomEntry" | "getSessionId"
	>;
||||||| 571236a1085b
	sessionManager: Pick<AgentSession["sessionManager"], "getSessionFile" | "getBranch" | "appendCustomEntry">;
=======
	sessionManager: Pick<AgentSession["sessionManager"], "getSessionFile" | "appendCustomEntry" | "getBranchView">;
>>>>>>> 0937feb22ad2
	agent?: { state: { messages: readonly unknown[] } };
}

/**
 * A host whose base prompt rebuild publishes a startup summary in the rebuild's own commit. It states so with
 * `basePromptCommitHook`: a rebuild from before the hook would ignore it, and the summary would never be written.
 */
interface MemoryStartupCommitSession extends MemoryInstructionSession {
	/** `refreshBaseSystemPrompt` runs `onCommit` in its commit, just before the prompt changes. */
	readonly basePromptCommitHook: true;
	readonly isStreaming: boolean;
	/** Whether nothing binds the prompt yet: the transcript holds no reply, and no primary model call captured it. */
	readonly promptUnanswered: boolean;
	/** Whether the base withholds a change from the model: a held settings rebuild, or a kept restored prompt. */
	readonly withholdsPromptChange: boolean;
	runToolRegistryMutation<T>(mutation: () => Promise<T>): Promise<T>;
	refreshBaseSystemPrompt(
		commitIf?: () => boolean,
		options?: { onCommit?: () => void; preserveHeldSettings?: boolean },
	): Promise<void>;
}

/** Any other host gets the summary in its cache and record at once, and rebuilds its prompt itself. */
interface MemoryStartupWriteSession extends MemoryInstructionSession {
	readonly basePromptCommitHook?: undefined;
}

type MemoryStartupSession = MemoryStartupCommitSession | MemoryStartupWriteSession;

/**
 * Custom session entry holding a {@link MemorySnapshot}: the consolidated memory the session's prompt was built from,
 * so a resumed process reuses it instead of rereading files another session may have changed. An entry without one
 * (`/memory clear`) ends the recorded snapshot.
 */
const MEMORY_SNAPSHOT_ENTRY_TYPE = "memory-snapshot";

/** With the memory root it was read under: a session moved to another project must not reuse it. */
interface MemorySnapshot extends MemoryToolDeveloperInstructionsSnapshot {
	root: string;
}

interface MemoryToolDeveloperInstructionsSnapshot {
	summary: string;
	learned: string;
}

// The first user message means a request was built from the current prompt,
// and any signed thinking it returns is bound to that prompt.
function memoryConversationStarted(session: MemoryInstructionSession): boolean {
	return (session.agent?.state.messages.length ?? 0) > 0;
}

<<<<<<< HEAD
interface MemoryCacheKey {
||||||| 571236a1085b
interface CachedMemoryToolDeveloperInstructions {
=======
/** A session's consolidated memory, read once per session file ({@link buildMemoryToolDeveloperInstructions}). */
interface CachedMemoryToolDeveloperInstructions {
>>>>>>> 0937feb22ad2
	sessionFile: string | undefined;
	root: string;
	sessionId: string;
}

interface CachedMemoryToolDeveloperInstructions {
	key: MemoryCacheKey;
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined;
}

const memoryToolDeveloperInstructionsBySession = new WeakMap<
	MemoryInstructionSession,
	CachedMemoryToolDeveloperInstructions
>();
const memoryToolDeveloperInstructionsByRoot = new Map<string, MemoryToolDeveloperInstructionsSnapshot | undefined>();
/** The startup's not yet published entry, visible only to the prompt rebuild that may publish it. */
const startupCandidate = new AsyncLocalStorage<{
	session: MemoryInstructionSession;
	entry: CachedMemoryToolDeveloperInstructions;
}>();
/** Clears of each session's memory: an adoption read before a clear must not publish after it. */
const memoryClears = new WeakMap<MemoryInstructionSession, number>();

function getMemoryCacheKey(session: MemoryInstructionSession, root: string): MemoryCacheKey {
	return {
		sessionFile: session.sessionManager.getSessionFile() ?? undefined,
		root,
		sessionId: session.sessionManager.getSessionId(),
	};
}

function sameMemoryCacheKey(a: MemoryCacheKey, b: MemoryCacheKey): boolean {
	return a.sessionFile === b.sessionFile && a.root === b.root && a.sessionId === b.sessionId;
}

function isMemorySnapshot(value: unknown): value is MemorySnapshot {
	return (
		isRecord(value) &&
		typeof value.root === "string" &&
		typeof value.summary === "string" &&
		typeof value.learned === "string"
	);
}

/**
 * The snapshot the branch's newest record holds for `root`. An empty record, which `clear` writes, and one of another
 * root hold none.
 */
export function recordedMemorySnapshot(
	sessionManager: Pick<AgentSession["sessionManager"], "getBranchView">,
	root: string,
): MemoryToolDeveloperInstructionsSnapshot | undefined {
	const branch = sessionManager.getBranchView();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "custom" || entry.customType !== MEMORY_SNAPSHOT_ENTRY_TYPE) continue;
		const data = entry.data;
		if (!isMemorySnapshot(data) || data.root !== root) return undefined;
		return { summary: data.summary, learned: data.learned };
	}
	return undefined;
}

async function readMemoryToolDeveloperInstructionsSnapshot(
	memoryRoot: string,
	settings: Settings,
): Promise<MemoryToolDeveloperInstructionsSnapshot | undefined> {
	if (cfgMemoryBackend.get(settings) !== "local") return undefined;

	let summary = "";
	try {
		summary = (await Bun.file(path.join(memoryRoot, "memory_summary.md")).text()).trim();
	} catch {
		// Missing or unreadable summary — injection is best-effort; fall through
		// so any captured lessons still surface on their own.
	}
	const learned = await readLearnedLessons(memoryRoot);
	return { summary, learned };
}

function renderMemoryToolDeveloperInstructionsSnapshot(
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
	toolRefs: Readonly<Record<string, string>>,
): string | undefined {
	if (!snapshot) return undefined;
	if (cfgMemoryBackend.get(settings) !== "local") return undefined;
	if (!snapshot.summary && !snapshot.learned) return undefined;

	const limit = cfgMemoriesSummaryInjectionTokenLimit.get(settings);
	const summaryOut = snapshot.summary ? truncateByApproxTokens(snapshot.summary, limit).trim() : "";
	// Lessons share ONE injection budget with the summary so the combined block
	// stays within `summaryInjectionTokenLimit` (~4 chars/token, matching
	// truncateByApproxTokens). With no summary, lessons get the whole budget.
	// Clamp to 0: truncateByApproxTokens appends a marker, so a truncated summary
	// can exceed `limit * 4` chars and drive the remainder negative — when the
	// summary already fills the budget, lessons are simply dropped.
	const learnedBudget = Math.max(0, limit - Math.ceil(summaryOut.length / 4));
	const learnedOut =
		snapshot.learned && learnedBudget > 0 ? truncateByApproxTokens(snapshot.learned, learnedBudget).trim() : "";
	if (!summaryOut && !learnedOut) return undefined;

	return prompt.render(readPathTemplate, {
		memory_summary: summaryOut,
		learned: learnedOut,
		toolRefs,
	});
}

<<<<<<< HEAD
function cacheMemoryToolDeveloperInstructions(
	session: MemoryInstructionSession,
	key: MemoryCacheKey,
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
): string | undefined {
	const value = renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
	memoryToolDeveloperInstructionsBySession.set(session, { key, snapshot, value });
	return value;
}

||||||| 571236a1085b
function cacheMemoryToolDeveloperInstructions(
	session: MemoryInstructionSession,
	sessionFile: string | undefined,
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
): string | undefined {
	const value = renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
	memoryToolDeveloperInstructionsBySession.set(session, { sessionFile, snapshot, value });
	return value;
}

=======
>>>>>>> 0937feb22ad2
/**
 * Drop the per-session memory instruction snapshot after explicit memory state
 * changes that must affect the active conversation immediately, such as
 * `/memory clear`.
 */
export function clearMemoryToolDeveloperInstructionsCache(session: MemoryInstructionSession | undefined): void {
	if (!session) return;
	memoryToolDeveloperInstructionsBySession.delete(session);
	memoryClears.set(session, (memoryClears.get(session) ?? 0) + 1);
	// An empty record ends the recorded snapshot, so a resumed process rereads the files.
	session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE);
}

/** The snapshot a startup adopts, and the same snapshot again when it differs from the session's record. */
function startupSnapshot(
	session: MemoryInstructionSession,
	root: string,
	sessionFile: string | undefined,
	cached: CachedMemoryToolDeveloperInstructions | undefined,
	current: MemoryToolDeveloperInstructionsSnapshot | undefined,
): {
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined;
	record: MemoryToolDeveloperInstructionsSnapshot | undefined;
} {
	// This session's own record comes first: the per-root baseline is shared, and another session under
	// the same root may have replaced it since this session's first build. An empty record (after `clear`) holds none.
	const recorded = recordedMemorySnapshot(session.sessionManager, root);
	const cachedLearned = cached && cached.sessionFile === sessionFile ? cached.snapshot?.learned : undefined;
	const learned = recorded?.learned ?? cachedLearned ?? memoryToolDeveloperInstructionsByRoot.get(root)?.learned ?? "";
	const snapshot = current ? { summary: current.summary, learned } : undefined;
	// Record only a change: the first build may have recorded this snapshot under the pre-session cache key.
	const changed = recorded?.summary !== snapshot?.summary || recorded?.learned !== snapshot?.learned;
	return { snapshot, record: changed ? snapshot : undefined };
}

/**
 * Refresh the active session's consolidated-memory snapshot after startup maintenance.
 *
 * Startup may finish after the first prompt build and write `memory_summary.md`.
 * The session adopts that summary only while its prompt is unbound: once a
 * request went out, signed thinking is bound to the prompt it carried, so the
 * new summary waits for the next session, whose cache key (session file, root
 * and session id) differs.
 * It must not reread `learned.md`, because a `learn` call racing with startup
 * belongs to the next session's memory prompt, not the active prompt-cache prefix.
 */
export async function refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
	session: MemoryStartupSession,
	agentDir: string,
	cwd: string,
	settings: Settings,
	isActive: () => boolean = () => true,
): Promise<void> {
	if (session.basePromptCommitHook) {
		await adoptStartupSummaryInPromptCommit(session, agentDir, cwd, settings, isActive);
		return;
	}
	if (memoryConversationStarted(session)) return;
	const root = getMemoryRoot(agentDir, cwd);
	const key = getMemoryCacheKey(session, root);
	const cached = memoryToolDeveloperInstructionsBySession.get(session);
	const current = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
<<<<<<< HEAD
	if (memoryConversationStarted(session) || !sameMemoryCacheKey(key, getMemoryCacheKey(session, root))) return;
	// This session's own record comes first: the per-root baseline is shared, and another session under
	// the same root may have replaced it since this session's first build.
	const recorded = readPersistedMemoryToolDeveloperInstructionsSnapshot(session, root);
	const cachedLearned = cached && sameMemoryCacheKey(cached.key, key) ? cached.snapshot?.learned : undefined;
	const learned = recorded?.learned ?? cachedLearned ?? memoryToolDeveloperInstructionsByRoot.get(root)?.learned ?? "";
	const snapshot = current ? { summary: current.summary, learned } : undefined;
	// Record only a change: the first build may have recorded this snapshot under the pre-session cache key.
	if (snapshot && (recorded?.summary !== snapshot.summary || recorded?.learned !== snapshot.learned)) {
		session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...snapshot });
	}
	cacheMemoryToolDeveloperInstructions(session, key, snapshot, settings);
||||||| 571236a1085b
	if (memoryConversationStarted(session)) return;
	// This session's own record comes first: the per-root baseline is shared, and another session under
	// the same root may have replaced it since this session's first build.
	const recorded = readPersistedMemoryToolDeveloperInstructionsSnapshot(session, root);
	const cachedLearned = cached && cached.sessionFile === sessionFile ? cached.snapshot?.learned : undefined;
	const learned = recorded?.learned ?? cachedLearned ?? memoryToolDeveloperInstructionsByRoot.get(root)?.learned ?? "";
	const snapshot = current ? { summary: current.summary, learned } : undefined;
	// Record only a change: the first build may have recorded this snapshot under the pre-session cache key.
	if (snapshot && (recorded?.summary !== snapshot.summary || recorded?.learned !== snapshot.learned)) {
		session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...snapshot });
	}
	cacheMemoryToolDeveloperInstructions(session, sessionFile, snapshot, settings);
=======
	if (memoryConversationStarted(session)) return;
	const { snapshot, record } = startupSnapshot(session, root, sessionFile, cached, current);
	if (record) session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...record });
	memoryToolDeveloperInstructionsBySession.set(session, { sessionFile, snapshot });
}

/**
 * Adopts the summary only while no request has bound the prompt and the session's memory was not cleared since the
 * summary was read. Only the prompt rebuild's render reads it; the cache entry, the `memory-snapshot` record, the
 * advisors' memory block and the prompt change together in that rebuild's commit, and a summary that does not commit
 * changes none of them.
 */
async function adoptStartupSummaryInPromptCommit(
	session: MemoryStartupCommitSession,
	agentDir: string,
	cwd: string,
	settings: Settings,
	isActive: () => boolean,
): Promise<void> {
	const root = getMemoryRoot(agentDir, cwd);
	const sessionFile = getMemoryInstructionSessionFile(session);
	const clears = memoryClears.get(session) ?? 0;
	// A prompt still being prepared may carry a per-turn override built on the current prompt before its request
	// captures the prompt, and a direct prompt reads the prompt before it marks the capture.
	const adoptable = () =>
		isActive() &&
		session.promptUnanswered &&
		!session.isStreaming &&
		(memoryClears.get(session) ?? 0) === clears &&
		getMemoryInstructionSessionFile(session) === sessionFile;
	if (!adoptable()) return;
	const current = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
	await session.runToolRegistryMutation(async () => {
		if (!adoptable()) return;
		const cached = memoryToolDeveloperInstructionsBySession.get(session);
		const { snapshot, record } = startupSnapshot(session, root, sessionFile, cached, current);
		const entry = { sessionFile, snapshot };
		// The record goes first: its append can throw, and a throw must leave everything as it was.
		const onCommit = () => {
			if (record) session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...record });
			memoryToolDeveloperInstructionsBySession.set(session, entry);
		};
		// A held settings change goes in through a nested rebuild with a commit of its own, which in the candidate's
		// scope would carry the summary without its record: the adoption keeps the change held, and a rebuild outside
		// that scope takes it in once the summary is committed.
		await startupCandidate.run({ session, entry }, () =>
			session.refreshBaseSystemPrompt(adoptable, { onCommit, preserveHeldSettings: true }),
		);
		if (session.withholdsPromptChange) await session.refreshBaseSystemPrompt(adoptable);
	});
>>>>>>> 0937feb22ad2
}

/**
 * Build memory usage instructions for prompt injection.
 *
 * `cwd` is the session's project directory, the same scope consolidation and
 * `learn` write to; never `settings.getCwd()`, which an embedding host may pin
 * to one directory for sessions spanning several projects.
 *
 * A session reads its consolidated memory once per session file, so the prompt
 * keeps its bytes; each build renders it under the live
 * `memories.summaryInjectionTokenLimit`, whose change a bound prompt holds as it
 * holds any setting its build reads.
 *
 * `toolRefs` holds the tools the session can call, as `promptToolRefs` names
 * them; the instructions name a tool only when it holds it.
 */
export async function buildMemoryToolDeveloperInstructions(
	agentDir: string,
	cwd: string,
	settings: Settings,
	session?: MemoryInstructionSession,
	toolRefs: Readonly<Record<string, string>> = {},
): Promise<string | undefined> {
	return (await readMemoryToolDeveloperInstructions(agentDir, cwd, settings, session))(toolRefs);
}

/**
 * {@link buildMemoryToolDeveloperInstructions} as one read of the memory: renders of it for different tools (a
 * session's, its advisors') all show what that read found.
 */
export async function readMemoryToolDeveloperInstructions(
	agentDir: string,
	cwd: string,
	settings: Settings,
	session?: MemoryInstructionSession,
): Promise<(toolRefs: Readonly<Record<string, string>>) => string | undefined> {
	const snapshot = await memoryToolDeveloperInstructionsSnapshot(getMemoryRoot(agentDir, cwd), settings, session);
	return toolRefs => renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings, toolRefs);
}

async function memoryToolDeveloperInstructionsSnapshot(
	root: string,
	settings: Settings,
	session: MemoryInstructionSession | undefined,
): Promise<MemoryToolDeveloperInstructionsSnapshot | undefined> {
	if (!session) {
		const snapshot = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
		memoryToolDeveloperInstructionsByRoot.set(root, snapshot);
		return snapshot;
	}

<<<<<<< HEAD
	const key = getMemoryCacheKey(session, root);
||||||| 571236a1085b
	const sessionFile = getMemoryInstructionSessionFile(session);
=======
	const sessionFile = getMemoryInstructionSessionFile(session);
	const candidate = startupCandidate.getStore();
	if (candidate?.session === session && candidate.entry.sessionFile === sessionFile) {
		return candidate.entry.snapshot;
	}
>>>>>>> 0937feb22ad2
	const cached = memoryToolDeveloperInstructionsBySession.get(session);
<<<<<<< HEAD
	if (cached && sameMemoryCacheKey(cached.key, key)) return cached.value;
||||||| 571236a1085b
	if (cached && cached.sessionFile === sessionFile) return cached.value;
=======
	if (cached && cached.sessionFile === sessionFile) {
		return cached.snapshot;
	}
>>>>>>> 0937feb22ad2

	const persisted = recordedMemorySnapshot(session.sessionManager, root);
	const snapshot = persisted ?? (await readMemoryToolDeveloperInstructionsSnapshot(root, settings));
	if (!persisted) {
		// The per-root baseline is shared across sessions: only a fresh read of the files may set it, never one
		// session's recorded snapshot.
		memoryToolDeveloperInstructionsByRoot.set(root, snapshot);
		if (!sameMemoryCacheKey(key, getMemoryCacheKey(session, root))) {
			return renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
		}
		if (snapshot) {
			session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...snapshot });
		}
	}
<<<<<<< HEAD
	return cacheMemoryToolDeveloperInstructions(session, key, snapshot, settings);
||||||| 571236a1085b
	// The per-root baseline is shared across sessions: only a fresh read of the files may set it, never one
	// session's recorded snapshot.
	if (!persisted) memoryToolDeveloperInstructionsByRoot.set(root, snapshot);
	return cacheMemoryToolDeveloperInstructions(session, sessionFile, snapshot, settings);
=======
	// The per-root baseline is shared across sessions: only a fresh read of the files may set it, never one
	// session's recorded snapshot.
	if (!persisted) memoryToolDeveloperInstructionsByRoot.set(root, snapshot);
	memoryToolDeveloperInstructionsBySession.set(session, { sessionFile, snapshot });
	return snapshot;
>>>>>>> 0937feb22ad2
}

/**
 * Clear the persisted memory state and generated artifacts of one project.
 */
export async function clearMemoryData(agentDir: string, cwd: string): Promise<void> {
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		clearMemoryDataInDb(db, cwd);
	} finally {
		closeMemoryDb(db);
	}
	await fs.rm(getMemoryRoot(agentDir, cwd), { recursive: true, force: true });
}

/**
 * Force-enqueue global consolidation maintenance work.
 */
export function enqueueMemoryConsolidation(agentDir: string, cwd: string, sourceUpdatedAt = unixNow()): void {
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		enqueueGlobalWatermark(db, sourceUpdatedAt, cwd, { forceDirtyWhenNotAdvanced: true });
	} finally {
		closeMemoryDb(db);
	}
}

interface MemoryStartupOptions {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	config: MemoryRuntimeConfig;
	signal: AbortSignal;
}

function isMemoryStartupActive(options: MemoryStartupOptions): boolean {
	return !options.signal.aborted && !options.session.isDisposed && cfgMemoryBackend.get(options.settings) === "local";
}

async function runMemoryStartup(options: MemoryStartupOptions): Promise<void> {
	if (!isMemoryStartupActive(options)) return;
	// A transcript that held messages when the startup began (a resumed one, or one whose memory backend was switched
	// to local) may hold a request an earlier process sent, which nothing records: the startup leaves the prompt of
	// such a session alone while its transcript still holds messages.
	const startedWithMessages = memoryConversationStarted(options.session);
	await runPhase1(options);
	if (!isMemoryStartupActive(options)) return;
	await runPhase2(options);
	if (!isMemoryStartupActive(options)) return;
	await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
		options.session,
		options.agentDir,
		options.session.sessionManager.getCwd(),
		options.settings,
		() => !(startedWithMessages && memoryConversationStarted(options.session)) && isMemoryStartupActive(options),
	);
	// A host without the commit hook got the summary written at once and rebuilds its prompt now.
	if (options.session.basePromptCommitHook || !isMemoryStartupActive(options)) return;
	if (memoryConversationStarted(options.session)) return;
	await options.session.proposeHeadRefresh?.();
}

async function runPhase1(options: MemoryStartupOptions): Promise<void> {
	if (!isMemoryStartupActive(options)) return;
	const { session, modelRegistry, agentDir, config } = options;
	const db = openMemoryDb(getAgentDbPath(agentDir));
	const nowSec = unixNow();
	const workerId = `memory-${process.pid}`;
	const memoryRoot = getMemoryRoot(agentDir, session.sessionManager.getCwd());
	const currentThreadId = session.sessionManager.getSessionId();

	try {
		const threads = await collectThreads(session, currentThreadId, db);
		if (!isMemoryStartupActive(options)) return;
		upsertThreads(db, threads);
		const restated = await restatThreads(listRecentThreads(db, config.threadScanLimit));
		if (!isMemoryStartupActive(options)) return;
		upsertThreads(db, restated);

		const phase1Model = await resolveMemoryModel({
			modelRegistry,
			session,
			fallbackRole: "default",
		});
		if (!phase1Model) {
			logger.debug("Phase1 skipped: no model available");
			return;
		}
		const phase1ApiKey = await probeModelApiKey(modelRegistry, phase1Model, session.sessionId);
		if (!phase1ApiKey) {
			logger.debug("Phase1 skipped: no API key for phase1 model", {
				provider: phase1Model.provider,
				model: phase1Model.id,
			});
			return;
		}

		if (!isMemoryStartupActive(options)) return;
		const claims = claimStage1Jobs(db, {
			nowSec,
			threadScanLimit: config.threadScanLimit,
			maxRolloutsPerStartup: config.maxRolloutsPerStartup,
			maxRolloutAgeDays: config.maxRolloutAgeDays,
			minRolloutIdleHours: config.minRolloutIdleHours,
			leaseSeconds: config.stage1LeaseSeconds,
			runningConcurrencyCap: config.stage1Concurrency,
			workerId,
			excludeThreadIds: currentThreadId ? [currentThreadId] : [],
		});
		if (claims.length === 0) return;

		const stats: Stage1Stats = {
			claimed: claims.length,
			succeeded: 0,
			succeededNoOutput: 0,
			failed: 0,
			produced: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		await runWithConcurrency(claims, config.stage1Concurrency, async claim => {
			if (!isMemoryStartupActive(options)) return;
			if (cfgOffline.get(session.settings) && session.model?.provider !== phase1Model.provider) {
				markStage1Failed(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					retryDelaySeconds: config.stage1RetryDelaySeconds,
					reason: "Memory model provider differs from the active session provider",
					nowSec: unixNow(),
				});
				return;
			}
			const result = await runStage1Job({
				claim,
				model: phase1Model,
				session,
				apiKey: modelRegistry.resolver(phase1Model, session.sessionId),
				sessionId: session.sessionId,
				modelMaxTokens: computeModelTokenBudget(phase1Model, config),
				config,
				storage: session.sessionManager.getStorage(),
				metadata: session.agent?.metadataForProvider(phase1Model.provider),
				signal: options.signal,
			});
			if (!isMemoryStartupActive(options)) return;

			if (result.kind === "failed") {
				logger.error("Memory phase1 stage1 job failed", {
					threadId: claim.threadId,
					rolloutPath: claim.rolloutPath,
					reason: result.reason,
				});
				markStage1Failed(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					retryDelaySeconds: config.stage1RetryDelaySeconds,
					reason: result.reason,
					nowSec: unixNow(),
				});
				stats.failed += 1;
				return;
			}

			if (result.kind === "no_output") {
				markStage1SucceededNoOutput(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					sourceUpdatedAt: claim.sourceUpdatedAt,
					nowSec: unixNow(),
					cwd: claim.cwd,
				});
				stats.succeededNoOutput += 1;
				return;
			}

			markStage1SucceededWithOutput(db, {
				threadId: claim.threadId,
				ownershipToken: claim.ownershipToken,
				sourceUpdatedAt: claim.sourceUpdatedAt,
				rawMemory: result.output.rawMemory,
				rolloutSummary: result.output.rolloutSummary,
				rolloutSlug: result.output.rolloutSlug,
				nowSec: unixNow(),
				cwd: claim.cwd,
			});
			stats.succeeded += 1;
			stats.produced += 1;
			if (result.usage) {
				stats.usage.input += result.usage.input;
				stats.usage.output += result.usage.output;
				stats.usage.cacheRead += result.usage.cacheRead;
				stats.usage.cacheWrite += result.usage.cacheWrite;
				stats.usage.total += result.usage.totalTokens || 0;
			}
		});

		logger.debug("Memory phase1 completed", {
			memoryRoot,
			claimed: stats.claimed,
			succeeded: stats.succeeded,
			succeededNoOutput: stats.succeededNoOutput,
			failed: stats.failed,
			produced: stats.produced,
			usage: stats.usage,
		});
	} finally {
		closeMemoryDb(db);
	}
}

async function runPhase2(options: MemoryStartupOptions): Promise<void> {
	if (!isMemoryStartupActive(options)) return;
	const { session, modelRegistry, agentDir, config } = options;
	const cwd = session.sessionManager.getCwd();
	const db = openMemoryDb(getAgentDbPath(agentDir));
	const nowSec = unixNow();
	const workerId = `memory-${process.pid}`;
	const memoryRoot = getMemoryRoot(agentDir, cwd);

	try {
		const claimResult = tryClaimGlobalPhase2Job(db, {
			workerId,
			leaseSeconds: config.phase2LeaseSeconds,
			nowSec,
			cwd,
		});
		if (claimResult.kind !== "claimed") return;

		const claim = claimResult.claim;
		const outputs = listStage1OutputsForGlobal(db, config.maxRawMemoriesForGlobal, cwd);
		const newWatermark = computeCompletionWatermark(claim.inputWatermark, outputs);

		await syncPhase2Artifacts(memoryRoot, outputs);
		if (!isMemoryStartupActive(options)) return;
		if (outputs.length === 0) {
			await cleanupConsolidatedArtifacts(memoryRoot);
			if (!isMemoryStartupActive(options)) return;
			const marked = markGlobalPhase2Succeeded(db, {
				ownershipToken: claim.ownershipToken,
				newWatermark,
				nowSec: unixNow(),
				cwd,
			});
			if (!marked) {
				logger.warn("Phase2 empty-input completion lost ownership", { memoryRoot });
			}
			return;
		}

		if (!isMemoryStartupActive(options)) return;
		const phase2Model = await resolveMemoryModel({
			modelRegistry,
			session,
			fallbackRole: "smol",
		});
		if (!phase2Model) {
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: "No model available for phase2",
				memoryRoot,
				cwd,
			});
			return;
		}
		const phase2ApiKey = await probeModelApiKey(modelRegistry, phase2Model, session.sessionId);
		if (!phase2ApiKey) {
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: "No API key available for phase2",
				memoryRoot,
				cwd,
			});
			return;
		}

		if (!isMemoryStartupActive(options)) return;
		let heartbeatLostOwnership = false;
		const heartbeat = setInterval(() => {
			if (!isMemoryStartupActive(options)) {
				clearInterval(heartbeat);
				return;
			}
			const ok = heartbeatGlobalJob(db, {
				ownershipToken: claim.ownershipToken,
				leaseSeconds: config.phase2LeaseSeconds,
				nowSec: unixNow(),
				cwd,
			});
			if (!ok) {
				heartbeatLostOwnership = true;
				clearInterval(heartbeat);
			}
		}, config.phase2HeartbeatSeconds * 1000);

		try {
			if (!isMemoryStartupActive(options)) return;
			if (cfgOffline.get(session.settings) && session.model?.provider !== phase2Model.provider) {
				throw new Error("Memory model provider differs from the active session provider");
			}
			const consolidated = await runConsolidationModel({
				memoryRoot,
				outputs,
				model: phase2Model,
				session,
				apiKey: modelRegistry.resolver(phase2Model, session.sessionId),
				sessionId: session.sessionId,
				metadata: session.agent?.metadataForProvider(phase2Model.provider),
				signal: options.signal,
			});
			if (!isMemoryStartupActive(options)) return;
			await applyConsolidation(memoryRoot, consolidated);
			if (!isMemoryStartupActive(options)) return;
			if (heartbeatLostOwnership) {
				throw new Error("Phase2 lease ownership lost before completion");
			}
			const marked = markGlobalPhase2Succeeded(db, {
				ownershipToken: claim.ownershipToken,
				newWatermark,
				nowSec: unixNow(),
				cwd,
			});
			if (!marked) {
				throw new Error("Phase2 could not mark success: ownership lost");
			}
		} catch (error) {
			if (!isMemoryStartupActive(options)) return;
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: String(error),
				memoryRoot,
				cwd,
				error,
			});
		} finally {
			clearInterval(heartbeat);
		}
	} finally {
		closeMemoryDb(db);
	}
}

function markPhase2FailureWithFallback(
	db: Database,
	params: {
		claim: { ownershipToken: string; inputWatermark: number };
		retryDelaySeconds: number;
		reason: string;
		memoryRoot: string;
		cwd: string;
		error?: unknown;
	},
): void {
	const { claim, retryDelaySeconds, reason, memoryRoot, cwd, error } = params;
	const nowSec = unixNow();
	const strictFailed = markGlobalPhase2Failed(db, {
		ownershipToken: claim.ownershipToken,
		retryDelaySeconds,
		reason,
		nowSec,
		cwd,
	});
	if (strictFailed) return;

	const unownedFailed = markGlobalPhase2FailedUnowned(db, {
		retryDelaySeconds,
		reason,
		nowSec,
		cwd,
	});
	if (!unownedFailed) {
		logger.warn("Phase2 could not mark failure (ownership lost and unowned fallback skipped)", {
			error: error ? String(error) : undefined,
			memoryRoot,
			reason,
			inputWatermark: claim.inputWatermark,
		});
	}
}

/**
 * The coarsest timestamp step of a filesystem a session may live on (FAT
 * records modification times in 2 s steps); it also covers a kernel's coarse
 * file clock running behind the wall clock.
 */
const FILE_TIMESTAMP_STEP_MS = 2_000;

/**
 * Past sessions in the current session's directory. They are read through the
 * current session's storage, where its sibling sessions live and which keeps
 * them as rows rather than files under `session.storage: sql`; stage 1 later
 * reads each claimed `rolloutPath` through the same storage. Each session's id
 * and cwd come from its stored bytes ({@link readStoredSlices},
 * {@link readStoredText}), never from the title slot SQL and Redis storage lay
 * over the first 256 of them for display.
 *
 * A session's header changes only with its file (a move rewrites it in place),
 * so with the memory store `db` a session whose thread row records the file's
 * current modification time, at full precision, and size takes its id and cwd
 * from that row (its cwd in normalized scope form); any other session has its
 * header read. A stamp taken within {@link FILE_TIMESTAMP_STEP_MS} of the
 * file's modification time is racy, as git calls an index entry racily clean:
 * a same-size rewrite in that step leaves both as they were. Such a stamp is
 * not recorded, so the next start reads that header again.
 *
 * @internal Exported for unit-testing.
 */
export async function collectThreads(
	session: AgentSession,
	currentThreadId?: string,
	db?: Database,
): Promise<MemoryThread[]> {
	const sessionDir = session.sessionManager.getSessionDir();
	const storage = session.sessionManager.getStorage();
	await storage.refresh?.({ dirs: [sessionDir] });
	const rolloutPaths = storage.listFilesSync(sessionDir, "*.jsonl");
	const known = db ? findThreadIdentitiesByRolloutPath(db, rolloutPaths) : undefined;
	const threads: MemoryThread[] = [];
	const stampTakenAtMs = Date.now();
	for (const fullPath of rolloutPaths) {
		let stat: SessionStorageStat;
		try {
			stat = storage.statSync(fullPath);
		} catch {
			continue;
		}
		const stored = known?.get(fullPath);
		const { id, cwd } =
			stored?.rolloutMtimeMs === stat.mtimeMs && stored.rolloutSize === stat.size
				? stored
				: await readSessionIdentity(storage, fullPath, stat);
		if (currentThreadId && id === currentThreadId) continue;
		threads.push({
			id,
			updatedAt: Math.floor(stat.mtimeMs / 1000),
			rolloutPath: fullPath,
			cwd,
			sourceKind: "cli",
			rolloutMtimeMs: stat.mtimeMs < stampTakenAtMs - FILE_TIMESTAMP_STEP_MS ? stat.mtimeMs : undefined,
			rolloutSize: stat.size,
		});
	}
	return threads;
}

<<<<<<< HEAD
/**
 * Threads whose session file's mtime differs from their row, carrying the new mtime.
 *
 * `collectThreads` only scans the starting session's own folder, so a session
 * resumed since its folder was last scanned keeps a stale `updated_at` and would
 * look idle to a startup in another project. Missing files keep their row.
 */
async function restatThreads(threads: MemoryThread[]): Promise<MemoryThread[]> {
	const restated = await Promise.all(
		threads.map(async thread => {
			try {
				const updatedAt = Math.floor((await fs.stat(thread.rolloutPath)).mtimeMs / 1000);
				return updatedAt === thread.updatedAt ? undefined : { ...thread, updatedAt };
			} catch {
				return undefined;
			}
		}),
	);
	return restated.filter(thread => thread !== undefined);
||||||| 571236a1085b
=======
async function readSessionIdentity(
	storage: SessionStorage,
	fullPath: string,
	stat: SessionStorageStat,
): Promise<ThreadIdentity> {
	let cwd = "";
	let id = path.basename(fullPath, ".jsonl");
	try {
		// Bounded head read: session files can grow to hundreds of MBs, but the
		// session header line always lives at line 1 (or line 2 after a title
		// slot). Reading a small head slice avoids full-file read and line-split
		// allocations on startup for every past session. If the candidate line
		// falls on the slice boundary, fall back to a full read. Both read the
		// stored bytes: the title slot a store lays over their head for display
		// can cover the stored header and show a later line's header instead.
		const HEAD_CAP = 64 * 1024;
		let isLarge = stat.size > HEAD_CAP;
		let fileText = isLarge
			? (await readStoredSlices(storage, fullPath, HEAD_CAP, 0))[0]
			: (await readStoredText(storage, fullPath)).text;
		let lines = fileText.split(/\r?\n/);
		let sawTitleSlot = false;
		for (let i = 0; i < lines.length; i++) {
			// If the slice was cut before this line terminated, fall back to full read
			if (isLarge && i === lines.length - 1) {
				fileText = (await readStoredText(storage, fullPath)).text;
				lines = fileText.split(/\r?\n/);
				isLarge = false;
			}
			const line = lines[i].trim();
			if (!line) continue;
			const parsed = parseJsonlLenient<Record<string, unknown>>(line);
			const header = Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : undefined;
			if (!sawTitleSlot && header?.type === "title") {
				sawTitleSlot = true;
				continue;
			}
			if (header?.type === "session") {
				if (typeof header.cwd === "string") cwd = header.cwd;
				if (typeof header.id === "string") id = header.id;
			}
			break;
		}
	} catch {
		// ignore malformed session files
	}
	return { id, cwd };
>>>>>>> 0937feb22ad2
}

function shouldPersistResponseItemForMemories(message: AgentMessage): boolean {
	const role = (message as { role: string }).role;
	if (role === "system" || role === "developer" || role === "user" || role === "assistant") {
		return true;
	}
	if (role !== "toolResult") return false;
	const toolName = (message as { toolName?: string }).toolName;
	if (toolName === "bash" || toolName === "eval" || toolName === "read" || toolName === "grep") {
		const text = extractMessageText(message);
		return text.length > 0 && text.length <= 32_000;
	}
	return false;
}

function extractPersistableMessages(payload: string, records: readonly EntryPatchRecord[]): AgentMessage[] {
	const rows = parseJsonlLenient(payload);
	if (!Array.isArray(rows)) return [];
	const entries: Record<string, unknown>[] = [];
	for (const row of rows) if (isRecord(row) && !isEntryPatchRecord(row)) entries.push(row);
	if (records.length > 0) applyEntryPatches<object>([...entries, ...records]);
	const messages: AgentMessage[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const maybeMessage = entry.message;
		if (!maybeMessage || typeof maybeMessage !== "object") continue;
		const message = maybeMessage as AgentMessage;
		if (!shouldPersistResponseItemForMemories(message)) continue;
		if (message.role !== "assistant") {
			messages.push(message);
			continue;
		}
		const content = message.content.some(block => block.type === "thinking" || block.type === "redactedThinking")
			? message.content.filter(block => block.type !== "thinking" && block.type !== "redactedThinking")
			: message.content;
		messages.push(
			content === message.content && !message.providerPayload
				? message
				: { ...message, content, providerPayload: undefined },
		);
	}
	return messages;
}

/**
 * Memory requests are one-shot: each sends a prompt built from one rollout (or
 * the current raw memories) and nothing reads its prefix again. A cache write
 * would only add the write premium on top of the input price, and Anthropic
 * OAuth would otherwise default it to the 1h tier (twice the input price).
 */
const MEMORY_CACHE_RETENTION: CacheRetention = "none";

/** Byte window used when streaming rollout head/tail for stage-1 input. */
const STAGE1_ROLLOUT_WINDOW_BYTES = 1024 * 1024;

/** A rollout's UTF-8 bytes, read by range. */
interface RolloutBytes {
	size: number;
	read(start: number, end: number): Promise<Uint8Array>;
}

/** Read every window through one held descriptor, including across an atomic path replacement. */
async function heldRolloutFile(handle: fs.FileHandle): Promise<RolloutBytes> {
	const { size } = await handle.stat();
	return { size, read: (start, end) => readFileRange(handle, start, end) };
}

/** The rollout's bytes from its start, read a window of {@link STAGE1_ROLLOUT_WINDOW_BYTES} at a time. */
async function* frontWindows(rollout: RolloutBytes): AsyncGenerator<Uint8Array> {
	for (let offset = 0; offset < rollout.size; offset += STAGE1_ROLLOUT_WINDOW_BYTES) {
		yield await rollout.read(offset, Math.min(rollout.size, offset + STAGE1_ROLLOUT_WINDOW_BYTES));
	}
}

/** Persistable messages from the end of the rollout, in reverse file order, read window by window. */
async function* persistableMessagesFromBack(
	rollout: RolloutBytes,
	records: readonly EntryPatchRecord[],
): AsyncGenerator<AgentMessage> {
	const decoder = new TextDecoder();
	let carry: Uint8Array | undefined;
	let end = rollout.size;
	while (end > 0) {
		const start = Math.max(0, end - STAGE1_ROLLOUT_WINDOW_BYTES);
		const window = await rollout.read(start, end);
		end = start;
		const bytes = carry ? Buffer.concat([window, carry]) : window;
		// Bytes before the first newline belong to a line that starts in an earlier window.
		const cut = start === 0 ? 0 : bytes.indexOf(0x0a) + 1;
		if (start > 0 && cut === 0) {
			carry = bytes;
			continue;
		}
		carry = cut > 0 ? bytes.subarray(0, cut) : undefined;
		const messages = extractPersistableMessages(decoder.decode(bytes.subarray(cut)), records);
		for (let i = messages.length - 1; i >= 0; i--) yield messages[i];
	}
}

/**
 * The complete lines of a rollout read as `chunks`, in file order, a window of
 * at most {@link STAGE1_ROLLOUT_WINDOW_BYTES} at a time; a record spanning
 * windows is carried until its newline, and a last line without one ends the
 * rollout.
 */
async function* rolloutLineWindows(
	chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
	let carry: Uint8Array | undefined;
	for await (const chunk of chunks) {
		for (let start = 0; start < chunk.byteLength; start += STAGE1_ROLLOUT_WINDOW_BYTES) {
			const window = chunk.subarray(start, start + STAGE1_ROLLOUT_WINDOW_BYTES);
			const bytes = carry ? Buffer.concat([carry, window]) : window;
			const cut = bytes.lastIndexOf(0x0a) + 1;
			carry = cut < bytes.length ? bytes.subarray(cut) : undefined;
			if (cut > 0) yield bytes.subarray(0, cut);
		}
	}
	if (carry) yield carry;
}

/** Persistable messages of a rollout read as `chunks`, in file order, with `records` applied. */
async function* persistableMessagesFromChunks(
	chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
	records: readonly EntryPatchRecord[],
): AsyncGenerator<AgentMessage> {
	const decoder = new TextDecoder();
	for await (const lines of rolloutLineWindows(chunks))
		yield* extractPersistableMessages(decoder.decode(lines), records);
}

/**
 * The `entry_patch` records of a rollout read as `chunks`, in file order. A
 * record sets fields on messages before it, so the messages are read after
 * every record is known. Only windows and lines that hold the record's custom
 * type are decoded and parsed: the scan reads the rollout but parses none of
 * its messages.
 */
async function rolloutPatchRecords(
	chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): Promise<EntryPatchRecord[]> {
	const decoder = new TextDecoder();
	const records: EntryPatchRecord[] = [];
	for await (const lines of rolloutLineWindows(chunks)) {
		if (entryPatchMarkerAt(lines) !== -1) records.push(...entryPatchRecordsIn(decoder.decode(lines)));
	}
	return records;
}

/**
 * A read of the rollout at `rolloutPath` from its start, each chunk hashed
 * into `read` (SHA-256) as it passes. With `sameAs`, the hex digest of an
 * earlier read of it, a read of another body (a full write that landed
 * between the two reads) throws {@link SessionReadConflictError} once its
 * chunks run out, so the caller reads the rollout again from its start.
 */
async function* hashedRolloutRead(
	rolloutPath: string,
	storage: SessionStorage,
	read: Bun.CryptoHasher,
	sameAs?: string,
): AsyncGenerator<Uint8Array> {
	for await (const chunk of transcriptByteChunks(rolloutPath, storage)) {
		read.update(chunk);
		yield chunk;
	}
	if (sameAs !== undefined && read.digest("hex") !== sameAs) throw new SessionReadConflictError(rolloutPath);
}

/** Each stage-1 run writes the rollout's messages again: a deep one skips the `JSON.stringify` that would fail on it. */
const STAGE1_MESSAGE_JSON = { probeDepth: true } as const;

/**
 * The stage-1 payload of the rollout whose persistable messages `messages`
 * gives in file order: the head, and when the whole does not fit, the tail,
 * read from the back windows of `rollout` (a file), or, with no file, kept
 * from `messages` as they pass: the newest, the fewest whose text reaches the
 * tail budget, as the back windows would give them.
 */
async function stage1Items(
	messages: AsyncIterable<AgentMessage>,
	tokenLimit: number,
	rollout?: { bytes: RolloutBytes; records: readonly EntryPatchRecord[] },
): Promise<string> {
	const maxChars = tokenLimit * 4;
	const headChars = Math.floor(maxChars * 0.6);
	const tailChars = maxChars - headChars;
	let head = "[";
	let truncated = false;
	// The kept newest messages are `newest` from index `oldest` on; `tailLength` is the
	// length of their text as the tail joins them: a `,` before each, and the closing `]`.
	const newest: string[] = [];
	let oldest = 0;
	let tailLength = 1;
	for await (const message of messages) {
		const json = stringifyDeepJson(message, STAGE1_MESSAGE_JSON)!;
		if (!truncated) {
			head += head.length === 1 ? json : `,${json}`;
			truncated = head.length > maxChars;
			// A file's tail is read from its end.
			if (truncated && rollout) break;
		}
		if (rollout) continue;
		newest.push(json);
		tailLength += json.length + 1;
		while (newest.length - oldest > 1 && tailLength - (newest[oldest].length + 1) >= tailChars) {
			tailLength -= newest[oldest].length + 1;
			oldest++;
		}
		// Let go of the dropped messages once they are most of the array.
		if (oldest > 64 && oldest * 2 > newest.length) {
			newest.splice(0, oldest);
			oldest = 0;
		}
	}
	if (!truncated) {
		const full = `${head}]`;
		if (full.length <= maxChars) return full;
	}
	let tail: string;
	if (rollout) {
		tail = "]";
		let exhausted = true;
		for await (const message of persistableMessagesFromBack(rollout.bytes, rollout.records)) {
			tail = `,${stringifyDeepJson(message, STAGE1_MESSAGE_JSON)}${tail}`;
			if (tail.length >= tailChars) {
				exhausted = false;
				break;
			}
		}
		// Every message consumed: the leading separator is really the array opener.
		if (exhausted) tail = `[${tail.slice(1)}`;
	} else {
		// A tail short of its budget holds every message: its leading separator is really the array opener.
		tail = `${tailLength < tailChars ? "[" : ","}${newest.slice(oldest).join(",")}]`;
	}
	return `${head.slice(0, headChars)}\n\n...[truncated]...\n\n${tail.slice(-tailChars)}`;
}

/**
 * Build the stage-1 `response_items_json` payload for a rollout file.
 *
 * Equivalent to `truncateByApproxTokens(JSON.stringify(persistableMessages), tokenLimit)` over the
 * rollout's messages with its `entry_patch` records applied. A first pass finds the records
 * (a record sets fields on messages before it, and an elide pass's
 * placeholder must reach the model in place of what it replaced). A file backend then reads byte
 * windows from the front and back only until the head and tail budgets fill, all through the one
 * descriptor it opened, so the records and the messages come from one file even when another is
 * renamed over its path between the passes. Any other storage
 * (`session.storage: sql`, Redis, an SDK backend) is read in one more pass from its start, through
 * `readChunks` where it has it, keeping the head and the newest messages that fill the tail:
 * separate window reads could join the head of one body to the tail of another that a rewrite put
 * in its place. A full rewrite between two chunks of one pass fails it, and one between the two
 * passes fails the second, which reads the whole rollout and compares its SHA-256 with the
 * first's; the passes then read the rollout again from its start. Peak memory includes the head
 * and tail budgets, a window, the largest single JSONL record (carried until its newline), and
 * all parsed patch records. The records term grows with the number and payload size of the
 * rollout's `entry_patch` records. A storage without chunked reads also holds the rollout's text
 * once, for both passes. The rollout is read through `storage`, where {@link collectThreads}
 * found it (the current session's).
 */
export async function buildStage1RolloutItems(
	rolloutPath: string,
	tokenLimit: number,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string> {
	// Opening throws for a missing rollout, matching the previous whole-file read failure.
	if (!(storage instanceof FileSessionStorage)) {
		await storage.load?.({ paths: [rolloutPath] });
		storage.statSync(rolloutPath);
		if (tokenLimit <= 0) return "";
		return retryRacedRead(async () => {
			// Without chunked reads the text is read whole either way: once, for both passes.
			if (!storage.readChunks) {
				const whole = [new TextEncoder().encode(await storage.readText(rolloutPath))];
				return stage1Items(persistableMessagesFromChunks(whole, await rolloutPatchRecords(whole)), tokenLimit);
			}
			const first = new Bun.CryptoHasher("sha256");
			const records = await rolloutPatchRecords(hashedRolloutRead(rolloutPath, storage, first));
			// The message pass reads every chunk (no file tail ends it early), so its digest covers the whole body.
			const messages = hashedRolloutRead(rolloutPath, storage, new Bun.CryptoHasher("sha256"), first.digest("hex"));
			return stage1Items(persistableMessagesFromChunks(messages, records), tokenLimit);
		});
	}
	const handle = await fs.open(rolloutPath, "r");
	try {
		if (tokenLimit <= 0) return "";
		// The records and the messages are read through one descriptor: both come from the file it opened.
		const rollout = await heldRolloutFile(handle);
		const records = await rolloutPatchRecords(frontWindows(rollout));
		return await stage1Items(persistableMessagesFromChunks(frontWindows(rollout), records), tokenLimit, {
			bytes: rollout,
			records,
		});
	} finally {
		await handle.close();
	}
}

async function runStage1Job(options: {
	claim: Stage1Claim;
	model: Model;
	session: AgentSession;
	apiKey: ApiKey;
	sessionId: string;
	modelMaxTokens: number;
	config: MemoryRuntimeConfig;
	metadata?: Record<string, unknown>;
	/** This startup's lifetime: ends a `/pause` hold when the session goes away. */
	signal: AbortSignal;
	/** Storage the claimed rollout is read from: the session's. */
	storage: SessionStorage;
}): Promise<
	| {
			kind: "output";
			output: { rawMemory: string; rolloutSummary: string; rolloutSlug: string | null };
			usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number };
	  }
	| { kind: "no_output" }
	| { kind: "failed"; reason: string }
> {
	const { claim, modelMaxTokens, config, storage } = options;
	try {
		const budgetTokens = Math.min(
			config.phase1InputTokenLimit,
			Math.floor(modelMaxTokens * config.rolloutPayloadPercent),
		);
		const truncatedItems = await buildStage1RolloutItems(claim.rolloutPath, budgetTokens, storage);
		const inputPrompt = prompt.render(stageOneInputTemplate, {
			thread_id: claim.threadId,
			response_items_json: truncatedItems,
		});

		// Billed to the session running the pipeline, whichever thread the rollout belongs to.
		const response = await completeMemoryPrompt(options, {
			purpose: "memory:extract",
			systemPrompt: stageOneSystemTemplate,
			input: inputPrompt,
			maxTokens: Math.max(1024, Math.min(4096, Math.floor(modelMaxTokens * 0.2))),
			effort: Effort.Low,
		});

		if (response.stopReason === "error") {
			return { kind: "failed", reason: errorDisplayText(response) || "stage1 model error" };
		}
		const parsed = parseResponseJsonObject(response);
		if (!parsed) {
			return { kind: "failed", reason: "stage1 JSON parse failure" };
		}
		const schemaOutput = parseStage1OutputSchema(parsed);
		if (!schemaOutput) {
			return { kind: "failed", reason: "stage1 JSON schema validation failure" };
		}

		const rawMemory = redactSecrets(schemaOutput.raw_memory).trim();
		const rolloutSummary = redactSecrets(schemaOutput.rollout_summary).trim();
		const rolloutSlug = schemaOutput.rollout_slug === null ? null : redactSecrets(schemaOutput.rollout_slug).trim();
		if (!rawMemory || !rolloutSummary) {
			return { kind: "no_output" };
		}
		return {
			kind: "output",
			output: {
				rawMemory,
				rolloutSummary,
				rolloutSlug: rolloutSlug || null,
			},
			usage: response.usage,
		};
	} catch (error) {
		return { kind: "failed", reason: String(error) };
	}
}

async function syncPhase2Artifacts(memoryRoot: string, outputs: Stage1OutputRow[]): Promise<void> {
	const summariesDir = path.join(memoryRoot, "rollout_summaries");
	await fs.mkdir(summariesDir, { recursive: true });

	const keepFiles = new Set<string>();
	for (const row of outputs) {
		const stem = formatRolloutFilename(row.threadId, row.rolloutSlug);
		const filename = `${stem}.md`;
		keepFiles.add(filename);
		const body = [`thread_id: ${row.threadId}`, `updated_at: ${row.sourceUpdatedAt}`, "", row.rolloutSummary].join(
			"\n",
		);
		await Bun.write(path.join(summariesDir, filename), `${body.trim()}\n`);
	}

	const currentFiles = await fs.readdir(summariesDir).catch(() => [] as string[]);
	for (const file of currentFiles) {
		if (!file.endsWith(".md")) continue;
		if (keepFiles.has(file)) continue;
		await fs.rm(path.join(summariesDir, file), { force: true });
	}

	const rawBody = buildRawMemoriesMarkdown(outputs);
	await Bun.write(path.join(memoryRoot, "raw_memories.md"), rawBody);
}

async function cleanupConsolidatedArtifacts(memoryRoot: string): Promise<void> {
	await fs.rm(path.join(memoryRoot, "MEMORY.md"), { force: true });
	await fs.rm(path.join(memoryRoot, "memory_summary.md"), { force: true });
	await fs.rm(path.join(memoryRoot, "skills"), { recursive: true, force: true });
}

/** Phase 2 prompt budget for raw memories: ~20k tokens at ~4 chars/token. */
const PHASE2_RAW_MEMORIES_MAX_CHARS = 80_000;

/**
 * Render stage-1 outputs as the raw-memories corpus (`raw_memories.md` and the phase 2 prompt).
 * `outputs` arrive newest-first, so `maxChars` keeps the newest whole entries and drops the oldest.
 */
function buildRawMemoriesMarkdown(outputs: Stage1OutputRow[], maxChars = Number.POSITIVE_INFINITY): string {
	if (outputs.length === 0) {
		return "# Raw Memories\n\nNo raw memories yet.\n";
	}

	let body = "# Raw Memories\n\n";
	let kept = 0;
	for (const row of outputs) {
		const block = `${kept > 0 ? "\n" : ""}## ${row.threadId}\nupdated_at: ${row.sourceUpdatedAt}\n${row.rawMemory.trim()}\n`;
		if (body.length + block.length > maxChars) break;
		body += block;
		kept++;
	}
	const omitted = outputs.length - kept;
	return omitted > 0 ? `${body}\n...[${omitted} older raw memories omitted]...\n` : body;
}

async function readRolloutSummaries(memoryRoot: string): Promise<string> {
	const summariesDir = path.join(memoryRoot, "rollout_summaries");
	const names = await fs.readdir(summariesDir).catch(() => [] as string[]);
	const summaryNames = names.filter(name => name.endsWith(".md")).sort((a, b) => a.localeCompare(b));
	if (summaryNames.length === 0) return "No rollout summaries yet.";

	const blocks: string[] = [];
	for (const name of summaryNames) {
		const text = await Bun.file(path.join(summariesDir, name))
			.text()
			.catch(() => "");
		if (!text.trim()) continue;
		blocks.push(`--- ${name} ---\n${text.trim()}`);
	}
	if (blocks.length === 0) return "No rollout summaries yet.";
	return blocks.join("\n\n");
}

async function runConsolidationModel(options: {
	memoryRoot: string;
	outputs: Stage1OutputRow[];
	model: Model;
	session: AgentSession;
	apiKey: ApiKey;
	sessionId: string;
	metadata?: Record<string, unknown>;
	/** This startup's lifetime: ends a `/pause` hold when the session goes away. */
	signal: AbortSignal;
}): Promise<{
	memoryMd: string;
	memorySummary: string;
	skills: Array<{
		name: string;
		content: string;
		scripts: ConsolidationSkillFileSchema[];
		templates: ConsolidationSkillFileSchema[];
		examples: ConsolidationSkillFileSchema[];
	}>;
}> {
	const { memoryRoot, outputs } = options;
	const rolloutSummaries = await readRolloutSummaries(memoryRoot);
	const input = prompt.render(consolidationTemplate, {
		raw_memories: buildRawMemoriesMarkdown(outputs, PHASE2_RAW_MEMORIES_MAX_CHARS),
		rollout_summaries: truncateByApproxTokens(rolloutSummaries, 12_000),
	});

	const response = await completeMemoryPrompt(options, {
		purpose: "memory:consolidate",
		systemPrompt: consolidationSystemTemplate,
		input,
		maxTokens: 8192,
		effort: Effort.Medium,
	});
	if (response.stopReason === "error") {
		throw new Error(errorDisplayText(response) || "phase2 model error");
	}
	const parsed = parseResponseJsonObject(response);
	if (!parsed) throw new Error("phase2 JSON parse failure");
	const schemaOutput = parseConsolidationOutputSchema(parsed);
	if (!schemaOutput) throw new Error("phase2 JSON schema validation failure");
	const memoryMd = redactSecrets(schemaOutput.memory_md).trim();
	const memorySummary = redactSecrets(schemaOutput.memory_summary).trim();
	const skills = schemaOutput.skills
		.map(item => {
			const name = sanitizeSkillName(item.name.trim());
			const content = redactSecrets(item.content ?? "").trim();
			if (!name || !content) return null;
			return {
				name,
				content,
				scripts: sanitizeConsolidationSkillFiles(item.scripts, "scripts"),
				templates: sanitizeConsolidationSkillFiles(item.templates, "templates"),
				examples: sanitizeConsolidationSkillFiles(item.examples, "examples"),
			};
		})
		.filter(
			(
				item,
			): item is {
				name: string;
				content: string;
				scripts: ConsolidationSkillFileSchema[];
				templates: ConsolidationSkillFileSchema[];
				examples: ConsolidationSkillFileSchema[];
			} => item !== null,
		);
	if (!memoryMd || !memorySummary) {
		throw new Error("phase2 returned empty consolidated memory");
	}
	return { memoryMd, memorySummary, skills };
}

async function applyConsolidation(
	memoryRoot: string,
	consolidated: {
		memoryMd: string;
		memorySummary: string;
		skills: Array<{
			name: string;
			content: string;
			scripts: ConsolidationSkillFileSchema[];
			templates: ConsolidationSkillFileSchema[];
			examples: ConsolidationSkillFileSchema[];
		}>;
	},
): Promise<void> {
	await Bun.write(path.join(memoryRoot, "MEMORY.md"), `${consolidated.memoryMd.trim()}\n`);
	await Bun.write(path.join(memoryRoot, "memory_summary.md"), `${consolidated.memorySummary.trim()}\n`);
	const skillsDir = path.join(memoryRoot, "skills");
	await fs.mkdir(skillsDir, { recursive: true });
	const keep = new Set<string>();
	for (const skill of consolidated.skills) {
		const dir = path.join(skillsDir, skill.name);
		keep.add(skill.name);
		await fs.mkdir(dir, { recursive: true });
		const files = new Map<string, string>();
		files.set("SKILL.md", `${skill.content.trim()}\n`);
		for (const item of skill.scripts) {
			files.set(path.posix.join("scripts", item.path), `${item.content.trim()}\n`);
		}
		for (const item of skill.templates) {
			files.set(path.posix.join("templates", item.path), `${item.content.trim()}\n`);
		}
		for (const item of skill.examples) {
			files.set(path.posix.join("examples", item.path), `${item.content.trim()}\n`);
		}

		for (const [relativePath, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			await Bun.write(path.join(dir, ...relativePath.split("/")), content);
		}

		const keepFiles = new Set(files.keys());
		const existingFiles = await listRelativeFiles(dir);
		for (const relativePath of existingFiles) {
			if (keepFiles.has(relativePath)) continue;
			await fs.rm(path.join(dir, ...relativePath.split("/")), { force: true });
		}
		await pruneEmptyDirectories(dir);
	}
	const dirs = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
	for (const dirent of dirs) {
		if (!dirent.isDirectory()) continue;
		if (keep.has(dirent.name)) continue;
		await fs.rm(path.join(skillsDir, dirent.name), { recursive: true, force: true });
	}
}

async function listRelativeFiles(rootDir: string, prefix = ""): Promise<string[]> {
	const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	const files: string[] = [];
	for (const entry of entries) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			files.push(...(await listRelativeFiles(path.join(rootDir, entry.name), relative)));
			continue;
		}
		if (entry.isFile()) files.push(relative);
	}
	return files;
}

async function pruneEmptyDirectories(rootDir: string): Promise<void> {
	const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(rootDir, entry.name);
		await pruneEmptyDirectories(child);
		const childEntries = await fs.readdir(child).catch(() => []);
		if (childEntries.length === 0) {
			await fs.rm(child, { recursive: true, force: true });
		}
	}
}

function computeCompletionWatermark(claimedInputWatermark: number, outputs: Stage1OutputRow[]): number {
	const maxOutputWatermark = outputs.reduce((max, row) => Math.max(max, row.sourceUpdatedAt), claimedInputWatermark);
	return Math.max(claimedInputWatermark, maxOutputWatermark);
}

function formatRolloutFilename(threadId: string, rolloutSlug: string | null): string {
	if (!rolloutSlug) return threadId;
	const normalized = rolloutSlug
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/_+$/g, "")
		.slice(0, 20);
	if (!normalized) return threadId;
	return `${threadId}-${normalized}`;
}

/**
 * One memory-pipeline completion: refused offline when the memory model's provider differs from the
 * session's, journaled to the running session, and retried on transient failures.
 */
async function completeMemoryPrompt(
	options: {
		model: Model;
		session: AgentSession;
		apiKey: ApiKey;
		sessionId: string;
		metadata?: Record<string, unknown>;
		signal: AbortSignal;
	},
	request: { purpose: string; systemPrompt: string; input: string; maxTokens: number; effort: Effort },
): Promise<AssistantMessage> {
	const { model, session, apiKey } = options;
	const journal = journalCompletion(session.sessionManager, { purpose: request.purpose });
	return retryTransientCompletion(
		() => {
			if (cfgOffline.get(session.settings) && session.model?.provider !== model.provider) {
				throw new Error("Memory model provider differs from the active session provider");
			}
			return completeSimple(
				model,
				{
					systemPrompt: [request.systemPrompt],
					messages: [{ role: "user", content: [{ type: "text", text: request.input }], timestamp: Date.now() }],
				},
				{
					apiKey,
					signal: options.signal,
					beforeDispatch: agentPauseGate.dispatchHold(options.signal),
					sessionId: options.sessionId,
					metadata: options.metadata,
					maxTokens: request.maxTokens,
					reasoning: clampThinkingLevelForModel(model, request.effort),
					cacheRetention: MEMORY_CACHE_RETENTION,
					// OpenAI chat-completions owns its transient retries in the HTTP
					// transport; never restart that budget at the provider/oneshot layers.
					maxHttpAttempts: model.api === "openai-completions" ? 3 : undefined,
					oneOff: true,
				},
			);
		},
		{
			provider: model.provider,
			signal: options.signal,
			maxAttempts: model.api === "openai-completions" ? 1 : undefined,
			onAttempt: message => journal?.(message, request.input),
		},
	);
}

/** The JSON object a memory-model response answered with (its joined text blocks), if any. */
function parseResponseJsonObject(response: AssistantMessage): Record<string, unknown> | undefined {
	const text = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n")
		.trim();
	return parseJsonObject(text);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		const match = text.match(/\{[\s\S]*\}/);
		if (!match) return undefined;
		try {
			const parsed = JSON.parse(match[0]) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function parseStage1OutputSchema(value: Record<string, unknown>): Stage1OutputSchema | undefined {
	if (!hasExactKeys(value, ["rollout_summary", "rollout_slug", "raw_memory"])) return undefined;
	if (typeof value.rollout_summary !== "string") return undefined;
	if (!(typeof value.rollout_slug === "string" || value.rollout_slug === null)) return undefined;
	if (typeof value.raw_memory !== "string") return undefined;
	return {
		rollout_summary: value.rollout_summary,
		rollout_slug: value.rollout_slug,
		raw_memory: value.raw_memory,
	};
}

function parseConsolidationOutputSchema(value: Record<string, unknown>): ConsolidationOutputSchema | undefined {
	if (!hasExactKeys(value, ["memory_md", "memory_summary", "skills"])) return undefined;
	if (typeof value.memory_md !== "string") return undefined;
	if (typeof value.memory_summary !== "string") return undefined;
	if (!Array.isArray(value.skills)) return undefined;
	const skills: ConsolidationSkillSchema[] = [];
	for (const item of value.skills) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const data = item as Record<string, unknown>;
		if (!hasExactKeys(data, ["name", "content", "scripts", "templates", "examples"], true)) return undefined;
		if (typeof data.name !== "string") return undefined;
		if (!(typeof data.content === "string" || data.content === undefined)) return undefined;
		const scripts = parseConsolidationSkillFileArray(data.scripts);
		const templates = parseConsolidationSkillFileArray(data.templates);
		const examples = parseConsolidationSkillFileArray(data.examples);
		if (!scripts || !templates || !examples) return undefined;
		skills.push({
			name: data.name,
			content: data.content,
			scripts,
			templates,
			examples,
		});
	}
	return {
		memory_md: value.memory_md,
		memory_summary: value.memory_summary,
		skills,
	};
}

function hasExactKeys(value: Record<string, unknown>, expectedKeys: string[], allowMissing = false): boolean {
	const sortedKeys = Object.keys(value).sort();
	const sortedExpected = [...expectedKeys].sort();
	if (!allowMissing && sortedKeys.length !== sortedExpected.length) return false;
	for (const key of sortedKeys) {
		if (!sortedExpected.includes(key)) return false;
	}
	if (allowMissing) return true;
	for (let i = 0; i < sortedExpected.length; i += 1) {
		if (sortedKeys[i] !== sortedExpected[i]) return false;
	}
	return true;
}

function sanitizeSkillName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
}

function parseConsolidationSkillFileArray(value: unknown): ConsolidationSkillFileSchema[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return undefined;
	const files: ConsolidationSkillFileSchema[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const data = item as Record<string, unknown>;
		if (!hasExactKeys(data, ["path", "content"])) return undefined;
		if (typeof data.path !== "string" || typeof data.content !== "string") return undefined;
		files.push({ path: data.path, content: data.content });
	}
	return files;
}

function sanitizeConsolidationSkillFiles(
	files: ConsolidationSkillFileSchema[] | undefined,
	bucket: "scripts" | "templates" | "examples",
): ConsolidationSkillFileSchema[] {
	if (!files || files.length === 0) return [];
	const sanitized = new Map<string, string>();
	for (const file of files) {
		const relativePath = sanitizeSkillRelativePath(file.path);
		if (!relativePath) continue;
		const content = redactSecrets(file.content).trim();
		if (!content) continue;
		sanitized.set(path.posix.join(bucket, relativePath), content);
	}
	return [...sanitized.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([fullPath, content]) => ({
			path: fullPath.slice(bucket.length + 1),
			content,
		}));
}

function sanitizeSkillRelativePath(rawPath: string): string | undefined {
	const normalized = rawPath.replace(/\\/g, "/").trim();
	if (!normalized) return undefined;
	if (normalized.startsWith("/")) return undefined;
	if (normalized.includes("\0")) return undefined;
	if (normalized.includes(":")) return undefined;
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length === 0) return undefined;
	for (const part of parts) {
		if (part === "." || part === "..") return undefined;
		if (!/^[A-Za-z0-9._-]+$/.test(part)) return undefined;
	}
	return parts.join("/");
}

function extractMessageText(message: AgentMessage): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(item => {
			if (item.type === "text") return item.text;
			if (item.type === "toolCall") return `${item.toolName} ${JSON.stringify(item.arguments)}`;
			return "";
		})
		.join("\n");
}

function truncateByApproxTokens(text: string, tokenLimit: number): string {
	if (tokenLimit <= 0) return "";
	const maxChars = tokenLimit * 4;
	if (text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.6);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n\n...[truncated]...\n\n${text.slice(-tail)}`;
}

function computeModelTokenBudget(model: Model, config: MemoryRuntimeConfig): number {
	const maxTokens =
		model.contextWindow !== null && Number.isFinite(model.contextWindow) && model.contextWindow > 0
			? model.contextWindow
			: config.fallbackTokenLimit;
	return Math.max(2048, Math.floor(maxTokens));
}

/**
 * The model a memory stage runs on: the model of `fallbackRole`, else of `default`, resolved as a typed `@role`
 * selector is (`resolveTypedModelSelector`): a role whose only match is another provider's copy without credentials
 * never starts on it, and its `retry.fallbackChains` entry with credentials serves instead. With no role, or none
 * that serves, the session's model.
 */
export async function resolveMemoryModel(options: {
	modelRegistry: ModelRegistry;
	session: Pick<AgentSession, "settings" | "model">;
	fallbackRole: string;
}): Promise<Model | undefined> {
	const { modelRegistry, session, fallbackRole } = options;
	const provider = session.model?.provider;
	const offline = cfgOffline.get(session.settings);
	if (offline && !provider) return undefined;
	const models = offline
		? modelRegistry.getProviderModels(provider!, "chat").filter(model => model.provider === provider)
		: modelRegistry.getAll();
	const role = session.settings.getModelRole(fallbackRole)
		? fallbackRole
		: session.settings.getModelRole("default")
			? "default"
			: undefined;
	if (role) {
		const resolved = resolveTypedModelSelector({
			selector: formatModelRoleAlias(role),
			settings: session.settings,
			modelRegistry,
		});
		if (resolved.model && (!cfgOffline.get(session.settings) || resolved.model.provider === provider)) {
			return resolved.model;
		}
	}
	return session.model ?? models[0];
}

function loadMemoryConfig(settings: Settings): MemoryRuntimeConfig {
	return {
		enabled: cfgMemoryBackend.get(settings) === "local",
		maxRolloutsPerStartup: cfgMemoriesMaxRolloutsPerStartup.get(settings),
		maxRolloutAgeDays: cfgMemoriesMaxRolloutAgeDays.get(settings),
		minRolloutIdleHours: cfgMemoriesMinRolloutIdleHours.get(settings),
		threadScanLimit: cfgMemoriesThreadScanLimit.get(settings),
		maxRawMemoriesForGlobal: cfgMemoriesMaxRawMemoriesForGlobal.get(settings),
		stage1Concurrency: cfgMemoriesStage1Concurrency.get(settings),
		stage1LeaseSeconds: cfgMemoriesStage1LeaseSeconds.get(settings),
		stage1RetryDelaySeconds: cfgMemoriesStage1RetryDelaySeconds.get(settings),
		phase2LeaseSeconds: cfgMemoriesPhase2LeaseSeconds.get(settings),
		phase2RetryDelaySeconds: cfgMemoriesPhase2RetryDelaySeconds.get(settings),
		phase2HeartbeatSeconds: cfgMemoriesPhase2HeartbeatSeconds.get(settings),
		rolloutPayloadPercent: cfgMemoriesRolloutPayloadPercent.get(settings),
		phase1InputTokenLimit: cfgMemoriesPhase1InputTokenLimit.get(settings),
		fallbackTokenLimit: cfgMemoriesFallbackTokenLimit.get(settings),
		summaryInjectionTokenLimit: cfgMemoriesSummaryInjectionTokenLimit.get(settings),
	};
}

export function getMemoryRoot(agentDir: string, cwd: string): string {
	return path.join(getMemoriesDir(agentDir), encodeProjectPath(normalizeScopeCwd(cwd)));
}

/**
 * Filename of the captured-lessons file under a project's memory root.
 *
 * Written by the `learn` tool via {@link saveLearnedLesson} and read back by
 * {@link buildMemoryToolDeveloperInstructions}. Deliberately distinct from the
 * consolidation artifacts (`MEMORY.md`, `memory_summary.md`, `skills/`) so a
 * consolidation pass never clobbers manually captured lessons.
 */
const LEARNED_LESSONS_FILE = "learned.md";
/** Newest-first cap on retained lessons, bounding file growth by entry count. */
const MAX_LEARNED_LESSONS = 100;
/** Per-field char caps so a single huge capture can't bloat learned.md. */
const MAX_LEARNED_CONTENT_CHARS = 2000;
const MAX_LEARNED_CONTEXT_CHARS = 400;

/**
 * Strip prompt-injection vectors from a single line of lesson text: control/
 * format chars, angle brackets (`</skills>`), backticks, and `~~~` fences, then
 * collapse whitespace. Applied on BOTH write and read (the block renders
 * unescaped into the system prompt), mirroring managed-skill descriptions.
 */
function neutralizeInjection(text: string): string {
	return text
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/[<>`]/g, "")
		.replace(/~{2,}/g, "~")
		.replace(/\s+/g, " ")
		.trim();
}

/** Slice to `maxChars`, dropping a trailing unpaired high surrogate. */
function boundChars(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const sliced = text.slice(0, maxChars);
	return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

/**
 * Normalize one lesson field for storage: neutralize injection delimiters
 * FIRST, then redact secrets (so delimiter stripping can't reassemble a token
 * the redactor would have caught), then bound the length.
 */
function normalizeLearnedText(text: string, maxChars: number): string {
	return boundChars(redactSecrets(neutralizeInjection(text)).trim(), maxChars);
}

/** Per-path write chains serializing `learned.md` read-modify-write. */
const learnedWriteChains = new Map<string, Promise<unknown>>();

/**
 * Append one lesson to the project's `learned.md` (newest-first, deduped,
 * capped, secret-redacted, injection-neutralized). The file backs the `learn`
 * tool when `memory.backend` is `local`.
 */
export async function saveLearnedLesson(
	agentDir: string,
	cwd: string,
	input: MemoryBackendSaveInput,
): Promise<MemoryBackendSaveResult> {
	const content = normalizeLearnedText(input.content, MAX_LEARNED_CONTENT_CHARS);
	if (!content) {
		return { backend: "local", stored: 0, message: "Empty lesson; nothing stored." };
	}
	const context = input.context ? normalizeLearnedText(input.context, MAX_LEARNED_CONTEXT_CHARS) : "";
	const line = context ? `- ${content} _(context: ${context})_` : `- ${content}`;
	const filePath = path.join(getMemoryRoot(agentDir, cwd), LEARNED_LESSONS_FILE);

	// Serialize the read-modify-write per file: parallel `learn` calls (sibling
	// subagents, or two shared tool calls in one turn) share the project memory
	// root, so an unguarded RMW would let the last writer drop the other's lesson.
	const run = (learnedWriteChains.get(filePath) ?? Promise.resolve()).then(() => appendLearnedLine(filePath, line));
	const guarded = run.catch(() => {});
	learnedWriteChains.set(filePath, guarded);
	try {
		await run;
	} finally {
		// Drop the entry once this write is the chain tail, so the map does not
		// retain one promise per distinct memory root for the process lifetime.
		if (learnedWriteChains.get(filePath) === guarded) learnedWriteChains.delete(filePath);
	}
	return { backend: "local", stored: 1, message: `Lesson saved to ${LEARNED_LESSONS_FILE}.` };
}

async function appendLearnedLine(filePath: string, line: string): Promise<void> {
	let existing = "";
	try {
		existing = await Bun.file(filePath).text();
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	// Treat the file as an ordered line list so headings, prose, and blank
	// lines keep their positions relative to the bullets they scope. Managed
	// operations touch only bullet lines: dedupe removes an existing copy of
	// the incoming lesson in place, the new lesson enters at the head of the
	// first bullet run (newest-first, matching the read path and cap docs),
	// and the cap drops the oldest (bottom-most) bullets. Hand-edited content
	// outside the list region survives every write byte-for-byte.
	const lines = existing.split("\n");
	// A well-formed file ends with "\n"; drop the terminal split artifact so
	// repeated saves stay idempotent instead of growing a blank line each time.
	if (lines.at(-1) === "") lines.pop();
	const isLesson = (l: string) => l.trimStart().startsWith("- ");
	const out = lines.filter(l => !(isLesson(l) && l.trim() === line));
	const firstBullet = out.findIndex(isLesson);
	if (firstBullet === -1) out.push(line);
	else out.splice(firstBullet, 0, line);
	let lessonCount = 0;
	for (const l of out) if (isLesson(l)) lessonCount++;
	for (let i = out.length - 1; i >= 0 && lessonCount > MAX_LEARNED_LESSONS; i--) {
		if (isLesson(out[i])) {
			out.splice(i, 1);
			lessonCount--;
		}
	}
	await Bun.write(filePath, `${out.join("\n")}\n`);
}

/**
 * Read `learned.md`, neutralizing each line on read too — a hand-edited or
 * pre-existing file bypasses write-time normalization and the block renders
 * unescaped into the system prompt. Returns "" when absent/unreadable.
 */
async function readLearnedLessons(memoryRoot: string): Promise<string> {
	let raw = "";
	try {
		raw = (await Bun.file(path.join(memoryRoot, LEARNED_LESSONS_FILE)).text()).trim();
	} catch {
		return "";
	}
	if (!raw) return "";
	// Neutralize delimiters THEN redact per line — mirrors the write path so a
	// hand-edited line cannot reassemble a token after delimiter stripping.
	return raw
		.split("\n")
		.map(line => redactSecrets(neutralizeInjection(line)))
		.join("\n");
}

function encodeProjectPath(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function unixNow(): number {
	return Math.floor(Date.now() / 1000);
}

async function runWithConcurrency<T>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	const queue = [...items];
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const workers = new Array(Math.max(1, concurrency)).fill(0).map(async () => {
		while (queue.length > 0) {
			const item = queue.shift();
			if (!item) return;
			await worker(item);
		}
	});
	await Promise.all(workers);
}
