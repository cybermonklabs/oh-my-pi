/**
 * Central live healing for leaked reasoning markup in the visible text channel.
 *
 * Some providers emit their canonical reasoning idioms (` ```thinking `,
 * `<think>`, Gemma/Harmony channels, …) into the *visible* text stream instead
 * of a structured thinking part. {@link wrapLeakedThinkingStream} re-projects a
 * provider stream into a fresh {@link AssistantMessageEventStream}, splitting the
 * leaked fences out into proper `thinking` blocks *live* as deltas arrive.
 *
 * A reasoning block whose opener the chat template prefilled (DeepSeek-R1,
 * Qwen3-Thinking) streams only its close tag. The projector owns the whole
 * message, so when that bare close arrives it re-projects the leading text
 * block — the only content so far — as a closed thinking block, replacing the
 * block in place at its content index.
 *
 * Applied to every provider stream *except* official first-party endpoints
 * (the official Anthropic API and the official OpenAI / OpenAI-Codex endpoints),
 * which return structured thinking and never leak — `healLeakedThinking` in
 * `../stream.ts` gates the wrap so the healer cannot misfire on legitimate
 * fenced content those models emit as visible text.
 *
 * The healing is idempotent: a second pass over already-clean text finds no
 * fences, so wrapping a provider that already heals (or wrapping twice) is a
 * harmless pass-through. Signatures are load-bearing for Google/Gemini/Vertex
 * thought round-tripping, so text sub-blocks carry the source `textSignature`,
 * forwarded thinking blocks their `thinkingSignature` and `summary` state, and forwarded tool calls
 * their `thoughtSignature`.
 *
 * Modeled on {@link wrapInbandToolStream} / `InbandStreamProjector` in
 * `../dialect/owned-stream.ts`, minus all in-band tool-call grammar: tool-call
 * events are forwarded verbatim.
 */

import { logger } from "@oh-my-pi/pi-utils";
import { ThinkingInbandScanner } from "../dialect/thinking";
import type { InbandScanEvent } from "../dialect/types";
import { isAnthropicServerToolHistoryBlock } from "../providers/anthropic-wire";
import type { AssistantMessage, ImageContent, TextContent, ThinkingContent, ToolCall } from "../types";
import {
	clearStreamingPartialJson,
	copyCursorExecResolved,
	getStreamingPartialJson,
	type StreamingPartialJsonCarrier,
	setStreamingPartialJson,
} from "./block-symbols";
import { AssistantMessageEventStream } from "./event-stream";

type StreamingToolCall = ToolCall & StreamingPartialJsonCarrier;

function cloneToolCall(source: StreamingToolCall): StreamingToolCall {
	const block: StreamingToolCall = { ...source, arguments: source.arguments };
	const partialJson = getStreamingPartialJson(source);
	if (partialJson !== undefined) setStreamingPartialJson(block, partialJson);
	copyCursorExecResolved(block, source);
	return block;
}

function syncToolCall(target: StreamingToolCall, source: StreamingToolCall): void {
	Object.assign(target, source);
	const partialJson = getStreamingPartialJson(source);
	if (partialJson === undefined) clearStreamingPartialJson(target);
	else setStreamingPartialJson(target, partialJson);
	copyCursorExecResolved(target, source);
}

/** Copy the replay-relevant state a source thinking block has gained so far. */
function adoptThinkingState(target: ThinkingContent, source: ThinkingContent | undefined): void {
	if (source?.thinkingSignature !== undefined) target.thinkingSignature = source.thinkingSignature;
	if (source?.summary !== undefined) target.summary = source.summary;
}

/**
 * Wrap a provider stream so leaked reasoning fences are healed into thinking
 * blocks live, for every provider. Returns a new stream that re-projects the
 * inner one; the inner stream is fully consumed.
 */
