import {
	type AgentTool,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	receiptOnlyToolContext,
	ToolCallReceipt,
	type ToolCallDecision,
	validateAgentToolArguments,
} from "@oh-my-pi/pi-agent-core";
import { type ImageContent, toolWireSchema } from "@oh-my-pi/pi-ai";
import { errorText, isRecord, logger } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { type ClaimToken, sameResultOwner } from "../../async/result-custody";
import type { ToolSession } from "../../tools";
import { committedTodoPhases } from "../../tools/todo";
import { isReplyWrite, toolResultReplies } from "@oh-my-pi/pi-tui/chat/reply-write";
import type { EvalHeldAgentResult } from "@oh-my-pi/pi-tui/tools/eval";
import { parseMCPProgress } from "@oh-my-pi/pi-tui/tools/mcp";
import { isTaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { schemaDeclaresIntentField } from "../../utils/tool-schema";
import { findEnabledEvalPrelude, invokeEvalPrelude } from "../preludes";
import { EVAL_AGENT_BRIDGE_NAME, type EvalAgentHandleResult, runEvalAgent } from "../agent-bridge";
import {
	type EvalResultMarker,
	recordEvalAgentJobs,
	recordEvalHandoverCalls,
	waitHandedSubagents,
} from "../agent-job-records";
import { EVAL_BUDGET_BRIDGE_NAME, type EvalBudgetResult, runEvalBudget } from "../budget-bridge";
import { withBridgeTimeoutPause } from "../bridge-timeout";
import { EVAL_COMPLETION_BRIDGE_NAME, type EvalCompletionHandleResult, runEvalCompletion } from "../completion-bridge";
import {
	EVAL_JUDGMENT_BATCH_BRIDGE_NAME,
	type EvalJudgmentBatchResult,
	runEvalJudgmentBatch,
} from "../judgment-batch-bridge";
import { EVAL_JUDGMENT_BRIDGE_NAME, type EvalJudgmentResult, runEvalJudgment } from "../judgment-bridge";
import { EVAL_SHELL_BRIDGE_NAME, type EvalShellResult, runEvalShell } from "../shell-bridge";
import {
	EVAL_CANCEL_BRIDGE_NAME,
	type EvalHandleSnapshot,
	EVAL_STATUS_BRIDGE_NAME,
	EVAL_WAIT_BRIDGE_NAME,
	runEvalCancel,
	runEvalStatus,
	runEvalWait,
} from "../handle-bridge";
import {
	EVAL_ACCEPT_BRIDGE_NAME,
	type EvalProvisionalReply,
	type EvalReplyPublisher,
	type EvalReplySettlement,
	type EvalResultReplies,
} from "../result-replies";
import type { EvalShadowCellSession } from "../speculation/cell-session";
import { getActiveEvalShadowCell } from "../speculation/runtime-context";
import { isEvalBridgeToolCallable } from "../tool-bridge-policy";
import { EVAL_WORKPOOL_BRIDGE_NAME, type EvalWorkpoolResult, runEvalWorkpool } from "../workpool-bridge";
import type { RuntimeCallIdentity } from "./shared/runtime";
import type { JsStatusEvent } from "./shared/types";

/** These tools await delegated subagents/jobs, not the cell runtime's own work. */
const DELEGATED_WORK_TOOLS = new Set(["task", "wait"]);

const NO_REPLY_SINK =
	"out:// replies do not reach the user from here; write to out:// from a foreground eval cell or reply in your final message.";

export type { JsStatusEvent } from "./shared/types";

export interface ToolBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
	toolCallId?: string;
	identity?: RuntimeCallIdentity;
	resultReplies?: EvalResultReplies;
	publishAcceptedReply?: EvalReplyPublisher;
	shadowCell?: EvalShadowCellSession;
	/**
	 * Shows the user what a bridged call sent to a reply URL (`out://`): a `write`'s content, or the
	 * `details.replies` of a call whose commands wrote there. Throws to refuse a reply. Absent: nothing
	 * would draw them, so such calls fail instead of reporting a reply nobody sees.
	 */
	onReply?: (text: string) => void;
	/** Receives the subagents whose results a bridged call hands the cell. */
	onAgentResults?: (results: EvalHeldAgentResult[]) => void;
	/**
	 * The parent's top-level `eval` call the cell runs under. The spawns a bridged call makes
	 * (`tool.task`, `agent()`, a work pool's workers) record it as the call that started them.
	 */
	spawnCallId?: string;
}

