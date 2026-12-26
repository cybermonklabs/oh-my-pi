import { isConversationalUser, isPerCallContextMessage } from "../utils/block-symbols";
import { isRecord } from "../utils";
import {
	ANTHROPIC_MAX_BREAKPOINTS,
	type CacheControlEphemeral,
	type ContentBlockParam,
	type MessageCreateParamsStreaming,
	type MessageParam,
	type RawMessageDeltaEvent,
	type RawMessageStartEvent,
	parseAnthropicInputTransformationPath,
} from "./anthropic-wire";
import { claudeBillingHeaderPrefix } from "./claude-code-fingerprint";

interface Boundary {
	messageIndex: number;
	blockIndex: number;
}

interface Marker extends Boundary {
	position: number;
	block: ContentBlockParam;
	control: CacheControlEphemeral;
}

export interface SecondaryCacheMarker extends Boundary {
	control: CacheControlEphemeral;
	originalControl: CacheControlEphemeral;
	wasString: boolean;
}

interface Checkpoint extends Boundary {
	digest: string;
	control: CacheControlEphemeral;
	order: number;
	expiresAt: number;
	cachedTokens?: number;
}

interface CacheSession {
	checkpoints: Map<string, Checkpoint>;
	order: number;
	active: number;
}

export type AnthropicReturnCacheSessions = Map<string, CacheSession>;

const COMPLETED_STOPS: Record<string, true> = {
	end_turn: true,
	tool_use: true,
	stop_sequence: true,
	max_tokens: true,
	model_context_window_exceeded: true,
	server_timeout: true,
};

function isCacheableBlock(
	block: ContentBlockParam,
): block is Exclude<
	ContentBlockParam,
	{ type: "thinking" | "redacted_thinking" | "fallback" | "tool_addition" | "tool_removal" }
> {
	return (
		block.type !== "thinking" &&
		block.type !== "redacted_thinking" &&
		block.type !== "fallback" &&
		block.type !== "tool_addition" &&
		block.type !== "tool_removal"
	);
}

function applyCacheControlToMessage(message: MessageParam, control: CacheControlEphemeral): number | undefined {
	if (typeof message.content === "string") {
		message.content = [{ type: "text", text: message.content, cache_control: control }];
		return 0;
	}
	const blocks = message.content;
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (!isCacheableBlock(block)) continue;
		if ("cache_control" in block && block.cache_control != null) return;
		blocks[index] = { ...block, cache_control: control };
		return index;
	}
}

const ANTHROPIC_DECIMATION_INTERVAL = 15;

/**
 * Spend the breakpoints the head left on the message tail: newest message, every
 * 15th conversational turn, the newest before a per-call/turn-scoped mark, then the second-newest.
 */