export function wrapLeakedThinkingStream(inner: AssistantMessageEventStream): AssistantMessageEventStream {
	const out = new AssistantMessageEventStream();
	void (async () => {
		try {
			let projector: LeakedThinkingProjector | undefined;
			for await (const event of inner) {
				if ("partial" in event) projector?.sync(event.partial);
				switch (event.type) {
					case "start":
						projector = new LeakedThinkingProjector(out, event.partial);
						break;
					case "text_delta": {
						projector ??= new LeakedThinkingProjector(out, event.partial);
						const block = event.partial.content[event.contentIndex];
						projector.text(
							event.contentIndex,
							event.delta,
							block?.type === "text" ? block.textSignature : undefined,
						);
						break;
					}
					case "text_end": {
						const block = event.partial.content[event.contentIndex];
						projector?.textEnd(event.contentIndex, block?.type === "text" ? block.textSignature : undefined);
						break;
					}
					case "thinking_delta": {
						projector ??= new LeakedThinkingProjector(out, event.partial);
						const block = event.partial.content[event.contentIndex];
						projector.thinking(event.contentIndex, event.delta, block?.type === "thinking" ? block : undefined);
						break;
					}
					case "thinking_end": {
						const block = event.partial.content[event.contentIndex];
						projector?.thinkingEnd(event.contentIndex, block?.type === "thinking" ? block : undefined);
						break;
					}
					case "image_end":
						projector ??= new LeakedThinkingProjector(out, event.partial);
						projector.image(event.contentIndex, event.content);
						break;
					case "toolcall_start": {
						projector ??= new LeakedThinkingProjector(out, event.partial);
						const block = event.partial.content[event.contentIndex];
						projector.toolStart(event.contentIndex, block?.type === "toolCall" ? block : undefined);
						break;
					}
					case "toolcall_delta": {
						const block = event.partial.content[event.contentIndex];
						projector?.toolDelta(event.contentIndex, event.delta, block?.type === "toolCall" ? block : undefined);
						break;
					}
					case "toolcall_end":
						projector?.toolEnd(event.contentIndex, event.toolCall);
						break;
					case "done": {
						projector ??= new LeakedThinkingProjector(out, event.message);
						const content = projector.finish(event.message, true);
						out.push({ type: "done", reason: event.reason, message: { ...event.message, content } });
						return;
					}
					case "error": {
						// An error message with empty content means the provider
						// discarded the partial turn; forward it as-is rather than
						// rebuild it from #partial, which would resurrect exactly what
						// was discarded. Non-empty error content is still healed: a
						// provider that reports partial output alongside the error did
						// send that output.
						if (projector !== undefined && event.error.content.length === 0) {
							out.push({ type: "error", reason: event.reason, error: event.error });
							return;
						}
						projector ??= new LeakedThinkingProjector(out, event.error);
						const content = projector.finish(event.error, false);
						out.push({ type: "error", reason: event.reason, error: { ...event.error, content } });
						return;
					}
					// text_start/thinking_start are ignored: the projector owns block
					// boundaries (matches wrapInbandToolStream). text_end and thinking_end
					// are handled to capture signatures delivered at block close.
				}
			}
			// Inner ended via end(result) without a terminal event.
			if (!out.done) {
				const result = await inner.result();
				projector ??= new LeakedThinkingProjector(out, result);
				const content = projector.finish(result, result.stopReason !== "error" && result.stopReason !== "aborted");
				out.end({ ...result, content });
			}
		} catch (err) {
			if (!out.done) out.fail(err);
		}
	})();
	return out;
}

type OpenBlock = { index: number } | undefined;
type ProjectedContent = AssistantMessage["content"][number];
type AnchoredContent = { block: ProjectedContent; sourceIndex: number; order: number };
/**
 * A tool call on one side of the settlement: the call, its content index, and for a streamed call whether its events
 * stopped before its end (its arguments are incomplete).
 */
type SettlementCall = { call: ToolCall; position: number; open: boolean };
/** An alignment's rank: the pairs it settles, then the pairs whose non-empty ids agree, then the pairs at one index. */
type AlignmentScore = readonly [settled: number, agreeingIds: number, samePositions: number];

const NO_ALIGNMENT: AlignmentScore = [0, 0, 0];

/** Two ids name different calls only when both name one: an empty id (`openai-completions` writes `""`) names none. */
function idsContradict(left: string, right: string): boolean {
	return left !== "" && right !== "" && left !== right;
}

/** The same call: the same name and arguments, and the same id when both carry one. */
function isSameCall(left: ToolCall, right: ToolCall): boolean {
	return (
		left.name === right.name && !idsContradict(left.id, right.id) && Bun.deepEquals(left.arguments, right.arguments)
	);
}

/**
 * A streamed call may settle a terminal entry in order when both name the same tool and their ids do not contradict.
 * Contradicting ids still settle when the arguments agree (a relay that renamed the call) or when the streamed call
 * never ended, whose arguments are incomplete and so cannot disagree; two ended calls whose ids and arguments both
 * differ are two calls.
 */
function maySettleInOrder(streamed: SettlementCall, terminal: SettlementCall): boolean {
	if (streamed.call.name !== terminal.call.name) return false;
	if (!idsContradict(streamed.call.id, terminal.call.id) || streamed.open) return true;
	return Bun.deepEquals(streamed.call.arguments, terminal.call.arguments);
}