type ToolValue =
	| string
	| EvalBudgetResult
	| EvalShellResult
	| EvalAgentHandleResult
	| EvalCompletionHandleResult
	| EvalJudgmentResult
	| EvalJudgmentBatchResult
	| EvalHandleSnapshot
	| EvalWorkpoolResult
	| { items: EvalHandleSnapshot[] }
	| { cancelled: boolean }
	| {
			text: string;
			details?: unknown;
			images?: Omit<ImageContent, "type">[];
			hasError?: boolean;
	  };
function toolResultHasError(result: AgentToolResult, toolDetailsIsError?: boolean): boolean {
	return (
		(isRecord(result) && result.isError === true) ||
		(toolDetailsIsError ?? (isRecord(result.details) && result.details.isError === true))
	);
}

function getTool(session: ToolSession, name: string): AgentTool {
	// A tool a held settings change disabled stays listed until the rebuild; a call to it is refused as a direct call
	// to it is, with the reason.
	const heldRefusal = session.heldToolRefusal?.(name);
	if (heldRefusal) throw new ToolError(heldRefusal);
	const tool = session.getToolForEvalBridge ? session.getToolForEvalBridge(name) : session.getToolByName?.(name);
	if (tool) return tool;
	// A registry hit means the tool exists, but the session does not expose it here.
	if (session.getToolForEvalBridge && session.getToolByName?.(name)) {
		throw new ToolError(`Tool is registered but not available in this session: ${name}`);
	}
	throw new ToolError(`Unknown tool from js runtime: ${name}`);
}

function parsePreludeRequest(args: unknown): { name: string; parameters: unknown } {
	if (!isRecord(args)) throw new ToolError("Invalid eval prelude bridge request");
	const name = args.name;
	if (typeof name !== "string" || name.length === 0) {
		throw new ToolError("Invalid eval prelude bridge name");
	}
	return { name, parameters: args.parameters };
}

/** Builds the status event recorded for one bridged host call; `undefined` records nothing. */
type StatusSummarizer = (
	name: string,
	args: unknown,
	result: AgentToolResult,
	text: string,
	hasError: boolean,
) => JsStatusEvent | undefined;

const summarizeToolResult: StatusSummarizer = (name, args, result, text, hasError) => {
	const record = isRecord(args) ? args : {};
	const details = isRecord(result.details) ? result.details : {};
	const withError = (event: JsStatusEvent): JsStatusEvent =>
		hasError ? { ...event, hasError: true, error: text.slice(0, 500) } : event;

	switch (name) {
		case "read":
			return withError({ op: "read", path: record.path, chars: text.length, preview: text.slice(0, 500) });
		case "write":
			return withError({
				op: "write",
				path: record.path,
				chars: typeof record.content === "string" ? record.content.length : 0,
			});
		case "grep":
			return withError({
				op: "grep",
				pattern: record.pattern,
				path: record.path,
				count: details.matchCount ?? undefined,
			});
		case "glob":
			return withError({
				op: "glob",
				pattern: record.pattern,
				count: details.fileCount ?? undefined,
				matches: Array.isArray(details.files) ? details.files.slice(0, 20) : undefined,
			});
		case "bash":
			return withError({
				op: "run",
				cmd: record.command,
				code: typeof details.exitCode === "number" ? details.exitCode : undefined,
				output: text.slice(0, 500),
			});
		case "todo":
			return withError({ op: "todo", chars: text.length, committed: committedTodoPhases(result) !== undefined });
		default:
			return withError({ op: name, chars: text.length });
	}
};

/**
 * Prelude calls (browser, computer) describe themselves: a bare op name with a
 * byte count is noise, so a prelude without a `status` hook records nothing on
 * success. Failures always surface.
 */
function summarizePreludeResult(session: ToolSession): StatusSummarizer {
	return (name, args, result, text, hasError) => {
		if (hasError) return { op: name, error: text.slice(0, 500) };
		const detail = findEnabledEvalPrelude(session, name)?.status?.(args, result);
		return detail === undefined ? undefined : { op: name, detail };
	};
}