export function applyPromptCaching(
	params: MessageCreateParamsStreaming,
	cacheControl?: CacheControlEphemeral,
): SecondaryCacheMarker | undefined {
	if (!cacheControl) return;
	let headBreakpoints = 0;
	for (const block of Array.isArray(params.system) ? params.system : []) {
		if (typeof block !== "string" && block?.cache_control != null) headBreakpoints++;
	}
	for (const tool of Array.isArray(params.tools) ? params.tools : []) {
		if (tool?.cache_control != null) headBreakpoints++;
	}
	const messageBudget = Math.max(0, ANTHROPIC_MAX_BREAKPOINTS - headBreakpoints);
	if (messageBudget <= 0 || params.messages.length === 0) return;
	// The `Continue.` pad after a trailing assistant is absent from the next
	// turn, so the rolling window anchors on the real assistant before it.
	const trailingIndex = params.messages.length - 1;
	const trailingMessage = params.messages[trailingIndex];
	const hasTrailingAssistantPad =
		trailingMessage?.role === "user" &&
		trailingMessage.content === "Continue." &&
		!isConversationalUser(trailingMessage) &&
		params.messages[trailingIndex - 1]?.role === "assistant";
	const messageEnd = hasTrailingAssistantPad ? trailingIndex - 1 : trailingIndex;

	// One backward walk finds the first mark and counts conversational turns before it.
	let markIndex = -1;
	let stableUserTurns = 0;
	const trailingCandidates: number[] = [];
	for (let index = messageEnd; index >= 0; index--) {
		const message = params.messages[index];
		if (!message) continue;
		if (message.clear_at === "next_user_message" || isPerCallContextMessage(message)) {
			markIndex = index;
			stableUserTurns = 0;
			continue;
		}
		// Control messages and reasoning-only replies hold no breakpoint: neither may take a tail slot.
		if (
			trailingCandidates.length < 2 &&
			(typeof message.content === "string" || message.content.some(isCacheableBlock))
		) {
			trailingCandidates.push(index);
		}
		if (isConversationalUser(message)) stableUserTurns++;
	}
	const stableMessageEnd = markIndex === -1 ? messageEnd : markIndex - 1;

	let appliedCount = 0;
	const decorate = (index: number): void => {
		const message = params.messages[index];
		if (appliedCount >= messageBudget || !message) return;
		if (applyCacheControlToMessage(message, { ...cacheControl }) !== undefined) appliedCount++;
	};
	if (trailingCandidates.length > 0) decorate(trailingCandidates[0]);
	// Checkpoints are generated newest-first on demand; re-decorating a message is a no-op.
	if (stableUserTurns >= ANTHROPIC_DECIMATION_INTERVAL) {
		let turnsSinceCheckpoint = stableUserTurns % ANTHROPIC_DECIMATION_INTERVAL;
		for (let index = stableMessageEnd; index >= 0 && appliedCount < messageBudget; index--) {
			const message = params.messages[index];
			if (!message || !isConversationalUser(message)) continue;
			if (turnsSinceCheckpoint > 0) {
				turnsSinceCheckpoint--;
				continue;
			}
			turnsSinceCheckpoint = ANTHROPIC_DECIMATION_INTERVAL - 1;
			decorate(index);
		}
	}
	if (stableMessageEnd < messageEnd && stableMessageEnd >= 0) decorate(stableMessageEnd);
	const messageIndex = trailingCandidates[1];
	if (appliedCount >= messageBudget || messageIndex === undefined) return;
	const message = params.messages[messageIndex];
	const wasString = typeof message.content === "string";
	const control = { ...cacheControl };
	const blockIndex = applyCacheControlToMessage(message, control);
	if (blockIndex === undefined) return;
	return { messageIndex, blockIndex, control, originalControl: cacheControl, wasString };
}

