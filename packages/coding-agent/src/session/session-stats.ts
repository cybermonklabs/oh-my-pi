import { type Agent, type AgentMessage, type Tokenizer, tokenizerEncodingForModel } from "@oh-my-pi/pi-agent-core";
import {
	calculatePromptTokens,
	findTranscriptUsageAnchor,
	isTranscriptUsageAnchor,
	promptTokensOmitOutput,
	type TranscriptUsageAnchor,
	usageTailStart,
} from "@oh-my-pi/pi-agent-core/compaction";
import { isEstimateCacheable, registerMessageCacheInvalidator } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AssistantMessage, Model, ProviderResponseMetadata, Usage } from "@oh-my-pi/pi-ai";
import {
	historyRewriteAt,
	isSurvivingAssistant,
	type ReplayRequestState,
	withCredentialRedaction,
	withoutUnreplayedBlocks,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { type } from "@oh-my-pi/omptype";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";

import type { ContextUsage } from "../extensibility/extensions/types";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { RemoteUsage } from "../thread/services/auth-remote";
import {
	computeNonMessageBreakdown,
	computeNonMessageTokens,
	computeSessionToolSchemaTokens,
	type NonMessageTokenSource,
} from "./context-usage";
import type { ContextUsageBreakdown, SessionStats } from "./agent-session-types";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { getLatestCompactionEntry } from "./session-context";
import { isUsageWindowBoundary } from "./session-usage";

/** Non-message accounting recorded with a provider prompt. */
interface NonMessageSnapshot {
	nonMessageTokens: number;
	/** Schema tokens inside `nonMessageTokens`; absent on snapshots that predate the field. */
	toolSchemaTokens?: number;
}

interface PendingContextSnapshot {
	promptTokens: number;
	nonMessageTokens: number;
	toolSchemaTokens: number;
	cutoffCount: number;
	/** The reply whose billed usage `promptTokens` was derived from; absent for a local count. */
	anchor?: AssistantMessage;
	/**
	 * Compaction epoch at rebase time. Distinguishes a genuinely fresh in-turn
	 * anchor (same epoch) from a post-cutoff anchor that predates a mid-run
	 * compaction (older epoch) so the latter never out-ranks this snapshot.
	 */
	epoch: number;
	/** Image policy under which this snapshot was counted. */
	imagePlaceholder: string | undefined;
}

/** Capabilities the stats tracker borrows from its owning session. */
export interface SessionStatsTrackerHost {
	session: NonMessageTokenSource & { readonly settings?: Settings };
	agent: Agent;
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	model(): Model | undefined;
}

export interface AuthoritativeServerOccupancy {
	/** Server occupancy plus post-anchor additions, without local pruning deductions. */
	readonly tokens: number;
	readonly anchorMessage: AssistantMessage;
}

/** Whether this assistant has current server occupancy rather than billing or a local estimate. */
export function isAuthoritativeServerAnchor(
	message: AgentMessage | undefined,
	model: Pick<Model, "provider" | "id">,
): message is AssistantMessage & { usage: Usage & { contextTokens: number } } {
	if (message?.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") {
		return false;
	}
	if (message.provider !== model.provider || message.model !== model.id) return false;
	const tokens = message.usage?.contextTokens;
	return (
		typeof tokens === "number" &&
		Number.isFinite(tokens) &&
		tokens > 0 &&
		message.usage.contextTokensSource !== "estimate"
	);
}

/** Count only messages the server has not already included in the anchor's usage. */
export function countServerOccupancyTail(
	tokenizer: Tokenizer,
	messages: readonly AgentMessage[],
	anchorIndex: number,
): number {
	let tokens = 0;
	for (let index = usageTailStart(messages, anchorIndex); index < messages.length; index++) {
		tokens += tokenizer.countMessage(messages[index]);
	}
	return tokens;
}

/** Model calls belonging to the same active transcript window as `agent.state.messages`. */
export function forEachActiveModelUsage(branch: readonly SessionEntry[], visit: (usage: Usage) => void): void {
	const latestCompaction = getLatestCompactionEntry(branch);
	const compactionIndex = latestCompaction ? branch.lastIndexOf(latestCompaction) : -1;
	let resetIndex = -1;
	for (let index = branch.length - 1; index > compactionIndex; index--) {
		if (branch[index]!.type === "reset_boundary") {
			resetIndex = index;
			break;
		}
	}
	let startIndex = 0;
	if (resetIndex > compactionIndex) {
		startIndex = resetIndex + 1;
	} else if (latestCompaction) {
		// From the end: a compaction keeps the entries just before it.
		const firstKeptIndex = branch.findLastIndex(entry => entry.id === latestCompaction.firstKeptEntryId);
		startIndex = firstKeptIndex >= 0 ? firstKeptIndex : compactionIndex + 1;
		while (startIndex > 0 && !isUsageWindowBoundary(branch[startIndex - 1]!)) startIndex--;
	}
	for (let index = startIndex; index < branch.length; index++) {
		const entry = branch[index]!;
		if (entry.type === "model_usage") visit(entry.usage);
	}
}

/** The usages {@link forEachActiveModelUsage} visits on one branch view, as far as it was read. */
interface ActiveUsageScan {
	/** {@link SessionManager.editRevision} at the scan: an entry edited in place since is read again. */
	readonly editRevision: number;
	scanned: number;
	readonly usages: Usage[];
}

const activeUsageScans = new WeakMap<readonly SessionEntry[], ActiveUsageScan>();

/**
 * The usages {@link forEachActiveModelUsage} visits on `session`'s branch, in its order. Every turn asks, so a later
 * call reads only the entries added since, and those of the new window once a compaction or a `/clear` moved it.
 */
export function activeModelUsages(session: Pick<SessionManager, "getBranchView" | "editRevision">): readonly Usage[] {
	const branch = session.getBranchView();
	const { editRevision } = session;
	let scan = activeUsageScans.get(branch);
	if (!scan || scan.editRevision !== editRevision) {
		scan = { editRevision, scanned: 0, usages: [] };
		activeUsageScans.set(branch, scan);
	}
	const { usages } = scan;
	for (; scan.scanned < branch.length; scan.scanned++) {
		const entry = branch[scan.scanned]!;
		if (entry.type === "model_usage") usages.push(entry.usage);
		else if (entry.type === "compaction" || entry.type === "reset_boundary") {
			usages.length = 0;
			forEachActiveModelUsage(branch, usage => usages.push(usage));
			scan.scanned = branch.length;
			break;
		}
	}
	return usages;
}

/** The request whose replay of the provider anchor's answer is counted. */
export interface ContextAnswerReader {
	tokenizer: Tokenizer;
	model: Model | undefined;
	excludedMessage?: AgentMessage;
}

export interface ContextAnswer {
	message: AgentMessage;
	tokens: number;
	readerTokens: number;
}

type UsageAnchor = Pick<TranscriptUsageAnchor, "index" | "message">;

/** Counts every in-place rewrite of a message (prune, shake, image strip) in any session. */
let messageRewrites = 0;
registerMessageCacheInvalidator(() => {
	messageRewrites++;
});

/**
 * What the context figure reads from every message of one transcript array, read once per message as the array
 * grows: the agent appends to its array in place and replaces it otherwise. The scan keeps message positions,
 * rewrite times, the first image and settled token counts; the in-place writes that change those go through
 * `invalidateMessageCache` or the manager's `bodyRevision`, and a whole read of the session bumps its
 * `loadRevision`, so a scan made before any of those, of another array, under another tokenizer, or of an array cut
 * below its last scanned message is started again. Other in-place stamps, such as an anchor's `contextSnapshot`,
 * are read live on each call. Each call still walks the branch from the cut (`getBranchFromCut`) back to the newest
 * anchor or compaction, recounts the messages after the anchor and the unsettled ones. It holds the array and its
 * messages only weakly, so a compaction still frees the context it replaced.
 */
interface TranscriptScan {
	messages: WeakRef<readonly AgentMessage[]>;
	tokenizer: Tokenizer;
	rewrites: number;
	bodyRevision: number;
	loadRevision: number;
	scanned: number;
	last: WeakRef<AgentMessage> | undefined;
	/** Each message's first index, as `indexOf` finds it. */
	positions: WeakMap<AgentMessage, number>;
	/** The first index of an assistant turn with each timestamp. */
	assistantAt: Map<number, number>;
	/** `rewriteAt[index]`: the newest history rewrite before `index`, as `latestHistoryRewriteAt` gives it. */
	rewriteAt: (number | undefined)[];
	/** The first index holding an image, or `Infinity`. */
	firstImage: number;
	/** Messages counted into {@link settledTokens} or {@link unsettled}, read only for a figure with no anchor. */
	counted: number;
	/** `countMessage` of the counted messages whose estimate the tokenizer keeps. */
	settledTokens: number;
	/** Indices of the counted messages whose estimate it does not keep, counted again on each read. */
	unsettled: number[];
	/** The last answer counted with this scan's tokenizer, and what it was counted under. */
	answer: KeptAnswer | undefined;
}

interface KeptAnswer {
	message: WeakRef<AgentMessage>;
	model: Model | undefined;
	latest: boolean;
	credentialId: number | undefined;
	historyRewrittenAt: number | undefined;
	redact: boolean;
	tokens: number;
}

/** The image policy captured at conversion time, stamped on the reply before it is persisted. */
export const kRequestImagePlaceholder = Symbol("request-image-placeholder");

function holdsImage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "developer":
		case "custom":
		case "hookMessage":
		case "toolResult":
			return Array.isArray(message.content) && message.content.some(block => block.type === "image");
		case "bashExecution":
			return (message.images?.length ?? 0) > 0;
		case "fileMention":
			return message.files.some(file => file.image !== undefined);
		case "compactionSummary":
			return message.blocks
				? message.blocks.some(block => block.type === "image")
				: (message.images?.length ?? 0) > 0;
		default:
			return false;
	}
}

