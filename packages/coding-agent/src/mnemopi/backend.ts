import { rm } from "node:fs/promises";
import { errorDisplayText } from "@oh-my-pi/pi-ai/error";
import * as path from "node:path";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { agentPauseGate, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type ApiKeyResolver,
	type AssistantMessage,
	type Context,
	completeOverStream,
	type Model,
	retryTransientCompletion,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { hostMatchesUrl } from "@oh-my-pi/pi-catalog/hosts";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Mnemopi } from "@oh-my-pi/pi-mnemopi";
import type { MnemopiLlmCompleteOptions, MnemopiLlmCompletion } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import type * as MnemopiDiagnoseNs from "@oh-my-pi/pi-mnemopi/diagnose";
import type { DiagnosticSummary } from "@oh-my-pi/pi-mnemopi/diagnose";
import { logger, withLoopPhase } from "@oh-my-pi/pi-utils";
import { type ModelRegistry, probeModelApiKey } from "../config/model-registry";
import { roleCandidatePool } from "../config/model-roles";
import { resolveRoleChain, type RoleChainCandidate } from "../config/model-resolver";
import { sessionDisposalSignal } from "../hindsight/session-lifetime";
import { type JudgmentUsageLedger, journalJudgmentUsage } from "../judgment";
import type {
	MemoryBackend,
	MemoryBackendSaveInput,
	MemoryBackendSearchItem,
	MemoryBackendStartOptions,
	MemoryBackendStatus,
	MemoryPromptPreparation,
} from "../memory-backend/types";
import memoryConsolidationPrompt from "../prompts/system/memory-consolidation-system.md" with { type: "text" };
import memoryExtractionPrompt from "../prompts/system/memory-extraction-system.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { type NoConversationTicket, noConversation, type SessionSend } from "../session/provider-send";
import { StaleRequestError } from "../session/session-request-census";
import { tinyModelClient } from "../tiny/title-client";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { concreteThinkingLevel, shouldDisableReasoning, toReasoningEffort } from "@oh-my-pi/pi-tui/thinking";
import {
	loadMnemopiConfig,
	type MnemopiBackendConfig,
	type MnemopiProviderOptions,
	truncateApproxTokens,
} from "./config";
import {
	getMnemopiScopedBanks,
	getMnemopiScopedDbPaths,
	getMnemopiSessionState,
	loadMnemopi,
	loadMnemopiCore,
	type MnemopiBankStats,
	MnemopiSessionState,
	type MnemopiSessionStateApi,
	renderMnemopiInstructions,
	requireMnemopi,
	requireMnemopiCore,
	resolveBankDbPath,
	setMnemopiSessionState,
} from "./state";
import { carriedRetainedTurn, rebuildRetainedTurn, withoutTurnTicket } from "./turn-extraction";

import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgMnemopiInjectionTokenLimit } from "./settings";

// `/diagnose` is the only user of this subpath; load it lazily alongside the
// loaders in ./state to keep mnemopi off the CLI startup module graph.
let mnemopiDiagnoseMod: typeof MnemopiDiagnoseNs | undefined;

async function loadMnemopiDiagnose(): Promise<typeof MnemopiDiagnoseNs> {
	if (!mnemopiDiagnoseMod) {
		mnemopiDiagnoseMod = await import("@oh-my-pi/pi-mnemopi/diagnose");
	}
	return mnemopiDiagnoseMod;
}

/** Prompt turns for one Mnemopi completion. */
export interface MemoryCompletionInput {
	prompt: string;
	systemPrompt?: string;
}

/** Maps a Mnemopi completion into instruction and input turns.
 *
 *  Extraction is the only task with its own instructions, and it always supplies
 *  the raw text, so the instructions become the system turn and the text becomes
 *  the user turn. Every other task keeps the prompt Mnemopi rendered. */
export function resolveMemoryCompletionInput(
	prompt: string,
	options?: MnemopiLlmCompleteOptions,
): MemoryCompletionInput {
	if (options?.task?.kind === "memory-extraction") {
		return { prompt: options.task.input, systemPrompt: memoryExtractionPrompt };
	}
	return { prompt };
}

/**
 * Installs a session-owned Mnemopi state. `inherited` is the state of a session this
 * one was forked from with its system prompt copied (`/tan`): that prompt already
 * carries the parent's recall, so the fork starts with it delivered instead of
 * recalling again and appending a duplicate block that breaks the shared cache prefix.
 */