export function bridgeValueFromToolResult(
	name: string,
	args: unknown,
	result: AgentToolResult,
	emitStatus?: (event: JsStatusEvent) => void,
	summarize: StatusSummarizer = summarizeToolResult,
	toolDetailsIsError?: boolean,
): ToolValue {
	const textBlocks = result.content.filter(
		(content): content is { type: "text"; text: string } =>
			content.type === "text" && typeof content.text === "string",
	);
	const imageBlocks = result.content.filter(
		(content): content is ImageContent =>
			content.type === "image" && typeof content.mimeType === "string" && typeof content.data === "string",
	);
	const text = textBlocks.map(block => block.text).join("");
	const hasError = toolResultHasError(result, toolDetailsIsError);
	if (emitStatus) {
		const event = summarize(name, args, result, text, hasError);
		if (event) emitStatus(event);
	}
	if (result.details === undefined && imageBlocks.length === 0 && !hasError) return text;
	const value: Exclude<ToolValue, string> = { text, details: result.details };
	if (imageBlocks.length > 0) {
		value.images = imageBlocks.map(({ type: _type, ...image }) => image);
	}
	if (hasError) value.hasError = true;
	return value;
}

function waitForSpeculativeClaim<T>(claim: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return claim;
	signal.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let settled = false;
	let onAbort: () => void = () => {};
	const finish = (settle: () => void): void => {
		if (settled) return;
		settled = true;
		signal.removeEventListener("abort", onAbort);
		settle();
	};
	onAbort = (): void =>
		finish(() => reject(signal.reason ?? new DOMException("Speculative claim was interrupted", "AbortError")));
	signal.addEventListener("abort", onAbort, { once: true });
	void claim.then(
		value => finish(() => resolve(value)),
		error => finish(() => reject(error)),
	);
	return promise;
}

const EVAL_CANDIDATE = Symbol("eval candidate");

interface EvalCandidate {
	[EVAL_CANDIDATE]: AgentToolResult;
	project(decision: ToolCallDecision): { value: ToolValue; publishEffects?: () => void };
	hasEffects?: boolean;
}

async function prepareJobHandover(
	decision: ToolCallDecision,
	session: ToolSession,
): Promise<{ durable: boolean; results: EvalHeldAgentResult[] } | undefined> {
	const manager = session.asyncJobManager;
	const now = Date.now();
	const batch: Array<{ claim: ClaimToken; markers: EvalResultMarker[] }> = [];
	const results = new Map<string, EvalHeldAgentResult>();
	for (const entry of decision.claims) {
		const claim = entry.token as ClaimToken;
		const runs = manager?.getEvalClaimRuns(claim);
		if (!runs) return undefined;
		const markers: EvalResultMarker[] = [];
		for (const run of runs) {
			const { agentId, durableRunId, aborted, workerLost } = run;
			markers.push({ agentId, durableRunId, handedAt: run.handedAt ?? now });
			results.set(durableRunId, {
				id: agentId,
				durableRunId,
				handedAt: Math.min(run.handedAt ?? now, now),
				...(aborted ? { aborted } : {}),
				...(workerLost ? { workerLost } : {}),
			});
		}
		batch.push({ claim, markers });
	}
	const durable = batch.some(({ markers }) => markers.length > 0);
	if (durable && !(await session.acceptEvalResultBatch?.(batch))) return undefined;
	return { durable, results: [...results.values()] };
}