/** Whether the ids tell which entry `streamed` is: its id is not empty, and of `terminal` only `entry` carries it. */
function idSinglesOut(streamed: SettlementCall, entry: SettlementCall, terminal: readonly SettlementCall[]): boolean {
	const id = streamed.call.id;
	return id !== "" && entry.call.id === id && terminal.filter(other => other.call.id === id).length === 1;
}

/** Compare two alignment ranks field by field, so no count of agreeing ids outranks one more settled pair. */
function compareAlignments(left: AlignmentScore, right: AlignmentScore): number {
	return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/**
 * The order-preserving pairing of `streamed` (in stream order) with `terminal` (in the terminal message's order)
 * that settles the most pairs; of those, the one with the most pairs whose ids agree; of those, the one with the most
 * pairs at the same content index; of those, the one that pairs each streamed call with the earliest entry it can.
 * The order of each side's calls decides before any content index, because an eventless block shifts every index
 * after it. An index only breaks a tie that nothing else breaks: a streamed call whose events count every block of
 * the reply sits at the index of its own entry, not at that of a call before it that no event carried.
 */
function alignInOrder(
	streamed: readonly SettlementCall[],
	terminal: readonly SettlementCall[],
): Array<[SettlementCall, SettlementCall]> {
	const width = terminal.length + 1;
	const table: AlignmentScore[] = new Array((streamed.length + 1) * width).fill(NO_ALIGNMENT);
	// best(i, j): the rank of the best alignment of streamed[i…] with terminal[j…].
	const best = (i: number, j: number): AlignmentScore => table[i * width + j] ?? NO_ALIGNMENT;
	const paired = (i: number, j: number): AlignmentScore | undefined => {
		const call = streamed[i];
		const entry = terminal[j];
		if (!call || !entry || !maySettleInOrder(call, entry)) return undefined;
		const rest = best(i + 1, j + 1);
		const agreeingId = call.call.id !== "" && call.call.id === entry.call.id ? 1 : 0;
		const samePosition = call.position === entry.position ? 1 : 0;
		return [rest[0] + 1, rest[1] + agreeingId, rest[2] + samePosition];
	};
	for (let i = streamed.length - 1; i >= 0; i--) {
		for (let j = terminal.length - 1; j >= 0; j--) {
			let top = best(i + 1, j);
			const skipEntry = best(i, j + 1);
			if (compareAlignments(skipEntry, top) > 0) top = skipEntry;
			const pair = paired(i, j);
			if (pair && compareAlignments(pair, top) > 0) top = pair;
			table[i * width + j] = top;
		}
	}
	const pairs: Array<[SettlementCall, SettlementCall]> = [];
	let i = 0;
	let j = 0;
	while (i < streamed.length && j < terminal.length) {
		const call = streamed[i];
		const entry = terminal[j];
		const pair = paired(i, j);
		if (call && entry && pair && compareAlignments(pair, best(i, j)) === 0) {
			pairs.push([call, entry]);
			i++;
			j++;
		} else if (compareAlignments(best(i + 1, j), best(i, j + 1)) >= 0) i++;
		else j++;
	}
	return pairs;
}

/**
 * Re-projects an inner stream's events into `out`, healing leaked reasoning out
 * of the visible text channel while forwarding native thinking and tool calls.
 */
class LeakedThinkingProjector {
	readonly #out: AssistantMessageEventStream;
	readonly #healer = new ThinkingInbandScanner({ impliedOpen: true });
	#partial: AssistantMessage;
	#text: OpenBlock;
	#thinking: OpenBlock;
	/** Visible text consumed per source block, used to recover terminal-only tails. */
	#fedTextLengths = new Map<number, number>();
	/** Source text block whose held healer output has not crossed a content boundary. */
	#activeTextSourceIndex: number | undefined;
	/** Original terminal content index for every projected block. */
	#sourceAnchors = new Map<ProjectedContent, number>();
	/** Latest non-undefined text signature seen, stamped onto held-back text flushed later. */
	#lastTextSignature: string | undefined;
	/** Projected text blocks per source text block, signed together when its signature completes. */
	#textBlocksBySource = new Map<number, TextContent[]>();
	/** Forwarded native tool calls, keyed by the inner stream's `contentIndex`. */
	#toolBlocks = new Map<number, { index: number; block: StreamingToolCall }>();
	/** Tool calls {@link finish} forwarded whole from the terminal message: no event streamed them. */
	#finishForwarded = new Set<ProjectedContent>();
	/** Projected native thinking blocks, keyed by the inner stream's `contentIndex`. */
	#thinkingBlocks = new Map<number, number>();
	/** Native thinking blocks whose projected `thinking_end` awaits the source end event. */
	#pendingThinkingEnds = new Set<number>();

	constructor(out: AssistantMessageEventStream, seed: AssistantMessage) {
		this.#out = out;
		this.#partial = { ...seed, content: [] };
		this.#out.push({ type: "start", partial: this.#partial });
	}

	/**
	 * Follow the source message's non-content fields. Providers replace some of
	 * them while streaming (Gemini assigns a fresh `usage` per chunk), and the
	 * projected partial is what downstream wrappers read mid-stream.
	 */
	sync(source: AssistantMessage): void {
		const content = this.#partial.content;
		Object.assign(this.#partial, source);
		this.#partial.content = content;
	}

	/** Feed a visible-text delta through the healer, splitting leaked fences live. */
	text(srcIndex: number, delta: string, signature: string | undefined): void {
		const startsSource = this.#activeTextSourceIndex !== srcIndex;
		if (this.#activeTextSourceIndex !== undefined && startsSource) {
			this.#flushHealer();
			this.#closeText();
			this.#closeThinking();
		}
		this.#activeTextSourceIndex = srcIndex;
		this.#fedTextLengths.set(srcIndex, (this.#fedTextLengths.get(srcIndex) ?? 0) + delta.length);
		if (startsSource || signature !== undefined) this.#lastTextSignature = signature;
		this.#apply(this.#healer.feed(delta), this.#lastTextSignature, srcIndex);
	}

	/** Forward a native thinking delta, preserving its source block identity, signature and summary state. */
	thinking(srcIndex: number, delta: string, source: ThinkingContent | undefined): void {
		let index = this.#thinkingBlocks.get(srcIndex);
		if (index === undefined) {
			if (this.#thinking && this.#pendingThinkingEnds.has(this.#thinking.index)) this.#closeThinking();
			index = this.#openThinking(srcIndex);
			this.#thinkingBlocks.set(srcIndex, index);
			this.#pendingThinkingEnds.add(index);
		}
		const block = this.#partial.content[index] as ThinkingContent;
		block.thinking += delta;
		adoptThinkingState(block, source);
		this.#out.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.#partial });
	}

	/**
	 * Finalize a native thinking block by source identity. Its projected end is
	 * deferred until this event so stream consumers observe the completed
	 * signature before the block closes, even when later blocks started first.
	 *
	 * A block that never streamed a delta but closes with a signature is
	 * projected here instead of dropped: Gemini thought signatures arrive via
	 * OpenRouter's Responses translation as a text-less reasoning item whose id
	 * is the following function call's `call_id`. Losing that signature makes
	 * every current-turn function-call replay unsigned, which Gemini 3 punishes
	 * with empty stops and `server_error: stream closed with reason: error`.
	 */
	thinkingEnd(srcIndex: number, source: ThinkingContent | undefined): void {
		const index = this.#thinkingBlocks.get(srcIndex);
		if (index === undefined) {
			if (source?.thinkingSignature) this.#projectSignedThinking(srcIndex, source);
			return;
		}
		this.#appendThinkingTail(index, source);
		adoptThinkingState(this.#partial.content[index] as ThinkingContent, source);
		if (!this.#pendingThinkingEnds.delete(index)) return;
		if (this.#thinking?.index === index) this.#thinking = undefined;
		this.#emitThinkingEnd(index);
	}

	/**
	 * Project a completed signature-bearing thinking block whose deltas never
	 * reached the projector. Releases held-back text first (same boundary
	 * semantics as {@link toolStart}) so block order survives for replay —
	 * the signature item must precede the function call it signs.
	 */
	#projectSignedThinking(srcIndex: number, source: ThinkingContent): void {
		this.#flushHealer();
		this.#closeText();
		this.#closeThinking();
		const block: ThinkingContent = { type: "thinking", thinking: "" };
		adoptThinkingState(block, source);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#thinkingBlocks.set(srcIndex, index);
		this.#out.push({ type: "thinking_start", contentIndex: index, partial: this.#partial });
		this.#appendThinkingTail(index, source);
		this.#emitThinkingEnd(index);
	}

	/** Emit only finalized native thinking that did not arrive as deltas. */
	#appendThinkingTail(index: number, source: ThinkingContent | undefined): void {
		const block = this.#partial.content[index] as ThinkingContent;
		if (!source || source.thinking.length <= block.thinking.length || !source.thinking.startsWith(block.thinking))
			return;
		const delta = source.thinking.slice(block.thinking.length);
		block.thinking += delta;
		this.#out.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.#partial });
	}

	/** Forward a completed native image after releasing held text. */
	image(srcIndex: number, content: ImageContent): void {
		this.#flushHealer();
		this.#closeText();
		this.#closeThinking();
		this.#partial.content.push(content);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#out.push({
			type: "image_end",
			contentIndex: index,
			content,
			partial: this.#partial,
		});
	}

	/**
	 * Stamp a source text block's completed signature onto every block projected
	 * from it. Gemini signs a reply with an empty part after its last text chunk,
	 * so the signature is absent while the reply's deltas stream.
	 */
	textEnd(srcIndex: number, signature: string | undefined): void {
		if (signature === undefined) return;
		if (this.#activeTextSourceIndex === srcIndex) this.#lastTextSignature = signature;
		const projected = this.#textBlocksBySource.get(srcIndex);
		if (projected) for (const block of projected) block.textSignature = signature;
	}

	/** Forward a native tool call's start, releasing any held-back text first. */
	toolStart(srcIndex: number, source: StreamingToolCall | undefined): void {
		if (!source) return;
		this.#flushHealer();
		this.#closeText();
		this.#closeThinking();
		const block = cloneToolCall(source);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#toolBlocks.set(srcIndex, { index, block });
		this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
	}

	toolDelta(srcIndex: number, delta: string, source: StreamingToolCall | undefined): void {
		let entry = this.#toolBlocks.get(srcIndex);
		if (!entry && source) {
			this.toolStart(srcIndex, source);
			entry = this.#toolBlocks.get(srcIndex);
		}
		if (!entry) return;
		if (source) syncToolCall(entry.block, source);
		this.#out.push({ type: "toolcall_delta", contentIndex: entry.index, delta, partial: this.#partial });
	}

	toolEnd(srcIndex: number, toolCall: ToolCall): void {
		const entry = this.#toolBlocks.get(srcIndex);
		if (entry) {
			syncToolCall(entry.block, toolCall);
			this.#out.push({
				type: "toolcall_end",
				contentIndex: entry.index,
				toolCall: entry.block,
				partial: this.#partial,
			});
			this.#toolBlocks.delete(srcIndex);
			return;
		}
		this.#forwardWhole(srcIndex, toolCall);
	}

	/** Forward a tool call with no matching `start` whole, releasing held text first; returns its projected block. */
	#forwardWhole(srcIndex: number, toolCall: ToolCall): StreamingToolCall {
		this.#flushHealer();
		this.#closeText();
		this.#closeThinking();
		const block = cloneToolCall(toolCall);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
		this.#out.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.#partial });
		return block;
	}

	/**
	 * Finalize: replay any un-streamed visible-text tail from `message.content`,
	 * flush held-back fragments, close open blocks, and return the healed content.
	 * With `forwardToolCalls` (a reply that completed), each tool call of the
	 * terminal message is settled against the calls the inner stream's events
	 * carried ({@link #settleToolCalls}): one whose events never reached their end
	 * ends with the terminal message's arguments, and one no event carried — a
	 * reply sent without per-block events, as a gateway may relay it in its
	 * `done` frame alone — is forwarded whole at its source position; without
	 * it the reply would end as a tool use with no call. A failed reply's
	 * terminal-only calls stay out, and its open calls stay as they streamed:
	 * they never completed.
	 */
	finish(message: AssistantMessage, forwardToolCalls: boolean): AssistantMessage["content"] {
		for (const [srcIndex] of this.#thinkingBlocks) {
			const block = message.content[srcIndex];
			this.thinkingEnd(srcIndex, block?.type === "thinking" ? block : undefined);
		}
		// Safety net: signature-bearing thinking blocks whose events never
		// reached the projector at all (e.g. a terminal message assembled from
		// blocks that skipped per-item events) must still survive with their
		// text and signature intact.
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const block = message.content[srcIndex];
			if (block?.type !== "thinking" || !block.thinkingSignature) continue;
			if (this.#thinkingBlocks.has(srcIndex)) continue;
			this.#projectSignedThinking(srcIndex, block);
		}
		const settled = forwardToolCalls ? this.#settleToolCalls(message) : undefined;
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const block = message.content[srcIndex];
			if (block?.type === "toolCall") {
				if (settled) this.#finishToolCall(srcIndex, block, settled.get(srcIndex));
				continue;
			}
			if (block?.type !== "text") continue;
			this.textEnd(srcIndex, block.textSignature);
			const fedLength = this.#fedTextLengths.get(srcIndex) ?? 0;
			if (block.text.length <= fedLength) continue;
			if (this.#activeTextSourceIndex !== undefined && this.#activeTextSourceIndex !== srcIndex) {
				this.#flushHealer();
				this.#closeText();
				this.#closeThinking();
			}
			this.#activeTextSourceIndex = srcIndex;
			this.#lastTextSignature = block.textSignature;
			this.#apply(this.#healer.feed(block.text.slice(fedLength)), this.#lastTextSignature, srcIndex);
		}
		this.#flushHealer();
		this.#closeText();
		this.#closeThinking();
		return this.#mergeEventlessBlocks(message);
	}

	/**
	 * The streamed tool call each tool call of the terminal message settles against, keyed by its source index. Each
	 * streamed call settles at most one entry and each entry at most one call, in two steps over the whole message.
	 *
	 * First each entry takes the streamed call that is the same call: the same name and arguments, and the same id
	 * when both carry one. Its position does not count, because no position survives a relay: a stream this healer
	 * already healed emits its calls in the order it projected them, which puts a call the terminal message alone
	 * carried after the streamed calls, and emits positions that count only the blocks it projected, while its
	 * terminal message carries the blocks no event streamed (redacted thinking, a fallback handoff marker, a
	 * server-tool pair) back at their old positions. Equal calls settle in order.
	 *
	 * Then the calls left over — a call whose events stopped before its end, an ended call whose arguments the terminal
	 * message changed, a call a relay renamed — are aligned in order ({@link alignInOrder}). An entry left over after
	 * both steps is a call no event carried, and {@link #finishToolCall} forwards it whole; a streamed call left over
	 * is one the terminal message leaves out, and it stays in the reply, logged by name and id, since its tool may
	 * already have run.
	 *
	 * A settled pair whose ids contradict each other is a renamed call (the two agree on name and arguments, or the
	 * streamed call never ended), and it is logged with both ids.
	 *
	 * An ended call whose arguments the terminal message changed is the same call as no entry. When its id singles out
	 * no entry (it is empty, or several entries carry it) and an entry of its tool is left over, either entry could be
	 * it: a call no event carried may come before the call that streamed, and an event index that counts only the
	 * streamed blocks then points at that earlier call. The order step still settles it, and the call keeps its streamed
	 * arguments, since its tool may already have run; the pair is logged at warn with the tool, both ids and both
	 * argument sets, so an entry whose arguments the streamed call replaced is never lost without a record.
	 */
	#settleToolCalls(message: AssistantMessage): Map<number, ProjectedContent> {
		const open = new Set<ProjectedContent>();
		for (const entry of this.#toolBlocks.values()) open.add(entry.block);
		const streamed: SettlementCall[] = [];
		for (const [block, anchor] of this.#sourceAnchors) {
			if (block.type !== "toolCall" || this.#finishForwarded.has(block)) continue;
			streamed.push({ call: block, position: anchor, open: open.has(block) });
		}
		streamed.sort((left, right) => left.position - right.position);
		const terminal: SettlementCall[] = [];
		for (const [srcIndex, block] of message.content.entries()) {
			if (block?.type === "toolCall") terminal.push({ call: block, position: srcIndex, open: false });
		}
		const matches = new Map<number, ProjectedContent>();
		const settled = new Set<SettlementCall>();
		const settle = (call: SettlementCall, entry: SettlementCall): void => {
			settled.add(call);
			matches.set(entry.position, call.call);
			if (!idsContradict(call.call.id, entry.call.id)) return;
			logger.warn("leaked thinking healer: the terminal message renames a streamed tool call", {
				name: entry.call.name,
				streamedId: call.call.id,
				terminalId: entry.call.id,
			});
		};
		for (const entry of terminal) {
			const same = streamed.find(call => !settled.has(call) && isSameCall(call.call, entry.call));
			if (same) settle(same, entry);
		}
		const leftStreamed = streamed.filter(call => !settled.has(call));
		const leftTerminal = terminal.filter(entry => !matches.has(entry.position));
		const ordered = alignInOrder(leftStreamed, leftTerminal);
		for (const [call, entry] of ordered) settle(call, entry);
		const leftOver = terminal.filter(entry => !matches.has(entry.position));
		for (const [call, entry] of ordered) {
			if (call.open || Bun.deepEquals(call.call.arguments, entry.call.arguments)) continue;
			if (idSinglesOut(call, entry, terminal) || !leftOver.some(other => maySettleInOrder(call, other))) continue;
			logger.warn(
				"leaked thinking healer: a streamed tool call settles by order against an entry with other arguments",
				{
					name: entry.call.name,
					streamedId: call.call.id,
					terminalId: entry.call.id,
					streamedArguments: call.call.arguments,
					terminalArguments: entry.call.arguments,
				},
			);
		}
		for (const call of streamed) {
			if (settled.has(call)) continue;
			logger.warn("leaked thinking healer: streamed call missing from the terminal message", {
				name: call.call.name,
				id: call.call.id,
			});
		}
		return matches;
	}

	/**
	 * Settle the terminal message's tool call at `srcIndex` against the streamed call {@link #settleToolCalls} gave
	 * it: a matched call whose events never reached their end ends now with the terminal call, whose arguments are
	 * the completed ones, and one that already ended needs nothing. The settled call takes `srcIndex` as its source
	 * position, since the terminal message's order is the reply's and the events' positions can count other blocks
	 * ({@link #mergeEventlessBlocks} orders the healed content by it), so the healed content keeps the terminal
	 * message's order however the events ordered the calls. An entry the settlement left over is named in the log and
	 * forwarded whole — a reply sent without per-block events, as a gateway may relay it in its `done` frame alone,
	 * keeps its calls that way; without it the reply would end as a tool use with no call. An entry is forwarded only
	 * when every streamed call that is the same call already settled another entry: a terminal message that names
	 * one call twice keeps both.
	 */
	#finishToolCall(srcIndex: number, call: ToolCall, match: ProjectedContent | undefined): void {
		if (match === undefined) {
			logger.debug("leaked thinking healer: forwarding a tool call the events did not carry", {
				name: call.name,
				id: call.id,
			});
			this.#finishForwarded.add(this.#forwardWhole(srcIndex, call));
			return;
		}
		this.#sourceAnchors.set(match, srcIndex);
		for (const [openIndex, entry] of this.#toolBlocks) {
			if (entry.block !== match) continue;
			this.toolEnd(openIndex, call);
			return;
		}
	}

	#apply(events: readonly InbandScanEvent[], signature: string | undefined, srcIndex: number): void {
		for (const event of events) {
			if (event.type === "text") this.#emitText(event.text, signature, srcIndex);
			else if (event.type === "thinkingDelta") this.#emitHealedThinking(event.delta, srcIndex);
			else if (event.type === "impliedThinkingEnd") this.#closeImpliedThinking(srcIndex);
		}
	}

	/**
	 * A bare reasoning close with no open in this stream. When the open text
	 * block is the message's only content, everything in it was reasoning behind
	 * a template-prefilled opener: re-project it as a closed thinking block at
	 * the same index (`thinking_start` at an index replaces the block for
	 * event-replaying consumers). Any other position — content already
	 * preceded the text, or the text is blank — makes the tag a stray, which is
	 * dropped so it never reaches the stored turn.
	 */
	#closeImpliedThinking(srcIndex: number): void {
		if (!this.#text || this.#text.index !== 0 || this.#partial.content.length !== 1) return;
		const text = (this.#partial.content[0] as TextContent).text;
		if (text.trim().length === 0) return;
		this.#closeText();
		const block: ThinkingContent = { type: "thinking", thinking: text };
		this.#partial.content[0] = block;
		this.#anchor(0, srcIndex);
		this.#out.push({ type: "thinking_start", contentIndex: 0, partial: this.#partial });
		this.#out.push({ type: "thinking_delta", contentIndex: 0, delta: text, partial: this.#partial });
		this.#emitThinkingEnd(0);
	}

	#emitText(text: string, signature: string | undefined, srcIndex: number): void {
		if (text.length === 0) return;
		this.#closeThinking();
		if (!this.#text) {
			const block: TextContent =
				signature === undefined ? { type: "text", text: "" } : { type: "text", text: "", textSignature: signature };
			this.#partial.content.push(block);
			this.#text = { index: this.#partial.content.length - 1 };
			this.#anchor(this.#text.index, srcIndex);
			const projected = this.#textBlocksBySource.get(srcIndex);
			if (projected) projected.push(block);
			else this.#textBlocksBySource.set(srcIndex, [block]);
			this.#out.push({ type: "text_start", contentIndex: this.#text.index, partial: this.#partial });
		} else if (signature !== undefined) {
			(this.#partial.content[this.#text.index] as TextContent).textSignature = signature;
		}
		const block = this.#partial.content[this.#text.index] as TextContent;
		block.text += text;
		this.#out.push({ type: "text_delta", contentIndex: this.#text.index, delta: text, partial: this.#partial });
	}

	/** Healed (leaked) thinking carries no signature, matching the source fence. */
	#emitHealedThinking(text: string, srcIndex: number): void {
		if (text.length === 0) return;
		const index = this.#openThinking(srcIndex);
		const block = this.#partial.content[index] as ThinkingContent;
		block.thinking += text;
		this.#out.push({ type: "thinking_delta", contentIndex: index, delta: text, partial: this.#partial });
	}

	#openThinking(srcIndex: number): number {
		this.#closeText();
		if (!this.#thinking) {
			this.#partial.content.push({ type: "thinking", thinking: "" });
			this.#thinking = { index: this.#partial.content.length - 1 };
			this.#anchor(this.#thinking.index, srcIndex);
			this.#out.push({ type: "thinking_start", contentIndex: this.#thinking.index, partial: this.#partial });
		}
		return this.#thinking.index;
	}

	#flushHealer(): void {
		const srcIndex = this.#activeTextSourceIndex;
		if (srcIndex !== undefined) {
			this.#apply(this.#healer.flush(), this.#lastTextSignature, srcIndex);
		}
		this.#activeTextSourceIndex = undefined;
	}

	#anchor(index: number, srcIndex: number): void {
		const block = this.#partial.content[index];
		if (block) this.#sourceAnchors.set(block, srcIndex);
	}

	/**
	 * Blocks the projector never re-projects because the provider streams no
	 * per-block event for them — a server-side `fallback` handoff marker,
	 * `redactedThinking`, and complete `anthropicServerTool` call/result pairs —
	 * only exist in the terminal message. Merge them back at their source
	 * positions; dropping any of them rewrites the persisted turn, and Anthropic
	 * rejects the replay of a rewritten latest assistant turn ("`thinking` …
	 * blocks in the latest assistant message cannot be modified").
	 */
	#mergeEventlessBlocks(message: AssistantMessage): AssistantMessage["content"] {
		const pendingCalls = new Map<string, number>();
		const pairedIndexes = new Set<number>();
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const content = message.content[srcIndex];
			if (content?.type !== "anthropicServerTool" || !isAnthropicServerToolHistoryBlock(content.block)) continue;
			if (content.block.type === "server_tool_use") {
				pendingCalls.set(content.block.id, srcIndex);
				continue;
			}
			const callIndex = pendingCalls.get(content.block.tool_use_id);
			if (callIndex === undefined) continue;
			pairedIndexes.add(callIndex);
			pairedIndexes.add(srcIndex);
			pendingCalls.delete(content.block.tool_use_id);
		}

		const anchored: AnchoredContent[] = this.#partial.content.map((block, order) => ({
			block,
			sourceIndex: this.#sourceAnchors.get(block) ?? message.content.length + order,
			order,
		}));
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const content = message.content[srcIndex];
			if (!content) continue;
			if (content.type === "fallback") {
				anchored.push({
					block: { type: "fallback", from: { ...content.from }, to: { ...content.to } },
					sourceIndex: srcIndex,
					order: srcIndex,
				});
			} else if (content.type === "redactedThinking") {
				anchored.push({ block: { ...content }, sourceIndex: srcIndex, order: srcIndex });
			} else if (content.type === "anthropicServerTool" && pairedIndexes.has(srcIndex)) {
				anchored.push({
					block: { type: "anthropicServerTool", block: structuredClone(content.block) },
					sourceIndex: srcIndex,
					order: srcIndex,
				});
			}
		}
		anchored.sort((left, right) => left.sourceIndex - right.sourceIndex || left.order - right.order);
		return anchored.map(({ block }) => block);
	}
	#closeText(): void {
		if (!this.#text) return;
		const block = this.#partial.content[this.#text.index] as TextContent;
		this.#out.push({ type: "text_end", contentIndex: this.#text.index, content: block.text, partial: this.#partial });
		this.#text = undefined;
	}

	#closeThinking(): void {
		if (!this.#thinking) return;
		const index = this.#thinking.index;
		this.#thinking = undefined;
		if (this.#pendingThinkingEnds.has(index)) return;
		this.#emitThinkingEnd(index);
	}

	#emitThinkingEnd(index: number): void {
		const block = this.#partial.content[index] as ThinkingContent;
		this.#out.push({
			type: "thinking_end",
			contentIndex: index,
			content: block.thinking,
			partial: this.#partial,
		});
	}
}