/** Provider usage can anchor only the image policy it charged, or an image-free legacy prompt. */
function sentImagesAsCounted(assistant: AssistantMessage, imageBefore: boolean, tokenizer: Tokenizer): boolean {
	const recorded = assistant.contextSnapshot?.imagePlaceholder;
	if (recorded !== undefined) return (recorded ?? undefined) === tokenizer.imagePlaceholder;
	return tokenizer.imagePlaceholder === undefined || !imageBefore;
}

/** The newest provider anchor on `branch` after its latest compaction, read back from the leaf. */
function newestUsageAnchor(branch: readonly SessionEntry[]): AssistantMessage | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "compaction") return undefined;
		if (entry.type === "message" && isTranscriptUsageAnchor(entry.message)) return entry.message;
	}
	return undefined;
}

/** Server-inserted result blocks are not generated output and are not covered by usage.output. */
function isServerToolResult(block: AssistantMessage["content"][number]): boolean {
	return block.type === "anthropicServerTool" && block.block.type !== "server_tool_use";
}

function correctedPromptTokens(assistant: AssistantMessage): number {
	const providerPromptTokens = assistant.contextSnapshot?.promptTokens ?? calculatePromptTokens(assistant.usage);
	return Math.max(0, providerPromptTokens - (assistant.contextSnapshot?.historyRewriteTokensRemoved ?? 0));
}