export async function callSessionTool(
	name: string,
	args: unknown,
	options: ToolBridgeOptions,
): Promise<ToolValue | EvalProvisionalReply> {
	if (name === EVAL_ACCEPT_BRIDGE_NAME) {
		const replies = options.resultReplies;
		if (!replies) throw new ToolError("No active eval result reply");
		return await withBridgeTimeoutPause(
			options.emitStatus,
			async () => (await replies.accept(args, options.publishAcceptedReply)) as ToolValue,
		);
	}
	const receipt = new ToolCallReceipt(options.toolCallId ?? `eval-${name}-${crypto.randomUUID()}`);
	const owner = options.session.captureResultOwnerBinding?.()?.owner;
	const finallyCallbacks: Array<() => void> = [];
	const contexts: Array<() => void> = [];
	let hasEffects = false;
	let published = false;
	let held = false;
	let cleanup: Promise<void> | undefined;
	// A closed reply registry calls discard synchronously from track().
	let untrack: (() => void) | undefined = undefined;
	let loggedDrop = false;
	const onFinally = (release: () => void): void => {
		if (cleanup) release();
		else finallyCallbacks.push(release);
	};
	const discard = (): Promise<void> => {
		const resultIds = receipt.claims.map(claim => claim.resultId);
		if (!published && !loggedDrop && resultIds.length > 0 && (hasEffects || contexts.length > 0)) {
			loggedDrop = true;
			logger.warn("Dropped staged eval reply effects", { toolCallId: receipt.toolCallId, resultIds });
		}
		contexts.length = 0;
		if (cleanup) return cleanup;
		untrack?.();
		cleanup = receipt.discard();
		for (const callback of finallyCallbacks) callback();
		finallyCallbacks.length = 0;
		return cleanup;
	};
	untrack = options.resultReplies?.track(discard);
	try {
		const run = await executeSessionTool(name, args, options, receipt, onFinally, contexts);
		if (typeof run === "string" || !(EVAL_CANDIDATE in run)) return run;
		hasEffects = run.hasEffects ?? false;
		options.signal?.throwIfAborted();
		const settlement: EvalReplySettlement = {
			async prepare() {
				const decision = receipt.decide(run[EVAL_CANDIDATE]);
				if (decision.kind === "withhold") return () => bridgeValueFromToolResult(name, args, decision.result);
				const pending = () => bridgeValueFromToolResult(name, args, receipt.pendingDeliveryResult());
				const currentOwner = () => {
					const current = options.session.captureResultOwnerBinding?.()?.owner;
					return owner && current && sameResultOwner(owner, current) && !options.signal?.aborted
						? owner
						: undefined;
				};
				if (!currentOwner()) return pending;
				const handover = await prepareJobHandover(decision, options.session);
				if (!handover) return pending;
				return publish => {
					const current = currentOwner();
					if (!current) return pending();
					const projection = run.project(decision);
					const settle = () =>
						!!currentOwner() && (handover.durable ? receipt.publish(decision) : receipt.confirm(decision));
					if (!(publish ? publish(projection.value, settle) : settle())) return pending();
					published = true;
					recordEvalHandoverCalls(options.session, decision.claims, current, receipt.toolCallId);
					for (const context of contexts) context();
					if (handover.results.length > 0) options.onAgentResults?.(handover.results);
					projection.publishEffects?.();
					return projection.value;
				};
			},
			discard,
		};
		if (options.resultReplies) {
			const provisional = options.resultReplies.hold(settlement);
			held = true;
			return provisional;
		}
		return (await settlement.prepare())() as ToolValue;
	} finally {
		if (!held) await discard();
	}
}