async function installMnemopiState(
	session: AgentSession,
	config: MnemopiBackendConfig,
	inherited?: MnemopiSessionStateApi,
): Promise<MnemopiSessionState> {
	const state = new MnemopiSessionState({
		sessionId: session.sessionId,
		config,
		session,
		hasRecalledForFirstTurn: inherited?.hasRecalledForFirstTurn,
		lifetime: sessionDisposalSignal(session),
	});
	state.lastRecallSnippet = inherited?.lastRecallSnippet;
	const previous = setMnemopiSessionState(session, state);
	await previous?.dispose();
	try {
		state.attachSessionListeners();
		// Promote age-eligible working memory to episodic before the session's
		// first write can TTL-trim unconsolidated retain/learn rows (#10770).
		state.promoteEligibleWorkingMemory();
		return state;
	} catch (error) {
		setMnemopiSessionState(session, undefined);
		await state.dispose({ consolidate: false });
		throw error;
	}
}

export const mnemopiBackend: MemoryBackend = {
	id: "mnemopi",

	async start(options: MemoryBackendStartOptions): Promise<void> {
		const { session, settings, agentDir, modelRegistry } = options;
		const sessionId = session.sessionId;
		if (!sessionId) return;

		if (options.taskDepth > 0) {
			const parent = getMnemopiSessionStateFromParent(options);
			if (!parent) return;
			const previous = setMnemopiSessionState(
				session,
				new MnemopiSessionState({
					sessionId,
					config: parent.config,
					session,
					aliasOf: parent,
					hasRecalledForFirstTurn: true,
				}),
			);
			await previous?.dispose();
			return;
		}

		try {
			const config = await loadMnemopiConfigWithProviders(
				settings,
				agentDir,
				modelRegistry,
				sessionId,
				session.sessionManager,
				ticket => session.noConversationStreamFn(ticket),
			);
			await Promise.all([loadMnemopi(), loadMnemopiCore()]);
			await installMnemopiState(session, config, getMnemopiSessionStateFromParent(options));
		} catch (error) {
			logger.warn("Mnemopi: backend startup failed; memory backend inert.", { error: String(error) });
		}
	},

	async buildDeveloperInstructions(_agentDir, _cwd, settings, session, options): Promise<string | undefined> {
		return withLoopPhase("mnemopi.recall", () => {
			const state = getMnemopiSessionState(session);
			const primary = state?.aliasOf ?? state;
			const subagent = (options?.taskDepth ?? 0) > 0 || state?.aliasOf !== undefined;
			const parts = [renderMnemopiInstructions(settings, subagent, session?.getXdevToolEntries())];
			if (primary?.lastRecallSnippet && !options?.recallDelivered) parts.push(primary.lastRecallSnippet);
			const rendered = parts.join("\n\n").trim();
			if (!rendered) return undefined;
			return truncateApproxTokens(rendered, cfgMnemopiInjectionTokenLimit.get(settings));
		});
	},

	async beforeAgentStartPrompt(session, promptText, signal, staged): Promise<MemoryPromptPreparation | undefined> {
		const state = getMnemopiSessionState(session);
		const preparation = await state?.beforeAgentStartPrompt(promptText, signal, undefined, staged);
		if (!state || !preparation) return undefined;
		return {
			context: preparation.context,
			reused: preparation.reused,
			notice: preparation.notice,
			canCommit: () => getMnemopiSessionState(session) === state && preparation.canCommit?.() !== false,
			commit: () => getMnemopiSessionState(session) === state && preparation.commit(),
		};
	},

	async clear(agentDir, _cwd, session): Promise<void> {
		const previous = session ? setMnemopiSessionState(session, undefined) : undefined;
		await previous?.dispose({ consolidate: false });
		const config = previous?.config ?? (session ? loadMnemopiConfig(session.settings, agentDir) : undefined);
		if (!config) return;
		await loadMnemopiCore();
		// Close the cached default Mnemopi instance so its SQLite handle doesn't
		// keep the DB files locked on Windows when removeDbFiles tries to delete.
		// Use the core module (already awaited via loadMnemopiCore above):
		// requireMnemopi() throws "module not loaded" when clear() runs before the
		// fire-and-forget start() has awaited loadMnemopi() (autolearn disabled, or
		// taskDepth > 0). resetMemoryForTests is re-exported identically from core.
		requireMnemopiCore().resetMemoryForTests();
		await Bun.sleep(0);
		await removeDbFiles(getMnemopiScopedDbPaths(config));
		if (!session?.sessionId || previous?.aliasOf || cfgMemoryBackend.get(session.settings) !== "mnemopi") return;
		try {
			await Promise.all([loadMnemopi(), loadMnemopiCore()]);
			await installMnemopiState(session, config);
		} catch (error) {
			logger.warn("Mnemopi: clear rehydrate failed; memory backend inert.", { error: String(error) });
		}
	},

	async enqueue(agentDir, _cwd, session): Promise<void> {
		try {
			let state = getMnemopiSessionState(session);
			if (!state && session?.sessionId) {
				const config = await loadMnemopiConfigWithProviders(
					session.settings,
					agentDir,
					session.modelRegistry,
					session.sessionId,
					session.sessionManager,
					ticket => session.noConversationStreamFn(ticket),
				);
				await Promise.all([loadMnemopi(), loadMnemopiCore()]);
				state = await installMnemopiState(session, config);
			}
			await state?.consolidate({ full: true, retain: true });
		} catch (error) {
			logger.warn("Mnemopi: enqueue failed.", { error: String(error) });
		}
	},

	async stats(agentDir, _cwd, session): Promise<string | undefined> {
		await Promise.all([loadMnemopi(), loadMnemopiCore()]);
		const banks = collectBankStats(agentDir, session);
		if (banks.length === 0) return undefined;
		return renderMnemopiStats(banks);
	},

	async diagnose(agentDir, _cwd, session): Promise<string | undefined> {
		const state = getMnemopiSessionState(session);
		const config = state?.config ?? (session ? loadMnemopiConfig(session.settings, agentDir) : undefined);
		if (!config) return undefined;
		const [{ inspectDatabase }] = await Promise.all([loadMnemopiDiagnose(), loadMnemopiCore()]);
		const banks = getMnemopiScopedBanks(config);
		const dbPaths = getMnemopiScopedDbPaths(config);
		const summaries = withLoopPhase("mnemopi.stats", () =>
			dbPaths.map((dbPath, index) => ({
				bank: banks[index] ?? "unknown",
				summary: inspectDatabase({ dbPath, initialize: false }),
			})),
		);
		return renderMnemopiDiagnostics(summaries);
	},

	async status({ agentDir, session }): Promise<MemoryBackendStatus> {
		const state = getMnemopiSessionState(session);
		const primary = state?.aliasOf ?? state;
		if (!primary) {
			return {
				backend: "mnemopi",
				active: false,
				writable: false,
				searchable: false,
				message: "Mnemopi backend is not initialised for this session.",
			};
		}

		const banks = collectBankStats(agentDir, session);
		if (banks.length === 0) {
			return {
				backend: "mnemopi",
				active: false,
				writable: false,
				searchable: false,
				message: "Mnemopi backend is configured but not initialised for this session.",
			};
		}
		return summarizeMnemopiStatus(banks, session);
	},

	async search({ session }, query, options) {
		const state = getMnemopiSessionState(session);
		const primary = state?.aliasOf ?? state;
		if (!primary) {
			return {
				backend: "mnemopi",
				query,
				count: 0,
				items: [],
				message: "Mnemopi backend is not initialised for this session.",
			};
		}
		if (options?.signal?.aborted) {
			return { backend: "mnemopi", query, count: 0, items: [], message: "Search aborted." };
		}
		const limit = clampLimit(options?.limit);
		const results = (await primary.recallResultsScoped(query)).slice(0, limit);
		if (options?.signal?.aborted) {
			return { backend: "mnemopi", query, count: 0, items: [], message: "Search aborted." };
		}
		const items: MemoryBackendSearchItem[] = results.map(result => ({
			id: result.id,
			content: result.content,
			source: result.source ?? undefined,
			timestamp: result.timestamp ?? undefined,
			score: result.score,
		}));
		return { backend: "mnemopi", query, count: items.length, items };
	},

	async save({ cwd, session }, input: MemoryBackendSaveInput) {
		const state = getMnemopiSessionState(session);
		const primary = state?.aliasOf ?? state;
		if (!primary) {
			return {
				backend: "mnemopi",
				stored: 0,
				message: "Mnemopi backend is not initialised for this session.",
			};
		}
		const content = input.content.trim();
		if (!content) return { backend: "mnemopi", stored: 0, message: "Memory content is empty." };
		let id: string;
		try {
			id = primary.rememberScoped(content, {
				source: input.source || "coding-agent-memory-command",
				importance: normalizeImportance(input.importance),
				metadata: {
					session_id: primary.sessionId,
					cwd,
					context: input.context ?? null,
					operation: "memory.save",
				},
				scope: "bank",
				extract: true,
				extractEntities: true,
				veracity: "stated",
				memoryType: "fact",
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return { backend: "mnemopi", stored: 0, ids: [], message: `Mnemopi did not store the memory: ${reason}` };
		}
		return { backend: "mnemopi", stored: 1, ids: [id] };
	},

	async preCompactionContext(messages, _settings, session, signal): Promise<string | undefined> {
		const state = getMnemopiSessionState(session);
		return await state?.recallForCompaction(messages, signal);
	},
};

/**
 * Stats of the session's scoped banks: through its live state (an alias's come from the
 * parent's banks), else from stores opened for this read and closed again.
 */
function collectBankStats(agentDir: string, session: AgentSession | undefined): MnemopiBankStats[] {
	const state = getMnemopiSessionState(session);
	if (state) return withLoopPhase("mnemopi.open", () => state.getScopedStats());
	if (!session) return [];
	const config = loadMnemopiConfig(session.settings, agentDir);
	const owned = withLoopPhase("mnemopi.open", () =>
		getMnemopiScopedBanks(config).map(bank => ({ bank, memory: createStatsMemory(config, bank) })),
	);
	try {
		return owned.map(({ bank, memory }) => ({ bank, stats: memory.getStats() }));
	} finally {
		for (const { memory } of owned) memory.close();
	}
}

function createStatsMemory(config: MnemopiBackendConfig, bank: string): Mnemopi {
	const providerOptions = config.providerOptions as Record<string, unknown>;
	const { Mnemopi } = requireMnemopi();
	return new Mnemopi({
		dbPath: resolveBankDbPath(config, bank),
		bank,
		sessionId: bank,
		authorId: "coding-agent",
		authorType: "agent",
		channelId: bank,
		...providerOptions,
		reconcile: false,
	} as ConstructorParameters<typeof Mnemopi>[0]);
}

function renderMnemopiStats(banks: readonly MnemopiBankStats[]): string {
	const lines = [
		"# Mnemopi Memory Stats",
		"",
		"| Bank | Working | Episodic | Triples | Last memory | Database |",
		"|---|---:|---:|---:|---|---|",
	];
	for (const { bank, stats } of banks) {
		lines.push(
			`| ${escapeMarkdownTableCell(bank)} | ${statCount(stats.beam.working_memory)} | ${statCount(
				stats.beam.episodic_memory,
			)} | ${stats.beam.triples.total} | ${escapeMarkdownTableCell(stats.last_memory ?? "never")} | ${escapeMarkdownTableCell(shortenPath(stats.database))} |`,
		);
	}
	return lines.join("\n");
}

function summarizeMnemopiStatus(
	banks: readonly MnemopiBankStats[],
	session: AgentSession | undefined,
): MemoryBackendStatus {
	let workingCount = 0;
	let episodicCount = 0;
	let tripleCount = 0;
	let lastMemory: string | undefined;
	let database: string | undefined;
	for (const { stats } of banks) {
		workingCount += statCount(stats.beam.working_memory);
		episodicCount += statCount(stats.beam.episodic_memory);
		tripleCount += stats.beam.triples.total;
		lastMemory ??= stats.last_memory ?? undefined;
		database ??= stats.database ? shortenPath(stats.database) : undefined;
	}
	const state = getMnemopiSessionState(session);
	const primary = state?.aliasOf ?? state;
	return {
		backend: "mnemopi",
		active: true,
		writable: true,
		searchable: true,
		scope: primary?.config.scoping,
		retainBank: primary?.getScopedRetainTarget().bank ?? banks[0]?.bank,
		recallBanks: primary?.getScopedRecallTargets().map(target => target.bank) ?? banks.map(({ bank }) => bank),
		workingCount,
		episodicCount,
		tripleCount,
		lastMemory,
		lastRecall: Boolean(primary?.lastRecallSnippet),
		database,
	};
}

function clampLimit(limit: number | undefined): number {
	if (!Number.isFinite(limit)) return 10;
	return Math.max(1, Math.min(50, Math.trunc(limit ?? 10)));
}

function normalizeImportance(value: number | undefined): number {
	if (!Number.isFinite(value)) return 0.75;
	return Math.max(0, Math.min(1, value ?? 0.75));
}

function renderMnemopiDiagnostics(entries: readonly { bank: string; summary: DiagnosticSummary }[]): string {
	const lines = [
		"# Mnemopi Memory Diagnostics",
		"",
		"| Bank | Passed | Failed | Integrity | Database |",
		"|---|---:|---:|---|---|",
	];
	for (const { bank, summary } of entries) {
		const integrity = summary.entries.find(entry => entry.check === "integrity_check")?.status ?? "unknown";
		lines.push(
			`| ${escapeMarkdownTableCell(bank)} | ${summary.checks_passed}/${summary.checks_total} | ${summary.checks_failed} | ${escapeMarkdownTableCell(integrity)} | ${escapeMarkdownTableCell(shortenPath(summary.database))} |`,
		);
	}
	const findings = entries.flatMap(({ bank, summary }) =>
		summary.key_findings.map(finding => `- ${bank}: ${finding}`),
	);
	lines.push("", "## Key Findings");
	lines.push(...(findings.length > 0 ? findings : ["- none"]));
	return lines.join("\n");
}

function statCount(value: unknown): number {
	if (typeof value !== "object" || value === null) return 0;
	const record = value as { total?: unknown; count?: unknown };
	if (typeof record.total === "number") return record.total;
	if (typeof record.count === "number") return record.count;
	return 0;
}

function escapeMarkdownTableCell(value: string): string {
	return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

async function loadMnemopiConfigWithProviders(
	settings: MemoryBackendStartOptions["settings"],
	agentDir: string,
	modelRegistry: ModelRegistry,
	sessionId: string,
	usageLedger: Partial<JudgmentUsageLedger>,
	sideStream: NoConversationSideStream,
): Promise<MnemopiBackendConfig> {
	const config = loadMnemopiConfig(settings, agentDir);
	config.providerOptions = await resolveMnemopiProviderOptions(
		config,
		settings,
		modelRegistry,
		sessionId,
		usageLedger,
		sideStream,
	);
	return config;
}

/**
 * When mnemopi targets OpenRouter (its default embedding host) without a
 * user-pinned key, hand it the central {@link ApiKeyResolver} so requests pick
 * up AuthStorage credentials, force-refresh on 401, and rotate across sibling
 * keys. Returns undefined when the URL points elsewhere or when no OpenRouter
 * credential exists, preserving mnemopi's env-key fallback and its
 * "no key -> API embeddings unavailable" gating.
 */
async function openrouterKeyResolver(
	modelRegistry: ModelRegistry,
	sessionId: string,
	baseUrl: string | undefined,
): Promise<ApiKeyResolver | undefined> {
	if (baseUrl !== undefined && !hostMatchesUrl(baseUrl, "openrouter")) return undefined;
	const key = await modelRegistry.getApiKeyForProvider("openrouter", sessionId);
	if (key === undefined || key === "") return undefined;
	return modelRegistry.resolver("openrouter", { sessionId });
}

/** The ticket of every Mnemopi request but a retained turn's fact extraction: stored memories and tool text. */
const NO_CONVERSATION = noConversation("mnemopi-consolidation");

/** The session's side stream for a request that carries no conversation text: `AgentSession.noConversationStreamFn`. */
export type NoConversationSideStream = (ticket: NoConversationTicket) => StreamFn;

/** How one built memory request reaches a provider, and the stale refusal its ticket met, if any. */
interface MemorySend {
	send(
		model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions,
		onAttempt: (message: AssistantMessage) => void,
	): Promise<AssistantMessage>;
	refusal(): StaleRequestError | undefined;
}

/**
 * A request that carries no conversation text (consolidation, a `retain` tool's text), sent with
 * {@link NO_CONVERSATION} on the session's side stream: the gates every side request passes (the route cooldown,
 * the `/pause` hold the session's disposal ends, the provider's in-flight cap, the session tree's cost gate) before
 * the send point checks the ticket. The completion over it re-samples a thinking-loop stall as `completeSimple` does.
 */
function noConversationSend(sideStream: NoConversationSideStream): MemorySend {
	return {
		send: (model, context, options, onAttempt) =>
			completeOverStream(options.signal, () => sideStream(NO_CONVERSATION)(model, context, options), onAttempt),
		refusal: () => undefined,
	};
}

/**
 * A request of the session's `mnemopi-extract` path, sent on the session's side stream (`SessionSend.streamFn`): the
 * gates every side request passes (the route cooldown, the `/pause` hold the session's disposal ends, the provider's
 * in-flight cap, the session tree's cost gate) before the send point checks its ticket. The completion over it
 * re-samples a thinking-loop stall as `completeSimple` does (`completeOverStream`), and reports each attempt to
 * `onAttempt`.
 */
function sessionMemorySend(request: SessionSend): MemorySend {
	return {
		send: (model, context, options, onAttempt) =>
			completeOverStream(options.signal, () => request.streamFn(model, context, options), onAttempt),
		refusal: () => request.refusal(),
	};
}

/** What a pass over the candidates ends with when a send with its ticket is refused as stale. */
const STALE = Symbol("stale");

/**
 * The completion Mnemopi calls for every memory request, over the memory role's `candidates` in order. A retained
 * turn's fact extraction (`turn-extraction.ts`) sends with the session ticket its retention took; after a stale refusal
 * it is built again once from the turn's entries still on the committed branch, and dropped when none is left or a
 * second refusal comes. It answers Mnemopi as a host's extraction ends (`MnemopiLlmCompletionReply`): a dropped one
 * gives `dropped`, so Mnemopi stores no facts and extracts nothing locally; a rebuilt one gives its `input`, the only
 * text Mnemopi's local fallback may then read. An extraction of a retained transcript with no ticket is refused, never
 * sent without one.
 * Every other request (consolidation, a `retain` tool's text) carries no conversation text: it goes out on the
 * session's side stream (`sideStream`) with {@link NO_CONVERSATION}.
 */
export function createMemoryCompletion(
	candidates: readonly RoleChainCandidate[],
	modelRegistry: ModelRegistry,
	sessionId: string,
	usageLedger: Partial<JudgmentUsageLedger>,
	sideStream: NoConversationSideStream,
): MnemopiLlmCompletion {
	const noConversationRequest = noConversationSend(sideStream);
	return async (prompt, opts) => {
		// journalJudgmentUsage snapshots the session id. /new, fork, and session
		// switch keep this function, so bind inside each call. An in-flight call
		// keeps the callback it already created and still journals to its start.
		const onUsage = journalJudgmentUsage(usageLedger);
		const turn = opts?.task?.kind === "memory-extraction" ? carriedRetainedTurn() : undefined;
		const turnRequest = turn?.request;
		if (turn && !turnRequest) {
			logger.warn("Mnemopi: refused a retained turn's fact extraction: it carries no session ticket", {
				cause: turn.missing,
			});
			return null;
		}
		// `opts.beforeDispatch` is the hold of the memory that asked, which
		// ends with that memory or its session; a caller with no memory
		// behind it still waits a pause out. The caller's timeout bounds the
		// model, not a human's `/pause`: wait a pause out before arming it.
		// A pause engaged once it runs can still expire it, and the call
		// then returns no completion, as a slow one does. The memory's hold
		// also checks a retained turn's ticket for Mnemopi's own transports
		// (`retainedTurnHold`); this completion sends with the ticket itself,
		// once rebuilt with a new one, so it waits on the memory's hold
		// without that check.
		const hold = withoutTurnTicket(opts?.beforeDispatch) ?? agentPauseGate.dispatchHold();
		try {
			await hold();
		} catch {
			// The memory or its session went away while the call was held.
			return null;
		}
		const signal =
			typeof opts?.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0
				? AbortSignal.timeout(opts.timeout)
				: undefined;

		const pass = async (request: MemoryCompletionInput, via: MemorySend): Promise<string | null | typeof STALE> => {
			// A stale ticket refuses every retry and every candidate alike: the refusal ends the pass.
			const stale = new AbortController();
			const retrySignal = signal ? AbortSignal.any([signal, stale.signal]) : stale.signal;
			// After OpenAI refuses the prompt with `cyber_policy`, this request's walk skips its other OpenAI and
			// unknown-family candidates (`refusal-walk.ts`).
			const walk = new RefusalWalk();
			for (const { model, thinkingLevel } of walk.candidates(candidates, entry => entry.model)) {
				if (signal?.aborted) return null;
				try {
					if (model.api === "local-inference") {
						const result = await tinyModelClient.complete(model.id, request.prompt, {
							maxTokens: opts?.maxTokens,
							systemPrompt: request.systemPrompt,
							signal,
						});
						if (result !== null) return result;
						if (signal?.aborted) return null;
						logger.warn("Mnemopi: local memory completion failed; trying the next configured fallback.", {
							provider: model.provider,
							model: model.id,
						});
						continue;
					}

					const hasApiKey = await probeModelApiKey(modelRegistry, model, sessionId);
					if (!hasApiKey) {
						logger.warn("Mnemopi: memory completion model has no current API key; trying the next fallback.", {
							provider: model.provider,
							model: model.id,
						});
						continue;
					}
					// `auto` has no per-request classifier here, so it sends no effort, like an omitted suffix.
					const level = concreteThinkingLevel(thinkingLevel);
					const onAttempt = (message: AssistantMessage) =>
						onUsage?.({
							purpose: "memory",
							role: "memory",
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: message.usage,
							stopReason: message.stopReason,
							errorMessage: errorDisplayText(message),
						});
					const message = await retryTransientCompletion(
						async () => {
							try {
								return await withLoopPhase("mnemopi.extract", () =>
									via.send(
										model,
										{
											...(request.systemPrompt ? { systemPrompt: [request.systemPrompt] } : {}),
											messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
										},
										{
											apiKey: modelRegistry.resolver(model, sessionId),
											sessionId,
											maxTokens: opts?.maxTokens,
											temperature: opts?.temperature,
											reasoning: clampThinkingLevelForModel(model, toReasoningEffort(level)),
											disableReasoning: shouldDisableReasoning(level) ? true : undefined,
											signal,
											// Each attempt holds at the provider boundary too.
											beforeDispatch: hold,
										},
										onAttempt,
									),
								);
							} catch (error) {
								if (error instanceof StaleRequestError || via.refusal() !== undefined) stale.abort(error);
								throw error;
							}
						},
						{ provider: model.provider, signal: retrySignal },
					);
					if (via.refusal() !== undefined) return STALE;
					if (message.stopReason === "aborted" || signal?.aborted) return null;
					if (message.stopReason === "error") {
						walk.note(model, message);
						logger.warn("Mnemopi: memory completion model failed; trying the next configured fallback.", {
							provider: model.provider,
							model: model.id,
							error: errorDisplayText(message),
						});
						continue;
					}
					return message.content
						.filter(
							(block): block is Extract<(typeof message.content)[number], { type: "text" }> =>
								block.type === "text",
						)
						.map(block => block.text)
						.join("\n")
						.trim();
				} catch (error) {
					if (stale.signal.aborted || via.refusal() !== undefined) return STALE;
					if (signal?.aborted) return null;
					walk.note(model, error);
					logger.warn("Mnemopi: memory completion model threw; trying the next configured fallback.", {
						provider: model.provider,
						model: model.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return null;
		};

		if (!turn || !turnRequest) {
			const result = await pass(resolveMemoryCompletionInput(prompt, opts), noConversationRequest);
			return result === STALE ? null : result;
		}
		const first = await pass(resolveMemoryCompletionInput(prompt, opts), sessionMemorySend(turnRequest));
		if (first !== STALE) return first;
		const { request: rebuilt, input, dropped } = await rebuildRetainedTurn(turn);
		if (!rebuilt || input === undefined) {
			logger.warn("Mnemopi: dropped a retained turn's fact extraction after a stale refusal", { cause: dropped });
			return { dropped: dropped ?? "the turn could not be built again" };
		}
		const second = await pass(
			resolveMemoryCompletionInput(prompt, { ...opts, task: { kind: "memory-extraction", input } }),
			sessionMemorySend(rebuilt),
		);
		if (second !== STALE) {
			if (!second?.trim()) {
				logger.warn("Mnemopi: a retained turn's rebuilt fact extraction gave no text; extracting it locally");
			}
			return { text: second, input };
		}
		const cause = rebuilt.refusal()?.message ?? "the rebuilt request was refused as stale";
		logger.warn("Mnemopi: dropped a retained turn's fact extraction after a second stale refusal", { cause });
		return { dropped: cause };
	};
}

async function resolveMnemopiProviderOptions(
	config: MnemopiBackendConfig,
	settings: MemoryBackendStartOptions["settings"],
	modelRegistry: ModelRegistry,
	sessionId: string,
	usageLedger: Partial<JudgmentUsageLedger>,
	sideStream: NoConversationSideStream,
): Promise<MnemopiProviderOptions> {
	const base: MnemopiProviderOptions = {
		noEmbeddings: config.providerOptions.noEmbeddings,
		embeddingModel: config.providerOptions.embeddingModel,
		embeddingApiUrl: config.providerOptions.embeddingApiUrl,
		embeddingApiKey:
			config.providerOptions.embeddingApiKey ??
			(await openrouterKeyResolver(modelRegistry, sessionId, config.providerOptions.embeddingApiUrl)),
		llm: false,
	};

	if (config.llmMode === "none") return base;

	// An explicitly configured external Mnemopi endpoint remains authoritative;
	// role selection only supplies the normal managed-model path.
	if (config.llmMode === "remote") {
		return {
			...base,
			llm: {
				baseUrl: config.llmBaseUrl,
				apiKey:
					config.llmApiKey ??
					(config.llmBaseUrl === undefined
						? undefined
						: await openrouterKeyResolver(modelRegistry, sessionId, config.llmBaseUrl)),
				model: config.llmModel,
			},
		};
	}

	try {
		const candidates = resolveRoleChain("memory", settings, roleCandidatePool("memory", settings, modelRegistry));
		const primary = candidates[0]?.model;
		if (!primary) {
			logger.warn("Mnemopi: llmMode=smol but no memory model resolved; continuing without LLM.");
			return base;
		}

		const complete = createMemoryCompletion(candidates, modelRegistry, sessionId, usageLedger, sideStream);

		return {
			...base,
			llm:
				primary.api === "local-inference"
					? {
							complete,
							// No `extractionPrompt`: resolveMemoryCompletionInput supplies the
							// instructions as a system turn for every extraction call, so anything
							// rendered here would be built in code and then discarded.
							consolidationPrompt: memoryConsolidationPrompt,
						}
					: complete,
		};
	} catch (error) {
		logger.warn("Mnemopi: memory LLM resolution failed; continuing without LLM.", { error: String(error) });
		return base;
	}
}

function getMnemopiSessionStateFromParent(options: MemoryBackendStartOptions): MnemopiSessionStateApi | undefined {
	const parent = options.parentMnemopiSessionState;
	return parent?.aliasOf ?? parent;
}

export function getMnemopiDbDirForTests(session: AgentSession): string | undefined {
	const state = getMnemopiSessionState(session);
	return state ? path.dirname(state.config.dbPath) : undefined;
}

/**
 * Best-effort removal of a SQLite DB file and its WAL/SHM sidecars.
 *
 * Windows keeps `-wal`/`-shm` busy briefly after the DB handle closes, so a
 * single `rm` races with EBUSY/EPERM. Retry a handful of times before giving
 * up; `force: true` already makes "missing" a non-error.
 */
async function removeDbFiles(dbPaths: readonly string[]): Promise<void> {
	for (const dbPath of dbPaths) {
		for (const suffix of ["", "-wal", "-shm"]) {
			await removeWithRetries(`${dbPath}${suffix}`).catch(error => {
				// `force: true` already makes ENOENT a non-error; anything else
				// after the full retry window means the DB is genuinely locked and
				// the user's "Memory cleared" message would be misleading. Log so
				// the failure is diagnosable without blocking the clear flow.
				const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
				if (code !== "ENOENT") {
					logger.warn("Mnemopi: failed to remove DB file after retries", { path: `${dbPath}${suffix}`, code });
				}
			});
		}
	}
}

const kRemoveRetries = 40;
const kRemoveRetryDelayMs = 25;
const kRetryableRemoveErrorCodes = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

async function removeWithRetries(target: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await rm(target, { force: true });
			return;
		} catch (err) {
			const retryable =
				typeof err === "object" &&
				err !== null &&
				"code" in err &&
				typeof err.code === "string" &&
				kRetryableRemoveErrorCodes.has(err.code);
			if (!retryable || attempt >= kRemoveRetries) throw err;
			await Bun.sleep(kRemoveRetryDelayMs);
		}
	}
}