/** Computes session totals and tracks the in-flight context estimate. */
export class SessionStatsTracker {
	readonly #host: SessionStatsTrackerHost;
	#pendingContextSnapshot: PendingContextSnapshot | undefined;
	#contextUsageRevision = 0;
	#compactionEpoch = 0;
	#transcript: TranscriptScan | undefined;

	constructor(host: SessionStatsTrackerHost) {
		this.#host = host;
	}

	get #tokenizer() {
		return this.#host.agent.tokenizer;
	}

	/** Tool-schema tokens of the definitions the next request declares. */
	#currentToolSchemaTokens(tokenizer = this.#tokenizer): number {
		const session = this.#host.session;
		return computeSessionToolSchemaTokens(session, tokenizer, session.settings?.revision);
	}

	/**
	 * Whether `assistant`'s provider-reported prompt tokens are in `tokenizer`'s
	 * units. A turn billed under another encoding (o200k before a switch to a
	 * Claude model) measures the same history in different tokens, often 1.5×
	 * apart on code, so usage counts locally until the new model reports its own.
	 * An unresolvable billing model keeps the anchor: unknown is not different.
	 */
	#sharesEncoding(assistant: AssistantMessage, tokenizer: Tokenizer): boolean {
		const active = this.#host.agent.state.model;
		if (assistant.provider === active?.provider && assistant.model === active.id) return true;
		const billed = this.#host.modelRegistry.find(assistant.provider, assistant.model);
		return billed === undefined || tokenizerEncodingForModel(billed) === tokenizer.encoding;
	}

	/**
	 * The generated answer is capped at reported output; replayed server-tool results are charged in full. A count
	 * under the scan's tokenizer is kept on the scan and given again while the turn, the model, whether the turn is
	 * the latest, the credential, the rewrite before the turn and the redaction policy stay the same.
	 */
	#answerTokens(
		anchor: UsageAnchor,
		messages: readonly AgentMessage[],
		reader: ContextAnswerReader,
		scan: TranscriptScan,
	): number {
		const { tokenizer, model, excludedMessage } = reader;
		const message = messages[anchor.index];
		if (message === excludedMessage || message.role !== "assistant" || !isSurvivingAssistant(message, model)) {
			return 0;
		}
		const latest =
			messages.findLastIndex(
				candidate =>
					candidate !== excludedMessage &&
					candidate.role === "assistant" &&
					isSurvivingAssistant(candidate, model),
			) === anchor.index;
		const request = this.#replayRequest(message, model, scan.rewriteAt[anchor.index]);
		const settings = this.#host.session.settings;
		const redact = settings ? isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)) : undefined;
		const kept = tokenizer === scan.tokenizer ? scan.answer : undefined;
		if (
			kept?.message.deref() === message &&
			kept.model === model &&
			kept.latest === latest &&
			kept.credentialId === request.credentialId &&
			kept.historyRewrittenAt === request.historyRewrittenAt &&
			kept.redact === redact
		) {
			return kept.tokens;
		}
		const count = (turn: AssistantMessage): number =>
			latest ? tokenizer.countLatestTurn(turn) : tokenizer.countMessage(turn);
		const output = message.usage.output;
		const capped = (tokens: number): number => (output > 0 ? Math.min(output, tokens) : tokens);
		const replay = () => withoutUnreplayedBlocks(message, model, request);
		const replayed = redact === undefined ? replay() : withCredentialRedaction(redact, replay);
		let tokens: number;
		if (replayed.content.some(isServerToolResult)) {
			const generated = replayed.content.filter(block => !isServerToolResult(block));
			const results = replayed.content.filter(isServerToolResult);
			tokens = capped(count({ ...replayed, content: generated })) + count({ ...replayed, content: results });
		} else {
			tokens = capped(count(replayed));
		}
		// Without settings the replay follows the process-wide redaction switch, which no kept input records; an
		// unsettled turn may still change in place without a rewrite.
		if (tokenizer === scan.tokenizer && redact !== undefined && isEstimateCacheable(message)) {
			scan.answer = {
				message: new WeakRef(message),
				model,
				latest,
				credentialId: request.credentialId,
				historyRewrittenAt: request.historyRewrittenAt,
				redact,
				tokens,
			};
		}
		return tokens;
	}

	/**
	 * What `model`'s request replays assistant turn `message` under (`withoutUnreplayedBlocks`): the session's active
	 * OAuth credential for `model`'s provider (when any) and `historyRewrittenAt`, the newest history rewrite before
	 * the turn. Because the credential comes from `oauth.accounts` and the rewrite from the transcript, the count
	 * keeps reasoning the request drops when the session has not used or pinned an OAuth account for the provider,
	 * when the active credential is a stored API key or environment key, when the request rotates credentials at
	 * send time, or when a rewrite is stamped only on the request's copy of a message.
	 */
	#replayRequest(
		message: AssistantMessage,
		model: Model | undefined,
		historyRewrittenAt: number | undefined,
	): ReplayRequestState {
		const credentialId =
			model && message.credentialId !== undefined
				? this.#host.modelRegistry.authStorage.oauth
						.accounts(model.provider, this.#host.agent.sessionId)
						.find(account => account.active)?.credentialId
				: undefined;
		return { credentialId, historyRewrittenAt };
	}

	/** The scan of `messages`, the agent's transcript, read up to its end. */
	#scanTranscript(messages: readonly AgentMessage[], tokenizer: Tokenizer): TranscriptScan {
		const { bodyRevision, loadRevision } = this.#host.sessionManager;
		let scan = this.#transcript;
		if (
			scan?.messages.deref() !== messages ||
			scan.tokenizer !== tokenizer ||
			scan.rewrites !== messageRewrites ||
			scan.bodyRevision !== bodyRevision ||
			scan.loadRevision !== loadRevision ||
			messages.length < scan.scanned ||
			(scan.scanned > 0 && messages[scan.scanned - 1] !== scan.last?.deref())
		) {
			scan = {
				messages: new WeakRef(messages),
				tokenizer,
				rewrites: messageRewrites,
				bodyRevision,
				loadRevision,
				scanned: 0,
				last: undefined,
				positions: new WeakMap(),
				assistantAt: new Map(),
				rewriteAt: [undefined],
				firstImage: Number.POSITIVE_INFINITY,
				counted: 0,
				settledTokens: 0,
				unsettled: [],
				answer: undefined,
			};
			this.#transcript = scan;
		}
		if (scan.scanned === messages.length) return scan;
		for (let index = scan.scanned; index < messages.length; index++) {
			const message = messages[index];
			if (!scan.positions.has(message)) scan.positions.set(message, index);
			if (message.role === "assistant" && !scan.assistantAt.has(message.timestamp)) {
				scan.assistantAt.set(message.timestamp, index);
			}
			const before = scan.rewriteAt[index];
			const at = historyRewriteAt(message);
			scan.rewriteAt.push(at !== undefined && (before === undefined || at > before) ? at : before);
			if (scan.firstImage === Number.POSITIVE_INFINITY && holdsImage(message)) scan.firstImage = index;
		}
		scan.scanned = messages.length;
		scan.last = new WeakRef(messages[messages.length - 1]);
		return scan;
	}

	/** `countMessages` of the scanned transcript `messages`, counting again only what the tokenizer does not keep. */
	#transcriptTokens(scan: TranscriptScan, messages: readonly AgentMessage[]): number {
		for (; scan.counted < messages.length; scan.counted++) {
			const message = messages[scan.counted];
			if (isEstimateCacheable(message)) scan.settledTokens += scan.tokenizer.countMessage(message);
			else scan.unsettled.push(scan.counted);
		}
		let tokens = scan.settledTokens;
		for (const index of scan.unsettled) tokens += scan.tokenizer.countMessage(messages[index]);
		return tokens;
	}

	/** Newest usable provider anchor under the active request's image policy and compaction epoch. */
	#usageAnchor(
		branchEntries: readonly SessionEntry[],
		activeMessages: readonly AgentMessage[],
		scan: TranscriptScan,
	): UsageAnchor | undefined {
		const pending = this.#pendingContextSnapshot;
		const tokenizer = this.#tokenizer;
		if (branchEntries.length === 0) {
			if (pending) return undefined;
			const live = findTranscriptUsageAnchor(activeMessages);
			return live &&
				sentImagesAsCounted(live.message, scan.firstImage < live.index, tokenizer) &&
				this.#sharesEncoding(live.message, tokenizer)
				? live
				: undefined;
		}
		const stored = newestUsageAnchor(branchEntries);
		if (!stored) return undefined;
		// The transcript's copy of a stored turn may match it only by timestamp.
		const index = scan.positions.get(stored) ?? scan.assistantAt.get(stored.timestamp) ?? -1;
		if (index === -1) return undefined;
		// A branch-local shake may have credited this anchor without altering the journal row.
		const projected = activeMessages[index];
		const message = projected?.role === "assistant" ? projected : stored;
		const epoch = message.contextSnapshot?.compactionEpoch ?? 0;
		const outranksPending = !pending || (index >= pending.cutoffCount && epoch >= pending.epoch);
		return outranksPending &&
			sentImagesAsCounted(message, scan.firstImage < index, tokenizer) &&
			this.#sharesEncoding(message, tokenizer)
			? { message, index }
			: undefined;
	}

	/**
	 * Anchored used-token arithmetic shared by every anchored branch: provider
	 * base + non-message change since the anchor + local tail + pending.
	 *
	 * Non-schema overhead only ever adds growth. Schema tokens move both ways:
	 * the provider base already contains every schema it was sent, so a roster
	 * shrink or a switch to a model that defers schemas must leave the base.
	 */
	#anchoredUsedTokens(
		base: number,
		anchor: NonMessageSnapshot,
		current: Required<NonMessageSnapshot>,
		tailFromIndex: number,
		activeMessages: readonly AgentMessage[],
		pendingTokens: number,
		tokenizer: Tokenizer,
	): number {
		const nonMessageDelta =
			anchor.toolSchemaTokens === undefined
				? Math.max(0, current.nonMessageTokens - anchor.nonMessageTokens)
				: Math.max(
						0,
						current.nonMessageTokens -
							current.toolSchemaTokens -
							(anchor.nonMessageTokens - anchor.toolSchemaTokens),
					) +
					current.toolSchemaTokens -
					anchor.toolSchemaTokens;
		return (
			Math.max(0, base + nonMessageDelta) +
			tokenizer.countMessages(activeMessages.slice(tailFromIndex)) +
			pendingTokens
		);
	}

	/**
	 * Token totals of {@link getSessionStats} without the message counts or the
	 * context breakdown — for per-turn accounting (goal budgets) that only
	 * needs the counters.
	 */
	getTokenTotals(): SessionStats["tokens"] {
		const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const addUsage = (usage: Usage): void => {
			tokens.input += usage.input;
			tokens.output += usage.output;
			tokens.reasoning += usage.reasoningTokens ?? 0;
			tokens.cacheRead += usage.cacheRead;
			tokens.cacheWrite += usage.cacheWrite;
			tokens.total += usage.totalTokens;
		};
		for (const message of this.#host.agent.state.messages) {
			if (message.role === "assistant") {
				if (message.usage) addUsage(message.usage);
			} else if (message.role === "toolResult" && message.toolName === "task") {
				const usage = taskToolUsage(message.details);
				if (usage) addUsage(usage);
			}
		}
		for (const usage of activeModelUsages(this.#host.sessionManager)) addUsage(usage);
		return tokens;
	}

	/** Returns aggregate message, token, and cost statistics for the session. */
	getSessionStats(): SessionStats {
		const state = this.#host.agent.state;
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let toolCalls = 0;
		let totalInput = 0;
		let totalOutput = 0;
		let totalCacheRead = 0;
		let totalReasoning = 0;
		let totalCacheWrite = 0;
		let totalTokens = 0;
		let totalCost = 0;
		let totalPremiumRequests = 0;
		let creditCost = 0;
		let committedCreditCost = 0;
		let committedAcuCost = 0;
		let hasCredits = false;
		let tokensMissingCalls = 0;
		const routedModels: Record<string, number> = {};
		const editRejections: Record<string, number> = {};
		const addUsage = (usage: Usage): void => {
			totalInput += usage.input;
			totalOutput += usage.output;
			totalReasoning += usage.reasoningTokens ?? 0;
			totalCacheRead += usage.cacheRead;
			totalCacheWrite += usage.cacheWrite;
			totalTokens += usage.totalTokens;
			totalPremiumRequests += usage.premiumRequests ?? 0;
			totalCost += usage.cost.total;
			if (usage.tokensMissing) tokensMissingCalls++;
			const credits = usage.credits;
			if (credits !== undefined) {
				hasCredits = true;
				creditCost += credits.cost ?? 0;
				committedCreditCost += credits.committedCost ?? 0;
				committedAcuCost += credits.acuCost ?? 0;
			}
		};
		for (const message of state.messages) {
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.toolName === "task") {
					const usage = taskToolUsage(message.details);
					if (usage) addUsage(usage);
				} else if (message.toolName === "edit" && message.isError) {
					const { details } = message;
					if (details && typeof details === "object" && "errorKind" in details) {
						const kind = details.errorKind;
						if (typeof kind === "string") editRejections[kind] = (editRejections[kind] ?? 0) + 1;
					}
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				for (const content of message.content) {
					if (content.type === "toolCall") toolCalls++;
				}
				// Persisted and imported transcripts can predate usage metadata despite the current message type.
				const usage = message.usage;
				if (!usage) continue;
				addUsage(usage);
				if (message.upstreamModel !== undefined) {
					routedModels[message.upstreamModel] = (routedModels[message.upstreamModel] ?? 0) + 1;
				}
			}
		}
		for (const usage of activeModelUsages(this.#host.sessionManager)) addUsage(usage);
		return {
			sessionFile: this.#host.sessionManager.getSessionFile(),
			sessionId: this.#host.sessionManager.getSessionId(),
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages: state.messages.length,
			tokens: {
				input: totalInput,
				output: totalOutput,
				reasoning: totalReasoning,
				cacheRead: totalCacheRead,
				cacheWrite: totalCacheWrite,
				total: totalTokens,
			},
			cost: totalCost,
			premiumRequests: totalPremiumRequests,
			...(tokensMissingCalls > 0 ? { tokensMissingCalls } : undefined),
			...(hasCredits
				? {
						credits: {
							cost: creditCost,
							committedCost: committedCreditCost,
							acuCost: committedAcuCost,
						},
					}
				: undefined),
			...(Object.keys(routedModels).length > 0 ? { routedModels } : undefined),
			...(Object.keys(editRejections).length > 0 ? { editRejections } : undefined),
			contextUsage: this.getContextUsage(),
		};
	}

	/** Resolves active context token count against provider anchors, pending snapshots, and live tail. */
	#computeUsedTokens(
		tokenizer: Tokenizer,
		current: Required<NonMessageSnapshot>,
		pendingMessages?: AgentMessage[],
	): { usedTokens: number; anchored: boolean; anchor?: AssistantMessage } {
		const pendingTokens =
			pendingMessages && pendingMessages.length > 0 ? tokenizer.countMessages(pendingMessages) : 0;
		const activeMessages = this.#host.agent.state.messages;
		const scan = this.#scanTranscript(activeMessages, tokenizer);
		const anchor = this.#usageAnchor(this.#host.sessionManager.getBranchFromCut(), activeMessages, scan);
		const pending = this.#pendingContextSnapshot;
		let usedTokens: number;
		let anchored = true;
		if (anchor) {
			let base = correctedPromptTokens(anchor.message);
			if (promptTokensOmitOutput(anchor.message.usage)) {
				base += this.#answerTokens(anchor, activeMessages, { tokenizer, model: this.#host.model() }, scan);
			}
			usedTokens = this.#anchoredUsedTokens(
				base,
				anchor.message.contextSnapshot ?? current,
				current,
				usageTailStart(activeMessages, anchor.index),
				activeMessages,
				pendingTokens,
				tokenizer,
			);
		} else if (pending && pending.imagePlaceholder === tokenizer.imagePlaceholder) {
			usedTokens = this.#anchoredUsedTokens(
				pending.promptTokens,
				pending,
				current,
				pending.cutoffCount,
				activeMessages,
				pendingTokens,
				tokenizer,
			);
		} else {
			anchored = false;
			usedTokens = current.nonMessageTokens + this.#transcriptTokens(scan, activeMessages) + pendingTokens;
		}
		return { usedTokens, anchored, anchor: anchor?.message ?? (anchored ? pending?.anchor : undefined) };
	}

	/**
	 * Resolve the newest persisted server report after the last compaction or reset, never a pending snapshot.
	 * Aborted and failed turns carry no report, so they count as additions after the previous one. A newer
	 * estimate, another model's turn, or a rejection demanding a shorter history voids it instead.
	 */
	getServerManagedOccupancy(
		model: Pick<Model, "provider" | "id">,
		pendingMessages?: readonly AgentMessage[],
	): AuthoritativeServerOccupancy | undefined {
		const branch = this.#host.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type === "compaction" || entry.type === "reset_boundary") break;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const anchorMessage = entry.message;
			if (
				anchorMessage.stopReason === "aborted" ||
				(anchorMessage.stopReason === "error" && anchorMessage.errorRequiresCompaction !== true)
			) {
				continue;
			}
			if (!isAuthoritativeServerAnchor(anchorMessage, model)) return undefined;
			const snapshot = anchorMessage.contextSnapshot;
			// A reopened session's process-local epoch restarts at zero.
			if (!((snapshot?.compactionEpoch ?? 0) >= this.#compactionEpoch)) return undefined;

			const messages = this.#host.agent.state.messages;
			let anchorIndex = messages.lastIndexOf(anchorMessage);
			if (anchorIndex < 0) {
				anchorIndex = messages.findLastIndex(
					message =>
						message.role === "assistant" &&
						message.timestamp === anchorMessage.timestamp &&
						message.model === anchorMessage.model &&
						message.provider === anchorMessage.provider,
				);
			}
			if (anchorIndex < 0) return undefined;

			const tokenizer = this.#tokenizer;
			let nonMessageGrowth = 0;
			if (snapshot) {
				const current = this.#currentNonMessageSnapshot(tokenizer);
				if (snapshot.toolSchemaTokens === undefined) {
					nonMessageGrowth = Math.max(0, current.nonMessageTokens - snapshot.nonMessageTokens);
				} else {
					const schemaDelta = current.toolSchemaTokens - snapshot.toolSchemaTokens;
					nonMessageGrowth =
						Math.max(0, schemaDelta) +
						Math.max(0, current.nonMessageTokens - snapshot.nonMessageTokens - schemaDelta);
				}
			}
			return {
				anchorMessage,
				tokens:
					anchorMessage.usage.contextTokens +
					nonMessageGrowth +
					countServerOccupancyTail(tokenizer, messages, anchorIndex) +
					(pendingMessages ? tokenizer.countMessages(pendingMessages) : 0),
			};
		}
		return undefined;
	}

	/** Returns the current provider-context token breakdown. */
	getContextBreakdown(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined {
		const rawContextWindow = options?.contextWindow ?? this.#host.model()?.contextWindow ?? 0;
		const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : 0;
		const tokenizer = this.#tokenizer;
		const revision = this.#host.session.settings?.revision;
		const { skillsTokens, instructionFilesTokens, toolsTokens, systemContextTokens, systemPromptTokens } =
			computeNonMessageBreakdown(this.#host.session, tokenizer, revision);
		const categoryNonMessageTokens =
			skillsTokens + instructionFilesTokens + toolsTokens + systemContextTokens + systemPromptTokens;
		const current = {
			nonMessageTokens: computeNonMessageTokens(this.#host.session, tokenizer, revision),
			toolSchemaTokens: toolsTokens,
		};
		const { usedTokens, anchored, anchor } = this.#computeUsedTokens(tokenizer, current, options?.pendingMessages);
		return {
			contextWindow,
			anchored,
			anchor,
			usedTokens,
			systemPromptTokens,
			systemToolsTokens: toolsTokens,
			systemContextTokens,
			instructionFilesTokens,
			skillsTokens,
			messagesTokens: Math.max(0, usedTokens - categoryNonMessageTokens),
		};
	}

	/** Returns current context tokens, capacity, and percentage. */
	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined {
		const rawContextWindow = options?.contextWindow ?? this.#host.model()?.contextWindow ?? 0;
		const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : 0;
		const tokenizer = this.#tokenizer;
		const current = this.#currentNonMessageSnapshot(tokenizer);
		const { usedTokens } = this.#computeUsedTokens(tokenizer, current);
		return {
			tokens: usedTokens,
			contextWindow,
			percent: contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0,
		};
	}

	/** Anchor answer included in the status figure, compared with another request's replay of it. */
	getContextAnswer(reader: ContextAnswerReader): ContextAnswer | undefined {
		const messages = this.#host.agent.state.messages;
		const tokenizer = this.#tokenizer;
		const scan = this.#scanTranscript(messages, tokenizer);
		const anchor = this.#usageAnchor(this.#host.sessionManager.getBranchFromCut(), messages, scan);
		if (!anchor || !promptTokensOmitOutput(anchor.message.usage)) return undefined;
		return {
			message: messages[anchor.index],
			tokens: this.#answerTokens(anchor, messages, { tokenizer, model: this.#host.model() }, scan),
			readerTokens: this.#answerTokens(anchor, messages, reader, scan),
		};
	}

	/** Monotonic revision for in-flight context snapshot changes. */
	get revision(): number {
		return this.#contextUsageRevision;
	}

	/**
	 * Monotonic compaction epoch, bumped whenever history is compacted. Stamped
	 * onto each assistant snapshot at record time so {@link getContextBreakdown}
	 * can reject a post-cutoff anchor whose usage predates the last compaction.
	 */
	get compactionEpoch(): number {
		return this.#compactionEpoch;
	}

	/**
	 * Non-message accounting for a provider response: the values captured for
	 * the in-flight request, or the current values when none is pending.
	 */
	nonMessageSnapshot(): Required<NonMessageSnapshot> {
		const pending = this.#pendingContextSnapshot;
		if (pending) return { nonMessageTokens: pending.nonMessageTokens, toolSchemaTokens: pending.toolSchemaTokens };
		return this.#currentNonMessageSnapshot();
	}

	#currentNonMessageTokens(tokenizer = this.#tokenizer): number {
		const session = this.#host.session;
		return computeNonMessageTokens(session, tokenizer, session.settings?.revision);
	}

	#currentNonMessageSnapshot(tokenizer = this.#tokenizer): Required<NonMessageSnapshot> {
		return {
			nonMessageTokens: this.#currentNonMessageTokens(tokenizer),
			toolSchemaTokens: this.#currentToolSchemaTokens(tokenizer),
		};
	}

	/** A held change may fold after prompt setup. Anchor the reply to the head this request captured. */
	capturePendingHead(): void {
		const pending = this.#pendingContextSnapshot;
		if (!pending) return;
		const tokenizer = this.#tokenizer;
		const nonMessageTokens = this.#currentNonMessageTokens(tokenizer);
		const toolSchemaTokens = this.#currentToolSchemaTokens(tokenizer);
		if (pending.nonMessageTokens === nonMessageTokens && pending.toolSchemaTokens === toolSchemaTokens) return;
		pending.promptTokens = Math.max(0, pending.promptTokens + nonMessageTokens - pending.nonMessageTokens);
		pending.nonMessageTokens = nonMessageTokens;
		pending.toolSchemaTokens = toolSchemaTokens;
		this.#contextUsageRevision++;
	}

	/** Copy the projected anchor snapshot and credit the prefix that the provider previously billed. */
	shakeAnchorSnapshot(
		assistant: AssistantMessage,
		tokensRemoved: number,
	): NonNullable<AssistantMessage["contextSnapshot"]> {
		const snapshot = assistant.contextSnapshot ?? {
			promptTokens: calculatePromptTokens(assistant.usage),
			...this.#currentNonMessageSnapshot(),
			compactionEpoch: this.#compactionEpoch,
		};
		return {
			...snapshot,
			historyRewriteTokensRemoved: (snapshot.historyRewriteTokensRemoved ?? 0) + Math.floor(tokensRemoved),
		};
	}

	/** Sets or clears the in-flight context snapshot. */
	setPendingSnapshot(
		snapshot: Omit<PendingContextSnapshot, "epoch" | "toolSchemaTokens" | "imagePlaceholder"> | undefined,
	): void {
		this.#pendingContextSnapshot = snapshot
			? {
					...snapshot,
					toolSchemaTokens: this.#currentToolSchemaTokens(),
					epoch: this.#compactionEpoch,
					imagePlaceholder: this.#tokenizer.imagePlaceholder,
				}
			: undefined;
		this.#contextUsageRevision++;
	}

	/** Recomputes an in-flight snapshot after history is compacted or rewritten. */
	rebaseAfterCompaction(): void {
		this.#compactionEpoch++;
		if (!this.#pendingContextSnapshot) return;
		const tokenizer = this.#tokenizer;
		const nonMessageTokens = this.#currentNonMessageTokens(tokenizer);
		const messages = this.#host.agent.state.messages;
		this.setPendingSnapshot({
			promptTokens: nonMessageTokens + tokenizer.countMessages(messages),
			nonMessageTokens,
			cutoffCount: messages.length,
		});
	}

	/** Records provider usage headers against the credential that signed the request. */
	ingestProviderUsageHeaders(response: ProviderResponseMetadata, model?: Model): void {
		const provider = model?.provider;
		if (!provider) return;
		const { usage } = this.#host.modelRegistry.authStorage;
		const options = {
			sessionId: this.#host.agent.sessionId,
			baseUrl: this.#host.modelRegistry.getProviderBaseUrl?.(provider),
			responseStatus: response.status,
			credentialId: response.credentialId,
		};
		if (usage instanceof RemoteUsage) usage.recordHeaders(provider, response.headers, options);
		else usage.ingestHeaders(provider, response.headers, options);
	}
}

function taskToolUsage(details: unknown): Usage | undefined {
	if (!details || typeof details !== "object") return undefined;
	const usage = Reflect.get(details, "usage");
	return isUsage(usage) ? usage : undefined;
}

const UsageShape = type({
	input: "number",
	output: "number",
	cacheRead: "number",
	cacheWrite: "number",
	totalTokens: "number",
	cost: { total: "number" },
});

function isUsage(value: unknown): value is Usage {
	return UsageShape.allows(value);
}