async function executeSessionTool(
	name: string,
	args: unknown,
	options: ToolBridgeOptions,
	receipt: ToolCallReceipt,
	onFinally: (release: () => void) => void,
	contexts: Array<() => void>,
): Promise<ToolValue | EvalCandidate> {
	if (name === "__prelude__") {
		const request = parsePreludeRequest(args);
		const toolCallId = `prelude-${request.name}-${crypto.randomUUID()}`;
		try {
			// Browser/computer operations own their deadlines. Charging their host
			// wait to Eval as well can kill its kernel during a first-use browser
			// install or an explicitly longer navigation. Caller abort still flows
			// through; only the runtime-work watchdog is paused.
			const result = await withBridgeTimeoutPause(options.emitStatus, () =>
				invokeEvalPrelude(request.name, request.parameters, {
					session: options.session,
					toolCallId,
					signal: options.signal,
					context: options.session.getToolContext?.(),
				}),
			);
			return bridgeValueFromToolResult(
				request.name,
				request.parameters,
				result,
				options.emitStatus,
				summarizePreludeResult(options.session),
			);
		} catch (error) {
			options.emitStatus?.({
				op: request.name,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}
	if (name === EVAL_COMPLETION_BRIDGE_NAME) {
		return await runEvalCompletion(args, options);
	}
	if (name === EVAL_JUDGMENT_BRIDGE_NAME) {
		return await runEvalJudgment(args, options);
	}
	if (name === EVAL_JUDGMENT_BATCH_BRIDGE_NAME) {
		return await runEvalJudgmentBatch(args, options);
	}
	if (name === EVAL_AGENT_BRIDGE_NAME) {
		return await runEvalAgent(args, options);
	}
	if (name === EVAL_BUDGET_BRIDGE_NAME) {
		return await runEvalBudget(args, options);
	}
	if (name === EVAL_SHELL_BRIDGE_NAME) {
		return await runEvalShell(args, options);
	}
	if (name === EVAL_WAIT_BRIDGE_NAME) {
		const result = await runEvalWait(args, { ...options, toolCallReceipt: receipt });
		if (!receipt.claims.length) return result;
		return {
			[EVAL_CANDIDATE]: { content: result.items.map(item => ({ type: "text", text: JSON.stringify(item) })) },
			project(decision) {
				return {
					value: result,
					publishEffects() {
						const accepted = new Set(decision.claims.map(claim => claim.resultId));
						const owner = options.session.captureResultOwnerBinding?.()?.owner;
						for (const item of result.items) {
							if (owner && item.kind === "agent" && !item.delivery && accepted.has(item.resultId)) {
								options.resultReplies?.retain(item, owner);
							}
						}
					},
				};
			},
		};
	}
	if (name === EVAL_STATUS_BRIDGE_NAME) {
		return runEvalStatus(args, options);
	}
	if (name === EVAL_CANCEL_BRIDGE_NAME) {
		return runEvalCancel(args, options);
	}
	if (name === EVAL_WORKPOOL_BRIDGE_NAME) {
		const result = await runEvalWorkpool(args, {
			...options,
			receipt,
			onFinally,
		});
		if (!receipt.claims.length || !("batches" in result) || typeof result.batches === "number") return result;
		return {
			[EVAL_CANDIDATE]: {
				content: result.batches.flatMap(batch =>
					batch.output === undefined ? [] : [{ type: "text", text: batch.output }],
				),
			},
			project: () => ({ value: result }),
		};
	}
	const tool = getTool(options.session, name);
	// Wire aliases share every guard, status and bookkeeping path with the canonical tool.
	name = tool.name;
	if (!isEvalBridgeToolCallable(tool)) {
		// The session recognizes checkpoint/rewind only as direct toolResult
		// messages; a bridged call would report success without taking effect.
		throw new ToolError(`\`${name}\` cannot run through the eval bridge; call the direct \`${name}\` tool.`);
	}
	const toolCallId = receipt.toolCallId;
	// A schema-owned name stays tool data across alternatives. Deleting an
	// invalid value to make another branch match could select a different operation.
	// Harness `i` is dropped here exactly as `extractIntent` drops it on the direct
	// path, so tools see identical args from both entry points.
	const intentIsDeclared = schemaDeclaresIntentField(toolWireSchema(tool));
	const validationArgs = isRecord(args) ? { ...args } : args;
	if (isRecord(validationArgs) && !intentIsDeclared) delete validationArgs[INTENT_FIELD];
	let validatedArgs: unknown;
	try {
		// Script-written args: `__parseError`/`__rawJson` keys are forged, so lenience strips them.
		validatedArgs = validateAgentToolArguments(
			tool,
			{ type: "toolCall", id: toolCallId, name, arguments: validationArgs as Record<string, unknown> },
			"payload",
		);
	} catch (error) {
		options.emitStatus?.({
			op: name,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
	// The transcript draws a direct `write out://` from its args; a bridged one only reaches the user through `onReply`.
	const reply =
		isReplyWrite(name, validatedArgs) === true && isRecord(validatedArgs) && typeof validatedArgs.content === "string"
			? validatedArgs.content
			: undefined;
	if (reply !== undefined && !options.onReply) {
		options.emitStatus?.({ op: name, error: NO_REPLY_SINK });
		throw new ToolError(NO_REPLY_SINK);
	}
	const shadowCell = options.shadowCell ?? getActiveEvalShadowCell();
	if (shadowCell && options.identity) {
		const claimed = await waitForSpeculativeClaim(
			shadowCell.claim(name, validatedArgs, options.identity, Number.MAX_SAFE_INTEGER, options.signal),
			options.signal,
		);
		options.signal?.throwIfAborted();
		if (claimed) return bridgeValueFromToolResult(name, validatedArgs, claimed, options.emitStatus);
	}
	let settled = false;
	const onUpdate: AgentToolUpdateCallback | undefined =
		options.emitStatus && "mcpServerName" in tool && typeof tool.mcpServerName === "string"
			? partial => {
					if (settled || !isRecord(partial.details)) return;
					const progress = parseMCPProgress(partial.details.progress);
					if (progress) options.emitStatus?.({ op: "mcp_progress", id: toolCallId, tool: name, ...progress });
				}
			: undefined;
	const toolContext = options.session.getToolContext?.();
	// Some embedded sessions have no host context. They still own this call's receipt, and the
	// receipt-only context still reads as no host context to the tool's wrappers.
	const callContext = toolContext
		? { ...toolContext, spawnCallId: options.spawnCallId ?? toolContext.spawnCallId, toolCallReceipt: receipt }
		: receiptOnlyToolContext(receipt);
	const addContext = toolContext?.addAdditionalContext;
	if (addContext) {
		callContext.addAdditionalContext = text => {
			if (receipt.claims.length) contexts.push(() => addContext.call(toolContext, text));
			else addContext.call(toolContext, text);
		};
	}
	try {
		// A delegated-work tool pauses only the cell's runtime-work watchdog; the turn's
		// signal still reaches it. Without a status sink the pause wrapper is a no-op.
		const result = await withBridgeTimeoutPause(
			DELEGATED_WORK_TOOLS.has(name) ? options.emitStatus : undefined,
			async () => {
				try {
					return await tool.execute(toolCallId, validatedArgs, options.signal, onUpdate, callContext);
				} finally {
					settled = true;
				}
			},
		);
		if (!receipt.claims.length) {
			const jobReport = name === "wait" ? result.details : killJobReport(name, result.details);
			const ended = waitHandedSubagents(jobReport).filter(run => run.aborted || run.workerLost);
			if (ended.length > 0) {
				const handedAt = Date.now();
				options.onAgentResults?.(
					ended.map(run => ({
						id: run.agentId,
						durableRunId: run.durableRunId,
						aborted: run.aborted,
						workerLost: run.workerLost,
						handedAt: Math.min(run.handedAt ?? handedAt, handedAt),
					})),
				);
			}
		}
		if (name === "todo") {
			// A bridged call emits no `todo` toolResult entry, the only thing branch
			// rehydration reads; without this the in-memory update is lost on the
			// next resume/rewind/fork and stale todos trigger a false reminder.
			const phases = committedTodoPhases(result);
			if (phases) options.session.commitTodoPhases?.(phases);
		}
		if (name === "task" && isTaskToolDetails(result.details)) {
			const settledIds = new Set(result.details.results.map(agent => agent.id));
			// A background spawn's "started" result settles no run: record it `owed`, on disk before the cell goes
			// on, as `agent()` does, so `omp --restore` knows the parent still waits on it. Only the call's own
			// spawns that started (queued or running): the nested snapshots of its progress name the spawns' own
			// subagents, and a spawn whose job never registered (`failed`) has no run to wait on.
			const started = (result.details.progress ?? [])
				.filter(spawn => (spawn.status === "pending" || spawn.status === "running") && !settledIds.has(spawn.id))
				.map(spawn => spawn.id);
			await recordEvalAgentJobs(options.session, started, "owed");
			if (result.details.results.length > 0) {
				const handedAt = Date.now();
				options.onAgentResults?.(
					result.details.results.map(agent => ({
						id: agent.id,
						...(agent.aborted ? { aborted: true } : {}),
						...(agent.workerLost ? { workerLost: true } : {}),
						handedAt,
					})),
				);
			}
		}
		const replies = reply === undefined ? toolResultReplies(result.details) : [reply];
		if (replies.length && !options.onReply) throw new ToolError(NO_REPLY_SINK);
		if (receipt.claims.length) {
			return {
				[EVAL_CANDIDATE]: result,
				hasEffects: replies.length > 0 || !!options.emitStatus,
				project(decision) {
					const statuses: JsStatusEvent[] = [];
					const value = bridgeValueFromToolResult(
						name,
						validatedArgs,
						decision.result,
						options.emitStatus && (event => statuses.push(event)),
						summarizeToolResult,
						receipt.toolDetailsIsError,
					);
					return {
						value,
						publishEffects() {
							const acceptedReplies = reply === undefined ? toolResultReplies(decision.result.details) : [reply];
							for (const text of acceptedReplies) {
								try {
									options.onReply?.(text);
								} catch (error) {
									logger.warn("Accepted eval reply callback failed", { toolCallId, error: errorText(error) });
								}
							}
							for (const status of statuses) options.emitStatus?.(status);
						},
					};
				},
			};
		}
		for (const text of replies) options.onReply?.(text);
		return bridgeValueFromToolResult(
			name,
			validatedArgs,
			result,
			options.emitStatus,
			summarizeToolResult,
			receipt.toolDetailsIsError,
		);
	} catch (error) {
		options.emitStatus?.({
			op: name,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}

/** The job report a `write` result holds when it killed a job (`write proc://<id>/kill`): its `proc` details. */
function killJobReport(name: string, details: unknown): unknown {
	if (name !== "write" || !isRecord(details) || !isRecord(details.proc)) return undefined;
	return details.proc.op === "cancel" ? details.proc : undefined;
}