function blocksOf(content: MessageParam["content"]): ContentBlockParam[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

function compareBoundary(a: Boundary, b: Boundary): number {
	return a.messageIndex - b.messageIndex || a.blockIndex - b.blockIndex;
}

function scanMessages(params: MessageCreateParamsStreaming, checkpoint: Boundary | undefined) {
	if (!Array.isArray(params.messages)) return;
	const markers: Marker[] = [];
	let position = -1;
	let savedPosition: number | undefined;
	let previous: ContentBlockParam["type"] | undefined;
	for (const [messageIndex, message] of params.messages.entries()) {
		if (!isRecord(message) || (typeof message.content !== "string" && !Array.isArray(message.content))) return;
		for (const [blockIndex, block] of blocksOf(message.content).entries()) {
			if (!isRecord(block) || typeof block.type !== "string") return;
			if (previous !== block.type || (block.type !== "tool_use" && block.type !== "tool_result")) position++;
			previous = block.type;
			if (messageIndex === checkpoint?.messageIndex && blockIndex === checkpoint.blockIndex) {
				savedPosition = position;
			}
			if ("cache_control" in block && block.cache_control != null) {
				if (!isCacheControl(block.cache_control)) return;
				markers.push({ messageIndex, blockIndex, position, block, control: block.cache_control });
			}
		}
	}
	return { markers, savedPosition };
}

function isCacheControl(value: unknown): value is CacheControlEphemeral {
	return (
		isRecord(value) &&
		value.type === "ephemeral" &&
		(value.ttl === undefined || value.ttl === "5m" || value.ttl === "1h") &&
		(value.scope === undefined || value.scope === "global") &&
		Object.keys(value).every(key => key === "type" || key === "ttl" || key === "scope")
	);
}

function sameCacheControl(a: CacheControlEphemeral, b: CacheControlEphemeral): boolean {
	return (a.ttl ?? "5m") === (b.ttl ?? "5m") && a.scope === b.scope;
}

function withoutCacheControl<T extends object>(value: T): Omit<T, "cache_control"> {
	const { cache_control: _removed, ...content } = value as T & { cache_control?: unknown };
	return content;
}

function prefixDigest(params: MessageCreateParamsStreaming, boundary: Boundary, oauth: boolean): string | undefined {
	const system = params.system;
	const systemBlocks = Array.isArray(system) ? system : undefined;
	// Claude Code's billing line is per-request attribution, outside the cached prompt.
	const firstSystemText = systemBlocks?.[0]?.text;
	const systemOffset = oauth && firstSystemText?.startsWith(claudeBillingHeaderPrefix) ? 1 : 0;
	try {
		return Bun.SHA256.hash(
			JSON.stringify([
				params.model,
				params.tools?.map(withoutCacheControl),
				systemBlocks ? systemBlocks.slice(systemOffset).map(withoutCacheControl) : system,
				params.tool_choice,
				params.thinking,
				params.output_config,
				params.context_management,
				params.metadata,
				params.messages.slice(0, boundary.messageIndex + 1).map((message, index) => ({
					...message,
					content: blocksOf(message.content)
						.slice(0, index === boundary.messageIndex ? boundary.blockIndex + 1 : undefined)
						.map(withoutCacheControl),
				})),
			]),
			"hex",
		);
	} catch {
		return undefined;
	}
}

function restore(
	params: MessageCreateParamsStreaming,
	checkpoint: Checkpoint,
	markers: Marker[],
	position: number | undefined,
	lookback: number,
	headCount: number,
	secondary: SecondaryCacheMarker | undefined,
	oauth: boolean,
): MessageCreateParamsStreaming | undefined {
	const tail = markers.at(-1);
	if (!tail || position === undefined || compareBoundary(checkpoint, tail) >= 0) return;
	if (markers.some(marker => marker.position >= position && marker.position - position < lookback)) return;
	if (!sameCacheControl(checkpoint.control, tail.control)) return;
	if (prefixDigest(params, checkpoint, oauth) !== checkpoint.digest) return;

	const target = params.messages[checkpoint.messageIndex];
	const content = blocksOf(target.content);
	const block = content[checkpoint.blockIndex];
	if (!block || !isCacheableBlock(block)) return;
	const count = markers.length + headCount;
	const spare =
		count === ANTHROPIC_MAX_BREAKPOINTS && secondary
			? markers.find(
					marker =>
						compareBoundary(marker, secondary) === 0 &&
						marker !== tail &&
						marker.control === secondary.control &&
						sameCacheControl(marker.control, secondary.originalControl),
				)
			: undefined;
	if (count >= ANTHROPIC_MAX_BREAKPOINTS && !spare) return;
	if (
		tail.control.ttl !== "1h" &&
		markers.some(marker => marker !== spare && marker.control.ttl === "1h" && compareBoundary(checkpoint, marker) < 0)
	)
		return;

	const messages = params.messages.slice();
	messages[checkpoint.messageIndex] = {
		...target,
		content: content.with(checkpoint.blockIndex, { ...block, cache_control: { ...tail.control } }),
	};
	if (spare) {
		const message = messages[spare.messageIndex];
		const unmarked = withoutCacheControl(spare.block);
		const content = blocksOf(message.content).with(spare.blockIndex, unmarked as ContentBlockParam);
		messages[spare.messageIndex] = {
			...message,
			content:
				secondary?.wasString &&
				content.length === 1 &&
				spare.block.type === "text" &&
				Object.keys(unmarked).length === 2
					? spare.block.text
					: content,
		};
	}
	return { ...params, messages };
}

function reportCoordinates(
	params: MessageCreateParamsStreaming,
	first: Boundary,
	value: unknown[],
): Map<string, string> | undefined {
	const thinking = params.thinking;
	if (!thinking || !("block_binding" in thinking) || thinking.block_binding?.prefix_mismatch_behavior !== "drop_block")
		return;
	const coordinates = new Map<string, string>();
	for (const item of value) {
		if (
			!isRecord(item) ||
			item.type !== "thinking_dropped" ||
			item.reason !== "prefix_binding_mismatch" ||
			typeof item.path !== "string" ||
			Object.keys(item).length !== 3
		)
			return;
		const coordinate = parseAnthropicInputTransformationPath(item.path);
		if (!coordinate) return;
		const { messageIndex, blockIndex } = coordinate;
		if (compareBoundary({ messageIndex, blockIndex }, first) >= 0) return;
		const message = params.messages[messageIndex];
		const block =
			message?.role === "assistant" && Array.isArray(message.content) ? message.content[blockIndex] : undefined;
		if (
			!(block?.type === "thinking" && typeof block.signature === "string" && block.signature.trim().length > 0) &&
			!(block?.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0)
		)
			return;
		const key = `${messageIndex}:${blockIndex}`;
		if (coordinates.has(key)) return;
		coordinates.set(key, item.path);
	}
	return coordinates;
}

function validTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasOtherAccounting(usage: Record<string, unknown>): boolean {
	return (
		(usage.iterations != null && (!Array.isArray(usage.iterations) || usage.iterations.length > 0)) ||
		(usage.server_tool_use != null &&
			(!isRecord(usage.server_tool_use) ||
				Object.values(usage.server_tool_use).some(count => count != null && count !== 0)))
	);
}

export function prepareAnthropicReturnCache(
	sessions: AnthropicReturnCacheSessions,
	sessionId: string,
	route: string,
	params: MessageCreateParamsStreaming,
	lookback: number,
	secondary: SecondaryCacheMarker | undefined,
	oauth: boolean,
) {
	if (
		params.thread != null ||
		params.compaction != null ||
		params.fallbacks?.length ||
		params.fallback_credit_token != null ||
		("cache_control" in params && params.cache_control != null)
	)
		return;

	const startedAt = Date.now();
	for (const [id, session] of sessions) {
		for (const [key, checkpoint] of session.checkpoints) {
			if (checkpoint.expiresAt <= startedAt) session.checkpoints.delete(key);
		}
		if (!session.active && !session.checkpoints.size) sessions.delete(id);
	}
	const session = sessions.get(sessionId) ?? { checkpoints: new Map<string, Checkpoint>(), order: 0, active: 0 };
	const prior = session.checkpoints.get(route);
	const scanned = scanMessages(params, prior);
	if (!scanned) return;
	const { markers, savedPosition } = scanned;
	const first = markers[0];
	const tail = markers.at(-1);
	if (!first || !tail) return;
	if (params.tools != null && (!Array.isArray(params.tools) || params.tools.some(tool => !isRecord(tool)))) return;
	if (Array.isArray(params.system) && params.system.some(block => !isRecord(block))) return;
	const head = [
		...(params.tools ?? []).map(tool => tool.cache_control),
		...(Array.isArray(params.system) ? params.system.map(block => block.cache_control) : []),
	].filter(control => control != null);
	if (head.length + markers.length > ANTHROPIC_MAX_BREAKPOINTS || !head.every(isCacheControl)) return;
	const body =
		(prior && restore(params, prior, markers, savedPosition, lookback, head.length, secondary, oauth)) ?? params;
	const firstSent = body === params ? first : scanMessages(body, undefined)?.markers[0];
	const digest = prefixDigest(body, tail, oauth);
	if (!firstSent || !digest) return;
	const order = ++session.order;
	session.active++;
	sessions.set(sessionId, session);

	let valid = true;
	let complete = false;
	let cacheRead: number | undefined;
	let cacheWrite: number | undefined;
	let drops: Map<string, string> | undefined;
	let sawEmptyIntermediateReport = false;
	const observeUsage = (usage: unknown): void => {
		if (!isRecord(usage) || hasOtherAccounting(usage)) {
			valid = false;
			return;
		}
		const read = usage.cache_read_input_tokens;
		const write = usage.cache_creation_input_tokens;
		if (read !== undefined) {
			if (validTokenCount(read)) cacheRead = read;
			else if (read !== null || cacheRead !== undefined) valid = false;
		}
		if (write !== undefined) {
			if (validTokenCount(write)) cacheWrite = write;
			else if (write !== null || cacheWrite !== undefined) valid = false;
		}
	};
	const observeReport = (value: unknown, opening: boolean, terminal = false): void => {
		if (value === undefined || !valid) return;
		if (!Array.isArray(value)) {
			valid = false;
			return;
		}
		if (!value.length) {
			// Only the opening frame can carry an empty placeholder for a later drop report.
			if (!opening && !terminal) sawEmptyIntermediateReport = true;
			if (!opening && drops) valid = false;
			return;
		}
		if ((!opening && !terminal) || sawEmptyIntermediateReport) {
			valid = false;
			return;
		}
		const coordinates = reportCoordinates(body, firstSent, value);
		if (
			!coordinates ||
			(drops &&
				(drops.size !== coordinates.size ||
					!Array.from(drops).every(([key, path]) => coordinates.get(key) === path)))
		) {
			valid = false;
			return;
		}
		drops = coordinates;
	};

	return {
		body,
		observeStart(message: RawMessageStartEvent["message"]) {
			if (
				!message ||
				(message.content !== undefined && (!Array.isArray(message.content) || message.content.length > 0)) ||
				message.stop_reason != null
			)
				valid = false;
			observeUsage(message?.usage);
			observeReport(message?.input_transformations, true);
		},
		observeDelta(event: RawMessageDeltaEvent) {
			const reason = event.delta?.stop_reason;
			if (typeof reason === "string" && Object.hasOwn(COMPLETED_STOPS, reason)) complete = true;
			if (!isRecord(event.delta) || event.delta.stop_details?.type === "refusal") valid = false;
			observeUsage(event.usage);
			observeReport(event.input_transformations, false, !!reason);
		},
		confirm() {
			if (
				!valid ||
				!complete ||
				sessions.get(sessionId) !== session ||
				(session.checkpoints.get(route)?.order ?? 0) > order
			)
				return;
			const expiresAt = startedAt + (tail.control.ttl === "1h" ? 60 : 5) * 60_000;
			if (expiresAt <= Date.now()) return;
			const extent = (cacheRead ?? 0) + (cacheWrite ?? 0);
			if (cacheWrite === undefined || !validTokenCount(extent) || extent === 0) return;
			if (
				cacheWrite === 0 &&
				(drops ||
					!prior ||
					prior.cachedTokens !== extent ||
					prior.digest !== digest ||
					compareBoundary(prior, tail) !== 0 ||
					!sameCacheControl(prior.control, tail.control))
			)
				return;
			// A read cannot prove the extent of an earlier write made after a server-side rewrite.
			session.checkpoints.set(route, {
				messageIndex: tail.messageIndex,
				blockIndex: tail.blockIndex,
				digest,
				control: { ...tail.control },
				order,
				expiresAt,
				cachedTokens: drops ? undefined : extent,
			});
		},
		settle() {
			if (--session.active === 0 && session.checkpoints.size === 0 && sessions.get(sessionId) === session) {
				sessions.delete(sessionId);
			}
		},
	};
}
