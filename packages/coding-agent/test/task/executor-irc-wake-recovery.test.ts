import { afterEach, describe, expect, it, vi } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AsyncJobManager, NO_OWNER_CONVERSATION } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { callingConversation } from "@oh-my-pi/pi-coding-agent/irc/calling-conversation";
import { enqueueSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentRegistry, refInstanceId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { type RpcFrame, RpcLink } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { IrcBusProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/agents-protocol";
import { RemoteIrcBus } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import {
	CONTEXT_OVERFLOW,
	clockAt,
	OPUS_ROUTE,
	type RouteRequest,
	routesOf,
	SOL_ROUTE,
	seedTurns,
	useRouteRows,
} from "../helpers/model-route-rows";
import { inspectedResult } from "../helpers/job-result";
import type { ReplyBusApi } from "../fixtures/wake3-reply-bus";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";

/**
 * The sender of a message the session `self` queues, as a real `agent://` write of its own tool session reads it
 * where the call starts: the conversation and the run of `self`.
 */
function senderOf(self: AgentSession) {
	const caller = callingConversation({ getAgentSession: () => self });
	return { senderInstanceId: caller.instanceId, senderSession: caller.session, senderRun: caller.run };
}
const child = "WakeChild";
const report = "The successor verified the change.";
const rateLimit = "429 rate_limit_error: tokens per minute quota exceeded";

/** How the parent's message reaches the idle child: an IRC send that wakes it, or an idle yield-queue delivery. */
type WakePath = "woken" | "idle";
const paths: WakePath[] = ["woken", "idle"];

const replies: Record<"report" | "empty" | "abort", MockResponse> = {
	report: { content: [report] },
	empty: { content: [], stopReason: "length" },
	abort: { content: [], stopReason: "aborted", errorMessage: "Cancelled during recovery." },
};

const retrying = { chains: { [SOL_ROUTE]: [OPUS_ROUTE] }, settings: { "retry.rateLimitWalksChain": true } };
/** A length stop below the compaction threshold is sent again (`incomplete-retry`). */
const resendsLengthStops = {
	"compaction.enabled": true,
	"compaction.methodOrder": ["shake"],
	"compaction.keepRecentTokens": 1,
	"contextPromotion.enabled": false,
};

function watchWakeJob() {
	const manager = new AsyncJobManager({});
	const deliveries: string[] = [];
	const settlements = vi.fn();
	// The sink of the session that holds the parent's name: it names that session's conversation.
	manager.registerDeliverySink(
		parent,
		(_jobId, text) => {
			deliveries.push(text);
		},
		{ instanceId: () => refInstanceId(AgentRegistry.global().get(parent)) },
	);
	manager.onJobSettled(settlements);
	return { manager, deliveries, settlements };
}

function monitorWake(live: AgentSession, maxRuntimeMs?: number): void {
	AgentRegistry.global().register({
		id: child,
		displayName: child,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(live, {
		id: child,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		structured: false,
		storeMaskCwd: rows.dir,
		maxRuntimeMs,
	});
	live.yieldQueue.register<string>("parent-wake", {
		build: ([message]) => {
			// The conversation that asked, as a delivered IRC record names it.
			const fromInstance = refInstanceId(AgentRegistry.global().get(parent));
			return {
				role: "custom",
				customType: "irc:incoming",
				content: message!,
				display: false,
				details: { id: "request-report", from: parent, message, ...(fromInstance ? { fromInstance } : {}) },
				attribution: "agent",
				timestamp: Date.now(),
			};
		},
	});
}

/**
 * Sends the parent's message. A woken child gets it over the IRC bus, which marks the send as unanswered until the
 * child answers; an idle delivery can return before asynchronous maintenance schedules the next run.
 */
async function wake(live: AgentSession, path: WakePath, body = "Report your findings."): Promise<void> {
	if (!AgentRegistry.global().get(parent)) {
		const owner = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused parent"] }) }).live;
		AgentRegistry.global().register({
			id: parent,
			displayName: parent,
			kind: "main",
			session: owner,
			status: "idle",
		});
	}
	if (path === "idle") {
		await withTimeout(live.yieldQueue.enqueueWithReceipt("parent-wake", body), 5_000, "The wake was not delivered");
		return;
	}
	// The send names the conversation it came from, as a real send does.
	const fromInstance = refInstanceId(AgentRegistry.global().get(parent));
	const sent = await IrcBus.global().send({ from: parent, to: child, body, fromInstance });
	expect(sent.outcome).toBe("woken");
}

async function settleWake(live: AgentSession, manager: AsyncJobManager): Promise<void> {
	await live.waitForIdle();
	await live.waitForIrcReplies();
	await manager.waitForAll();
	await manager.drainDeliveries({ filter: { ownerId: parent } });
}

const agentRequests = (requests: readonly RouteRequest[]) => requests.filter(request => request.by === "agent");

/** Runs each handler on the continuation scheduler's debug log of that message, with the log's fields. */
function onSchedulerLog(handlers: Record<string, (fields: Record<string, unknown> | undefined) => void>): void {
	const debug = logger.debug.bind(logger);
	vi.spyOn(logger, "debug").mockImplementation((message: string, fields?: Record<string, unknown>) => {
		handlers[message]?.(fields);
		return debug(message, fields);
	});
}

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("parent-owned wake recovery", () => {
	describe.each(paths)("%s wake", path => {
		it.each([
			["retry", "report", "completed"],
			["retry", "empty", "failed"],
			["model-return", "report", "completed"],
			["model-return", "empty", "failed"],
			["model-return", "abort", "cancelled"],
		] as const)("settles once after a %s successor ends with %s", async (source, outcome, status) => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const retry = source === "retry";
			const requestedReadyAt = Date.now() + 60_000;
			const clock: AgentTool = {
				name: "advance",
				label: "Advance",
				description: "Ends the requested model's cooldown",
				parameters: type({}),
				execute: async () => {
					clockAt(requestedReadyAt + 1_000);
					return { content: [{ type: "text", text: "Requested model is ready." }] };
				},
			};
			if (!retry) rows.registry.suppressSelector(OPUS_ROUTE, requestedReadyAt, "503 Service Unavailable");
			const { live, requests } = rows.session({
				model: retry ? rows.sol : rows.opus,
				chains: retry ? { [SOL_ROUTE]: [OPUS_ROUTE] } : { [OPUS_ROUTE]: [SOL_ROUTE] },
				settings: { "retry.rateLimitWalksChain": true },
				maxRetries: 1,
				tools: retry ? [] : [clock],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => {
					if (requests.length > 2) return { content: ["Reply to the unrelated wake."] };
					if (requests.length === 2) return replies[outcome];
					return retry
						? {
								content: outcome === "empty" ? ["Partial answer from the failed request."] : [],
								stopReason: "error",
								errorMessage: rateLimit,
							}
						: { content: [{ type: "toolCall", name: "advance", arguments: {} }] };
				},
			});
			const endMaintenance = Promise.withResolvers<void>();
			const onAgentEnd = live.goalRuntime.onAgentEnd.bind(live.goalRuntime);
			vi.spyOn(live.goalRuntime, "onAgentEnd").mockImplementation(async input => {
				if (requests.length === 1) await endMaintenance.promise;
				await onAgentEnd(input);
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const newerEntered = Promise.withResolvers<void>();
			const newerRelease = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 1) {
					entered.resolve();
					await release.promise;
				} else if (outcome === "report" && requests.length === 2) {
					newerEntered.resolve();
					await newerRelease.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				endMaintenance.resolve();
				await withTimeout(entered.promise, 5_000, "Successor did not reach its request gate");
				const job = manager.getJob(child);
				expect(job).toBeDefined();
				const pendingStatus = job?.status;
				const earlyDeliveries = deliveries.length;
				if (outcome === "report") {
					// A newer message while the successor runs goes into that run, which leaves it for a
					// turn of its own: the parent's job must not wait for that turn.
					const delivery = await live.deliverIrcMessage({
						id: "wake-OtherPeer",
						from: "OtherPeer",
						to: child,
						body: "Unrelated question.",
						ts: Date.now(),
					});
					expect(delivery).toBe("injected");
				}
				release.resolve();
				if (outcome === "report") {
					await withTimeout(newerEntered.promise, 5_000, "The unrelated wake did not start");
					await withTimeout(job!.promise, 2_000, "The parent job waited for an unrelated wake");
					newerRelease.resolve();
				}
				await settleWake(live, manager);

				expect(routesOf(requests).slice(0, 2)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
				expect(requests.map(request => request.run)).toEqual(outcome === "report" ? [1, 2, 3] : [1, 2]);
				expect(settlements).toHaveBeenCalledTimes(1);
				expect(job?.status).toBe(status);
				if (outcome === "report") {
					expect(inspectedResult(manager, job)?.text).toBe(report);
					expect(deliveries).toEqual([report]);
				} else {
					expect(inspectedResult(manager, job)?.error).toMatch(
						outcome === "empty" ? /failed.*(?:report|answer|output)/i : /cancel/i,
					);
					// A cancellation the parent did not make reaches it like a failure.
					expect(deliveries).toEqual([inspectedResult(manager, job)?.error ?? ""]);
				}
				// The job's delivery answers the parent's message.
				if (path === "woken") expect(IrcBus.global().unansweredSends(parent, 0)).toEqual([]);
				expect(pendingStatus).toBe("running");
				expect(earlyDeliveries).toBe(0);
			} finally {
				endMaintenance.resolve();
				release.resolve();
				newerRelease.resolve();
				await live.waitForIdle();
				await live.waitForIrcReplies();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("keeps the wake pending while the post-compaction run is held", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const model = rows.model("anthropic", "claude-sonnet-4-5");
			const { live, requests } = rows.session({
				model,
				seed: session => seedTurns(session, model, 8),
				settings: {
					"compaction.enabled": true,
					"compaction.autoContinue": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"contextPromotion.enabled": false,
					"retry.enabled": false,
				},
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => {
					if (requests.at(-1)?.by === "side") return { content: ["Summarized the old turns."] };
					return agentRequests(requests).length === 1 ? CONTEXT_OVERFLOW : { content: [report] };
				},
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.some(request => request.by === "side") && agentRequests(requests).length === 1) {
					entered.resolve();
					await release.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "The post-compaction run did not reach its request gate");
				const job = manager.getJob(child);
				expect(job?.status).toBe("running");
				expect(deliveries).toEqual([]);
				release.resolve();
				await settleWake(live, manager);

				expect(agentRequests(requests).map(request => request.run)).toEqual([1, 2]);
				expect(settlements).toHaveBeenCalledTimes(1);
				expect(job?.status).toBe("completed");
				expect(deliveries).toEqual([report]);
			} finally {
				release.resolve();
				await live.waitForIdle();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("keeps the wake pending across a resend after a length stop", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				settings: resendsLengthStops,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => (requests.length === 1 ? replies.empty : replies.report),
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				expect(requests.map(request => request.run)).toEqual([1, 2]);
				expect(settlements).toHaveBeenCalledTimes(1);
				expect(manager.getJob(child)?.status).toBe("completed");
				expect(deliveries).toEqual([report]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("keeps the wake pending across a rule's interrupt", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const ttsrManager = new TtsrManager({
				enabled: true,
				contextMode: "discard",
				interruptMode: "always",
				repeatMode: "once",
				repeatGap: 10,
			});
			ttsrManager.addRule({
				name: "no-unwrap",
				path: "/tmp/no-unwrap.md",
				content: "Do not use .unwrap()",
				condition: ["\\.unwrap\\("],
				_source: { provider: "test", providerName: "test", path: "/tmp/no-unwrap.md", level: "project" },
			});
			const { live, requests } = rows.session({
				model: rows.sol,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager, ttsrManager },
				answer: () =>
					[{ content: ["let value = result.unwrap("] }, replies.report][requests.length - 1] ?? {
						content: ["Reply to the peer."],
					},
			});
			// A peer's message after the cut-off run's end, while the rule's resume waits to start,
			// must not end the parent's job with the cut-off run.
			let peerSent = false;
			live.subscribe(event => {
				if (event.type !== "agent_end" || peerSent) return;
				peerSent = true;
				void live.deliverIrcMessage({
					id: "peer-question",
					from: "OtherPeer",
					to: child,
					body: "Unrelated question.",
					ts: Date.now(),
				});
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				expect(requests.length).toBeGreaterThanOrEqual(2);
				expect(settlements).toHaveBeenCalledTimes(1);
				expect(manager.getJob(child)?.status).toBe("completed");
				expect(deliveries).toEqual([report]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("keeps an earlier report when a later turn of the wake writes no text", async () => {
			const { manager, deliveries } = watchWakeJob();
			const firstReport = "The first report.";
			const { live, requests } = rows.session({
				model: rows.sol,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => (requests.length === 1 ? { content: [firstReport] } : { content: [], stopReason: "stop" }),
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 0) {
					entered.resolve();
					await release.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "The wake did not reach its request gate");
				// The parent's follow-up steers a second turn, which answers with nothing.
				const steer = await live.deliverIrcMessage({
					id: "follow-up",
					from: parent,
					to: child,
					body: "Anything to add?",
					ts: Date.now(),
				});
				expect(steer).toBe("injected");
				release.resolve();
				await settleWake(live, manager);

				expect(requests.length).toBeGreaterThan(1);
				expect(manager.getJob(child)?.status).toBe("completed");
				expect(deliveries).toEqual([firstReport]);
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("reports a stop during the resend's delay as a cancellation", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				settings: resendsLengthStops,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => (requests.length === 1 ? replies.empty : replies.report),
			});
			const stopped = Promise.withResolvers<void>();
			onSchedulerLog({
				// The log comes before the resend's task starts its delay: stop once that task holds its signal.
				"agent.continue scheduled": fields => {
					if (fields?.source !== "incomplete-retry") return;
					queueMicrotask(() => void live.abort().then(stopped.resolve, stopped.reject));
				},
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(stopped.promise, 5_000, "The resend was never scheduled");
				await settleWake(live, manager);

				expect(requests).toHaveLength(1);
				expect(settlements).toHaveBeenCalledTimes(1);
				const job = manager.getJob(child);
				expect(job?.status).toBe("cancelled");
				expect(inspectedResult(manager, job)?.error).toMatch(/cancel/i);
				expect(deliveries).toEqual([inspectedResult(manager, job)?.error ?? ""]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("names why the resend did not start", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				settings: resendsLengthStops,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => (requests.length === 1 ? replies.empty : replies.report),
			});
			// A handoff that starts while the resend waits out its delay refuses the resend.
			onSchedulerLog({
				"agent.continue scheduled": fields => {
					if (fields?.source !== "incomplete-retry") return;
					Object.defineProperty(live, "isGeneratingHandoff", { configurable: true, get: () => true });
				},
				"agent.continue skipped after scheduling": () => {
					Reflect.deleteProperty(live, "isGeneratingHandoff");
				},
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				expect(requests).toHaveLength(1);
				expect(settlements).toHaveBeenCalledTimes(1);
				const job = manager.getJob(child);
				expect(job?.status).toBe("failed");
				expect(inspectedResult(manager, job)?.error).toContain("returned no report");
				expect(inspectedResult(manager, job)?.error).toContain("Recovery did not start: session-unavailable");
				expect(deliveries).toEqual([inspectedResult(manager, job)?.error ?? ""]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it.each(["usage refusal", "setup error", "maintenance error"] as const)(
			"reports the provider error and the %s that stopped its recovery",
			async outcome => {
				const { manager, deliveries, settlements } = watchWakeJob();
				const { live, requests } = rows.session({
					model: rows.sol,
					chains: retrying.chains,
					settings: {
						...retrying.settings,
						"retry.enabled": outcome !== "maintenance error",
						"retry.usageAwareFallback": outcome === "usage refusal",
						"retry.usageReservePolicy": "fail-closed",
					},
					extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
					answer: () => ({ stopReason: "error", errorMessage: rateLimit }),
				});
				let retryAnnounced = false;
				const retryEnds: string[] = [];
				live.subscribe(event => {
					if (event.type === "auto_retry_start") retryAnnounced = true;
					if (event.type === "auto_retry_end" && event.finalError) retryEnds.push(event.finalError);
				});
				const reasons = {
					"usage refusal": "reserve policy is fail-closed",
					"setup error": "Could not apply the retry's stored prompt",
					"maintenance error": "Post-turn maintenance failed: The goal check broke",
				};
				if (outcome === "usage refusal") {
					vi.spyOn(rows.authStorage.health, "model").mockImplementation(async () =>
						retryAnnounced
							? {
									state: "depleted",
									accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
								}
							: { state: "unknown", accounts: [] },
					);
				} else if (outcome === "setup error") {
					const applyPendingPrompt = live.applyPendingPrompt.bind(live);
					vi.spyOn(live, "applyPendingPrompt").mockImplementation(async (...args) => {
						if (retryAnnounced) throw new Error(reasons["setup error"]);
						return await applyPendingPrompt(...args);
					});
				} else {
					vi.spyOn(live.goalRuntime, "onAgentEnd").mockRejectedValue(new Error("The goal check broke"));
				}
				monitorWake(live);
				try {
					await wake(live, path);
					await settleWake(live, manager);

					expect(routesOf(requests)).toEqual([SOL_ROUTE]);
					if (outcome !== "maintenance error") expect(retryEnds.join(" ")).toContain(reasons[outcome]);
					expect(settlements).toHaveBeenCalledTimes(1);
					const job = manager.getJob(child);
					expect(job?.status).toBe("failed");
					expect(inspectedResult(manager, job)?.error).toContain(`[${SOL_ROUTE}] ${rateLimit}`);
					expect(inspectedResult(manager, job)?.error).toContain(reasons[outcome]);
					expect(deliveries).toEqual([inspectedResult(manager, job)?.error ?? ""]);
				} finally {
					await manager.dispose({ timeoutMs: 1_000 });
				}
			},
		);

		it("reports a retry stopped as it is announced as a cancellation", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				...retrying,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => ({ stopReason: "error", errorMessage: rateLimit }),
			});
			const retryEnds: string[] = [];
			live.subscribe(event => {
				if (event.type === "auto_retry_start") {
					expect(manager.getJob(child)?.status).toBe("running");
					live.abortRetry();
				}
				if (event.type === "auto_retry_end" && event.finalError) retryEnds.push(event.finalError);
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				expect(routesOf(requests)).toEqual([SOL_ROUTE]);
				expect(retryEnds.join(" ")).toMatch(/cancel/i);
				expect(settlements).toHaveBeenCalledTimes(1);
				const job = manager.getJob(child);
				expect(job?.status).toBe("cancelled");
				expect(inspectedResult(manager, job)?.error).toContain("Retry cancelled");
				expect(inspectedResult(manager, job)?.error).not.toContain(rateLimit);
				expect(deliveries).toEqual([inspectedResult(manager, job)?.error ?? ""]);
				if (path === "woken") expect(IrcBus.global().unansweredSends(parent, 0)).toEqual([]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("delivers a runtime-limit stop as a failure", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live } = rows.session({
				model: rows.sol,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => ({ content: ["Too late."], delayMs: 20_000 }),
			});
			monitorWake(live, 300);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				expect(settlements).toHaveBeenCalledTimes(1);
				const job = manager.getJob(child);
				expect(job?.status).toBe("failed");
				expect(deliveries).toHaveLength(1);
				expect(deliveries[0]).toMatch(/runtime limit/i);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("stays silent when the parent cancels the job during recovery", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				...retrying,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => (requests.length === 1 ? { stopReason: "error", errorMessage: rateLimit } : replies.report),
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 1) {
					entered.resolve();
					await release.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "Successor did not reach its request gate");
				expect(manager.cancel(child, { ownerId: parent }, new Error("Parent cancelled"))).toBe(true);
				release.resolve();
				await settleWake(live, manager);

				expect(requests).toHaveLength(1);
				expect(settlements).toHaveBeenCalledTimes(1);
				expect(manager.getJob(child)?.status).toBe("cancelled");
				expect(deliveries).toEqual([]);
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("answers a second parent message that arrives while the first run's maintenance is held", async () => {
			const { manager, deliveries } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				...retrying,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					requests.length === 1 ? { stopReason: "error", errorMessage: rateLimit } : { content: [`${report} #2`] },
			});
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const onAgentEnd = live.goalRuntime.onAgentEnd.bind(live.goalRuntime);
			vi.spyOn(live.goalRuntime, "onAgentEnd").mockImplementation(async input => {
				if (requests.length === 1) {
					held.resolve();
					await release.promise;
				}
				await onAgentEnd(input);
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(held.promise, 5_000, "The first run's maintenance did not start");
				await live.deliverIrcMessage({
					id: "second-parent-wake",
					from: parent,
					to: child,
					body: "A second question.",
					ts: Date.now(),
				});
				release.resolve();
				await settleWake(live, manager);

				expect(deliveries).toEqual([`${report} #2`]);
				expect(manager.getJob(child)?.status).toBe("completed");
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		// A turn whose only answer went to the parent as a message: sent, or queued and not yet delivered.
		// Neither is "no report"; a turn that wrote and queued nothing is.
		it.each([
			["sent", "completed", `Wake turn completed; ${child} sent a message during this turn.`],
			["queued", "completed", `Wake turn completed; ${child} queued a message during this turn.`],
			["neither", "failed", "The subagent returned no report"],
		] as const)("settles a report-less wake whose message was %s", async (answer, status, body) => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => ({ content: [], stopReason: "stop" }),
			});
			const bus = IrcBus.global();
			// What the wake's runs sent and queued, read in one step (`repliesSince`), counts for the turn only from a
			// run it owns (`isOwnRunEvent`): run 1 is the wake's own run.
			const replies = vi.spyOn(bus, "repliesSince").mockReturnValue({
				sent: answer === "sent" ? [1] : [],
				queued: answer === "queued" ? [1] : [],
			});
			// The parent conversation the job is bound to: on the "idle" path nothing else registers one.
			const owner = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused parent"] }) }).live;
			AgentRegistry.global().register({
				id: parent,
				displayName: parent,
				kind: "main",
				session: owner,
				status: "idle",
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				// An empty reply is sent again, so the turn's request count is its own business.
				expect(requests.length).toBeGreaterThan(0);
				expect(replies).toHaveBeenCalled();
				expect(settlements).toHaveBeenCalledTimes(1);
				const job = manager.getJob(child);
				expect(job?.status).toBe(status);
				expect(deliveries).toHaveLength(1);
				expect(deliveries[0]).toContain(body);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		// A parent that waits on the job watches it, which holds its delivery back until the wait
		// stops watching. A cancellation the child caused is news the parent is owed; one the parent
		// asked for is not.
		it.each([
			["the child's own stop reaches a watching parent", "child", true],
			["a cancel the parent asked for stays silent", "parent", false],
		] as const)("%s", async (_name, source, delivered) => {
			const { manager, deliveries } = watchWakeJob();
			const { live, requests } = rows.session({
				model: rows.sol,
				settings: resendsLengthStops,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => (requests.length === 1 ? replies.empty : replies.report),
			});
			const stopped = Promise.withResolvers<void>();
			onSchedulerLog({
				"agent.continue scheduled": fields => {
					if (fields?.source !== "incomplete-retry") return;
					queueMicrotask(() => {
						if (source === "parent") {
							expect(manager.cancel(child, { ownerId: parent }, new Error("Parent cancelled"))).toBe(true);
							stopped.resolve();
						} else void live.abort().then(stopped.resolve, stopped.reject);
					});
				},
			});
			monitorWake(live);
			try {
				// The parent's wait starts watching before the turn can settle.
				expect(manager.watchJobs([child])).toBe(1);
				await wake(live, path);
				await withTimeout(stopped.promise, 5_000, "The resend was never scheduled");
				await live.waitForIdle();
				await live.waitForIrcReplies();
				await manager.waitForAll();
				// The wait returns without consuming the result.
				expect(manager.unwatchJobs([child])).toBe(1);
				await manager.drainDeliveries({ filter: { ownerId: parent } });

				const job = manager.getJob(child);
				expect(job?.status).toBe("cancelled");
				expect(deliveries).toEqual(delivered ? [inspectedResult(manager, job)?.error ?? ""] : []);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		it("keeps a complete report when a later failed request writes partial text", async () => {
			const { manager, deliveries } = watchWakeJob();
			const complete = "The complete answer to the first question.";
			const { live, requests } = rows.session({
				model: rows.sol,
				...retrying,
				maxRetries: 1,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					requests.length === 1
						? { content: [complete] }
						: requests.length === 2
							? {
									content: ["Partial text before the failure."],
									stopReason: "error",
									errorMessage: rateLimit,
								}
							: { content: [], stopReason: "stop" },
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 0) {
					entered.resolve();
					await release.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "The wake did not reach its request gate");
				// The parent's follow-up steers the run that then fails and retries.
				const steer = await live.deliverIrcMessage({
					id: "follow-up",
					from: parent,
					to: child,
					body: "Anything to add?",
					ts: Date.now(),
				});
				expect(steer).toBe("injected");
				release.resolve();
				await settleWake(live, manager);

				expect(requests.length).toBeGreaterThan(2);
				expect(manager.getJob(child)?.status).toBe("completed");
				expect(deliveries).toEqual([complete]);
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		// A failed request can leave a local tool call behind instead of text. The run never made
		// that call, so the report of the request before it stands; a call the run really made is
		// work, and it invalidates that report as it always did.
		it.each([
			["keeps a complete report when a failed request carries a tool call it never ran", "cut-off", true],
			["invalidates an earlier report when the tool call runs", "ran", false],
		] as const)("%s", async (_name, request, keepsReport) => {
			const { manager, deliveries } = watchWakeJob();
			const complete = "The complete answer to the first question.";
			const ran: string[] = [];
			const probe: AgentTool = {
				name: "probe",
				label: "Probe",
				description: "Records that the run made this call",
				parameters: type({}),
				execute: async () => {
					ran.push("probe");
					return { content: [{ type: "text", text: "The probe ran." }] };
				},
			};
			const call = { type: "toolCall", name: "probe", arguments: {} } as const;
			const { live, requests } = rows.session({
				model: rows.sol,
				...retrying,
				maxRetries: 1,
				tools: [probe],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					requests.length === 1
						? { content: [complete] }
						: requests.length === 2
							? request === "cut-off"
								? { content: [call], stopReason: "error", errorMessage: rateLimit }
								: { content: [call] }
							: { content: [], stopReason: "stop" },
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 0) {
					entered.resolve();
					await release.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "The wake did not reach its request gate");
				const steer = await live.deliverIrcMessage({
					id: "follow-up",
					from: parent,
					to: child,
					body: "Anything to add?",
					ts: Date.now(),
				});
				expect(steer).toBe("injected");
				release.resolve();
				await settleWake(live, manager);

				expect(requests.length).toBeGreaterThan(2);
				expect(ran).toEqual(request === "cut-off" ? [] : ["probe"]);
				const job = manager.getJob(child);
				if (keepsReport) {
					expect(job?.status).toBe("completed");
					expect(deliveries).toEqual([complete]);
				} else {
					expect(job?.status).toBe("failed");
					expect(deliveries).toHaveLength(1);
					expect(deliveries[0]).toContain("returned no report");
				}
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		// Work the provider already ran did happen, so the prose before it is stale whether the
		// stream that carried its result then failed or not. The recovery predicate for a Cursor
		// transport reset after a marked tool result is turn-recovery-replay-unsafe.test.ts:1004.
		it.each([
			["cut off", "error"],
			["healthy", "stop"],
		] as const)("drops an earlier report when a %s stream carries work the provider ran", async (_name, stop) => {
			const { manager, deliveries } = watchWakeJob();
			const complete = "The complete answer to the first question.";
			const resolved = { type: "toolCall", name: "probe", arguments: {} } as const;
			const { live, requests } = rows.session({
				model: rows.sol,
				...retrying,
				maxRetries: 1,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					requests.length === 1
						? { content: [complete] }
						: requests.length === 2
							? stop === "error"
								? { content: [resolved], stopReason: "error", errorMessage: rateLimit }
								: { content: [resolved] }
							: { content: [], stopReason: "stop" },
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 0) {
					entered.resolve();
					await release.promise;
				}
			});
			// Cursor's exec channel marks a call it already ran server-side. The mock provider
			// rebuilds tool-call blocks field by field (`normalizeContent`), which drops a symbol
			// the response carries, so the probe marks the assembled block instead. Registered
			// before the monitor attaches, so the monitor reads the ended message already marked.
			live.subscribe(event => {
				if (event.type !== "message_end" || event.message.role !== "assistant") return;
				for (const block of event.message.content) {
					if (block.type === "toolCall" && block.name === "probe") {
						Object.assign(block, { [kCursorExecResolved]: true });
					}
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "The wake did not reach its request gate");
				const steer = await live.deliverIrcMessage({
					id: "follow-up",
					from: parent,
					to: child,
					body: "Anything to add?",
					ts: Date.now(),
				});
				expect(steer).toBe("injected");
				release.resolve();
				await settleWake(live, manager);

				expect(requests.length).toBeGreaterThan(2);
				const job = manager.getJob(child);
				expect(job?.status).toBe("failed");
				expect(deliveries).toHaveLength(1);
				expect(deliveries[0]).not.toContain(complete);
				expect(deliveries[0]).toContain("returned no report");
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		// The output bound cuts a request off as an error does: `resendsLengthStops` sends it again,
		// so neither its truncated text nor a call it never finished is the turn's answer.
		it.each([
			["truncated text", "The second half of the answer, cut off mid-"],
			["an unfinished tool call", { type: "toolCall", name: "probe", arguments: {} }],
		] as const)("keeps a complete report when the output bound cuts a request off after %s", async (_name, tail) => {
			const { manager, deliveries } = watchWakeJob();
			const complete = "The complete answer to the first question.";
			const { live, requests } = rows.session({
				model: rows.sol,
				settings: resendsLengthStops,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					requests.length === 1
						? { content: [complete] }
						: requests.length === 2
							? { content: [tail], stopReason: "length" }
							: { content: [], stopReason: "stop" },
			});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			live.agent.addBeforeModelCall(async () => {
				if (requests.length === 0) {
					entered.resolve();
					await release.promise;
				}
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await withTimeout(entered.promise, 5_000, "The wake did not reach its request gate");
				const steer = await live.deliverIrcMessage({
					id: "follow-up",
					from: parent,
					to: child,
					body: "Anything to add?",
					ts: Date.now(),
				});
				expect(steer).toBe("injected");
				release.resolve();
				await settleWake(live, manager);

				// Whether the resend goes out is the resend policy's business; what the wake reports is not.
				expect(requests.length).toBeGreaterThanOrEqual(2);
				expect(manager.getJob(child)?.status).toBe("completed");
				expect(deliveries).toEqual([complete]);
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});

		// The output bound does not always end in a successor: a turn whose window is open and whose
		// truncated text is a real deliverable keeps that turn and schedules nothing. The truncated
		// text is then the only answer the wake has, so the parent gets it.
		it("delivers truncated text when the output bound ends a wake with no successor", async () => {
			const { manager, deliveries, settlements } = watchWakeJob();
			const truncated = "The only answer this wake produced, cut off mid-";
			const { live, requests } = rows.session({
				model: rows.sol,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => ({ content: [truncated], stopReason: "length" }),
			});
			monitorWake(live);
			try {
				await wake(live, path);
				await settleWake(live, manager);

				// One request, no successor: nothing else can answer this wake.
				expect(requests).toHaveLength(1);
				expect(settlements).toHaveBeenCalledTimes(1);
				expect(manager.getJob(child)?.status).toBe("completed");
				expect(deliveries).toEqual([truncated]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		});
	});

	it("holds a wake that arrives between a turn's runs until that turn's recovery settles", async () => {
		const { manager, deliveries } = watchWakeJob();
		const second = "The answer to the second question.";
		const { live, requests } = rows.session({
			model: rows.sol,
			settings: resendsLengthStops,
			extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
			answer: () => [replies.empty, replies.report, { content: [second] }][requests.length - 1] ?? replies.report,
		});
		const scheduled = Promise.withResolvers<void>();
		onSchedulerLog({
			"agent.continue scheduled": fields => {
				if (fields?.source === "incomplete-retry") scheduled.resolve();
			},
		});
		monitorWake(live);
		try {
			await wake(live, "idle");
			await withTimeout(scheduled.promise, 5_000, "The resend was never scheduled");
			// The resend waits out its delay with no run in flight: the idle child takes a message as a wake. It names
			// the conversation it came from, as a delivered send does, so the second wake has a job of its own.
			const delivered = await live.deliverIrcMessage({
				id: "second-wake",
				from: parent,
				to: child,
				body: "A second question.",
				ts: Date.now(),
				fromInstance: refInstanceId(AgentRegistry.global().get(parent)),
			});
			expect(delivered).toBe("woken");
			await settleWake(live, manager);

			expect(requests.map(request => request.run)).toEqual([1, 2, 3]);
			expect(deliveries).toEqual([report, second]);
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	it("reports both the provider failure and the route stop when a wake's retry cannot send", async () => {
		const { manager, deliveries, settlements } = watchWakeJob();
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: retrying.chains,
			settings: { ...retrying.settings, "retry.maxDelayMs": 100 },
			extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
			answer: () => ({ stopReason: "error", errorMessage: rateLimit }),
		});
		live.subscribe(event => {
			if (event.type !== "auto_retry_start") return;
			const until = Date.now() + 300_000;
			rows.registry.suppressSelector(SOL_ROUTE, until, "The requested route is still cooling.");
			rows.registry.suppressSelector(OPUS_ROUTE, until, "The fallback route became unavailable.");
		});
		monitorWake(live);
		try {
			await wake(live, "woken");
			await settleWake(live, manager);

			expect(routesOf(requests)).toEqual([SOL_ROUTE]);
			const stop = live.lastRouteStop;
			expect(stop?.code).toBe("model_cooldown");
			const job = manager.getJob(child);
			expect(job?.status).toBe("failed");
			expect(settlements).toHaveBeenCalledTimes(1);
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]).toContain(`[${SOL_ROUTE}] ${rateLimit}`);
			expect(deliveries[0]).toContain(stop!.reason);
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	// A reply still in delivery answers the parent only when a run of the wake queued it. One a separate drive queued
	// while the wake settles is that drive's: a wake that wrote nothing still returned no report. "none" and "own"
	// are the controls.
	it.each(["none", "own", "foreign"] as const)(
		"settles a report-less wake by which run queued the reply still in delivery: %s",
		async sender => {
			const { manager, deliveries } = watchWakeJob();
			const settling = Promise.withResolvers<void>();
			const settleRelease = Promise.withResolvers<void>();
			const sendRelease = Promise.withResolvers<void>();
			// The queued message's delivery is held: the reply is still in the IRC queue when the wake settles.
			const register = manager.register.bind(manager);
			vi.spyOn(manager, "register").mockImplementation((jobType, label, run, options) =>
				jobType === "message"
					? register(
							jobType,
							label,
							async context => {
								await sendRelease.promise;
								return run(context);
							},
							options,
						)
					: register(jobType, label, run, options),
			);
			let foreign = false;
			let queued = false;
			const send: AgentTool = {
				name: "send_held",
				label: "Send",
				description: "Queue a reply to the parent",
				parameters: type({}),
				execute: async () => {
					const result = enqueueSend(
						manager,
						{ registry: AgentRegistry.global(), senderId: child, ...senderOf(live) },
						{ to: parent, message: "A held reply" },
					);
					expect(result.isError).toBe(false);
					queued = true;
					return result;
				},
			};
			const { live } = rows.session({
				model: rows.sol,
				tools: [send],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					!queued && sender === (foreign ? "foreign" : "own")
						? { content: [{ type: "toolCall", name: send.name, arguments: {} }] }
						: { content: foreign ? ["Foreign report"] : [], stopReason: "stop" },
			});
			// The wake's finish waits here, its monitor still attached, while a separate drive runs.
			vi.spyOn(live, "settleAsyncWork").mockImplementation(async () => {
				settling.resolve();
				await settleRelease.promise;
			});
			monitorWake(live);
			try {
				await wake(live, "woken");
				await withTimeout(settling.promise, 5_000, "The wake did not start settling");
				const job = manager.getJob(child);
				expect(job?.status).toBe("running");
				foreign = true;
				await live.prompt("Separate executor drive", { attribution: "agent", throwOnDrop: true });
				expect(queued).toBe(sender !== "none");
				expect(IrcBus.global().pendingReplyDeliveries(child, parent, 0)).toHaveLength(sender === "none" ? 0 : 1);
				settleRelease.resolve();
				await withTimeout(
					job!.promise.catch(() => undefined),
					5_000,
					"The wake job waited for the held reply",
				);
				await manager.drainDeliveries({ filter: { ownerId: parent } });
				expect(deliveries).toHaveLength(1);
				expect(deliveries[0]).not.toContain("Foreign report");
				if (sender === "own") {
					expect(job?.status).toBe("completed");
					expect(deliveries[0]).toContain("queued a message during this turn");
				} else {
					expect(job?.status).toBe("failed");
					expect(deliveries[0]).toContain("The subagent returned no report");
				}
			} finally {
				settleRelease.resolve();
				sendRelease.resolve();
				await live.waitForIdle();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
	);

	// A reply still in delivery answers the parent conversation it was addressed to. Where the parent's name moved
	// to another conversation before the wake's own run queued its reply, the job the wake answers is still the
	// conversation that woke it, which got nothing. "bound" is the control.
	it.each(["bound", "replaced"] as const)(
		"settles a report-less wake by the parent conversation its queued reply was addressed to: %s",
		async recipient => {
			const { manager } = watchWakeJob();
			const settling = Promise.withResolvers<void>();
			const settleRelease = Promise.withResolvers<void>();
			const sendRelease = Promise.withResolvers<void>();
			// The queued message's delivery is held: the reply is still in the IRC queue when the wake settles.
			const register = manager.register.bind(manager);
			vi.spyOn(manager, "register").mockImplementation((jobType, label, run, options) =>
				jobType === "message"
					? register(
							jobType,
							label,
							async context => {
								await sendRelease.promise;
								return run(context);
							},
							options,
						)
					: register(jobType, label, run, options),
			);
			const woke = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused parent"] }) }).live;
			const registerParent = (session: AgentSession): void => {
				AgentRegistry.global().register({
					id: parent,
					displayName: parent,
					kind: "main",
					session,
					status: "idle",
				});
			};
			registerParent(woke);
			let queued = false;
			const send: AgentTool = {
				name: "send_held",
				label: "Send",
				description: "Queue a reply to the parent",
				parameters: type({}),
				execute: async () => {
					const result = enqueueSend(
						manager,
						{ registry: AgentRegistry.global(), senderId: child, ...senderOf(live) },
						{ to: parent, message: "A held reply" },
					);
					expect(result.isError).toBe(false);
					queued = true;
					return result;
				},
			};
			const { live } = rows.session({
				model: rows.sol,
				tools: [send],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					queued
						? { content: [], stopReason: "stop" }
						: { content: [{ type: "toolCall", name: send.name, arguments: {} }] },
			});
			// The parent's name moves to another conversation after the wake's job is bound to the one that woke it,
			// and before the wake's own run queues its reply.
			let replaced = false;
			live.agent.addBeforeModelCall(async () => {
				if (recipient !== "replaced" || replaced) return;
				replaced = true;
				registerParent(rows.session({ model: rows.sol, answer: () => ({ content: ["Successor"] }) }).live);
			});
			vi.spyOn(live, "settleAsyncWork").mockImplementation(async () => {
				settling.resolve();
				await settleRelease.promise;
			});
			monitorWake(live);
			try {
				await wake(live, "woken");
				await withTimeout(settling.promise, 5_000, "The wake did not start settling");
				expect(queued).toBe(true);
				const job = manager.getJob(child);
				expect(job?.ownerInstanceId).toBe(woke.instanceId);
				settleRelease.resolve();
				await withTimeout(
					job!.promise.catch(() => undefined),
					5_000,
					"The wake job waited for the held reply",
				);
				// The job carries its own outcome: delivery to a parent name another conversation now holds is not
				// what this row is about.
				if (recipient === "bound") {
					expect(job?.status).toBe("completed");
					expect(inspectedResult(manager, job)?.text).toContain("queued a message during this turn");
				} else {
					expect(AgentRegistry.global().get(parent)?.session).not.toBe(woke);
					expect(job?.status).toBe("failed");
					expect(inspectedResult(manager, job)?.error).toContain("The subagent returned no report");
				}
			} finally {
				settleRelease.resolve();
				sendRelease.resolve();
				await live.waitForIdle();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
	);

	/** Holds every queued message's delivery until `release`, and keeps the job out of the owner's async-work settle. */
	function holdQueuedMessages(manager: AsyncJobManager) {
		const release = Promise.withResolvers<void>();
		const register = manager.register.bind(manager);
		vi.spyOn(manager, "register").mockImplementation((jobType, label, run, options) => {
			if (jobType !== "message") return register(jobType, label, run, options);
			const jobId = register(
				jobType,
				label,
				async context => {
					await release.promise;
					return run(context);
				},
				options,
			);
			manager.watchJobs([jobId]);
			return jobId;
		});
		return { release: () => release.resolve() };
	}

	function registerOwner(sessionFile?: string): AgentSession {
		const owner = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused parent"] }) }).live;
		AgentRegistry.global().register({
			id: parent,
			displayName: parent,
			kind: "main",
			session: owner,
			status: "idle",
			...(sessionFile ? { sessionFile } : {}),
		});
		return owner;
	}

	// A send an earlier drive queued is that drive's, even when it was queued in the same millisecond the wake
	// started: the boundary is the run, not the clock. 1 ms apart is the control.
	it.each([0, 1])("does not count an earlier drive's reply queued %d ms before the wake as its answer", async gap => {
		const { manager } = watchWakeJob();
		const held = holdQueuedMessages(manager);
		const owner = registerOwner();
		let prior = true;
		let sent = false;
		const send: AgentTool = {
			name: "send_held",
			label: "Send",
			description: "Queue a reply to the parent",
			parameters: type({}),
			execute: async () => {
				const result = enqueueSend(
					manager,
					{ registry: AgentRegistry.global(), senderId: child, ...senderOf(live) },
					{ to: parent, message: "From the earlier drive" },
				);
				sent = true;
				return result;
			},
		};
		const { live } = rows.session({
			model: rows.sol,
			tools: [send],
			extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
			answer: () =>
				!sent
					? { content: [{ type: "toolCall", name: send.name, arguments: {} }] }
					: { content: prior ? ["The earlier drive finished"] : [], stopReason: "stop" },
		});
		AgentRegistry.global().register({
			id: child,
			displayName: child,
			kind: "sub",
			parentId: parent,
			session: live,
			status: "idle",
		});
		let tick = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => tick);
		try {
			await live.prompt("An earlier drive", { attribution: "agent", throwOnDrop: true });
			await live.waitForIdle();
			expect(sent).toBe(true);
			prior = false;
			monitorWake(live);
			tick += gap;
			await wake(live, "woken");
			await live.waitForIdle();
			await withTimeout(live.waitForIrcReplies(), 5_000, "The wake did not finish");
			const job = manager.getJob(child)!;
			await job.promise.catch(() => undefined);
			// The earlier drive's reply is still in the queue when the wake decides.
			expect(IrcBus.global().pendingReplyDeliveries(child, parent, 0)).toHaveLength(1);
			expect(job.ownerInstanceId).toBe(owner.instanceId);
			expect(job.status).toBe("failed");
			expect(inspectedResult(manager, job)?.error).toContain("The subagent returned no report");
		} finally {
			clock.mockRestore();
			held.release();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	// A queued send that may still turn out to be an alias of the parent has not resolved to any recipient: it is
	// no answer to anyone until it does.
	it("does not count a queued send to an unresolved name as the parent's answer", async () => {
		const { manager } = watchWakeJob();
		const held = holdQueuedMessages(manager);
		const owner = registerOwner(`${rows.dir}/Main.jsonl`);
		let sent = false;
		const send: AgentTool = {
			name: "send_held",
			label: "Send",
			description: "Queue a message to a name no agent holds",
			parameters: type({}),
			execute: async () => {
				const result = enqueueSend(
					manager,
					{
						registry: AgentRegistry.global(),
						senderId: child,
						...senderOf(live),
						sessionFileHint: `${rows.dir}/Main/WakeChild.jsonl`,
					},
					{ to: "Unrelated", message: "Not for the parent" },
				);
				sent = true;
				return result;
			},
		};
		const { live } = rows.session({
			model: rows.sol,
			tools: [send],
			extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
			answer: () =>
				!sent
					? { content: [{ type: "toolCall", name: send.name, arguments: {} }] }
					: { content: [], stopReason: "stop" },
		});
		monitorWake(live);
		try {
			await wake(live, "woken");
			await live.waitForIdle();
			await withTimeout(live.waitForIrcReplies(), 5_000, "The wake did not finish");
			const job = manager.getJob(child)!;
			await job.promise.catch(() => undefined);
			expect(sent).toBe(true);
			expect(job.ownerInstanceId).toBe(owner.instanceId);
			expect(job.status).toBe("failed");
			expect(inspectedResult(manager, job)?.error).toContain("The subagent returned no report");
		} finally {
			held.release();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	// A main thread older than the worker serves no one-step reply read. The wake still settles its job and its relay,
	// and a reply in the queue then counts as no answer, the wake's own included: the parent is told that could not
	// be checked, never that a message was queued. "none" and "foreign" would complete on the unscoped answer.
	it.each(["none", "own", "foreign"] as const)(
		"settles a report-less wake without counting queued replies when the reply read is unavailable: %s",
		async sender => {
			const { manager, deliveries } = watchWakeJob();
			const held = holdQueuedMessages(manager);
			const settling = Promise.withResolvers<void>();
			const settleRelease = Promise.withResolvers<void>();
			registerOwner();
			let foreign = false;
			let queued = false;
			const send: AgentTool = {
				name: "send_held",
				label: "Send",
				description: "Queue a reply to the parent",
				parameters: type({}),
				execute: async () => {
					const result = enqueueSend(
						manager,
						{ registry: AgentRegistry.global(), senderId: child, ...senderOf(live) },
						{ to: parent, message: "A held reply" },
					);
					queued = true;
					return result;
				},
			};
			const { live } = rows.session({
				model: rows.sol,
				tools: [send],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					!queued && sender === (foreign ? "foreign" : "own")
						? { content: [{ type: "toolCall", name: send.name, arguments: {} }] }
						: { content: foreign ? ["Foreign report"] : [], stopReason: "stop" },
			});
			vi.spyOn(live, "settleAsyncWork").mockImplementation(async () => {
				settling.resolve();
				await settleRelease.promise;
			});
			monitorWake(live);
			try {
				await wake(live, "woken");
				await withTimeout(settling.promise, 5_000, "The wake did not start settling");
				foreign = true;
				await live.prompt("Separate executor drive", { attribution: "agent", throwOnDrop: true });
				expect(IrcBus.global().pendingReplyDeliveries(child, parent, 0)).toHaveLength(sender === "none" ? 0 : 1);
				const unavailable = vi.spyOn(IrcBus.global(), "repliesSince").mockImplementation(() => {
					throw new Error("Remote object 1 has no method repliesSince");
				});
				settleRelease.resolve();
				await withTimeout(live.waitForIrcReplies(), 5_000, "The wake's relay was left unresolved");
				const job = manager.getJob(child)!;
				await withTimeout(
					job.promise.catch(() => undefined),
					5_000,
					"The wake job was left running",
				);
				await manager.drainDeliveries({ filter: { ownerId: parent } });
				expect(unavailable).toHaveBeenCalled();
				expect(job.status).toBe("failed");
				expect(inspectedResult(manager, job)?.error).toContain("The subagent returned no report");
				expect(inspectedResult(manager, job)?.error).toContain("could not be checked");
				expect(deliveries.join("\n")).not.toContain("queued a message during this turn");
			} finally {
				settleRelease.resolve();
				held.release();
				await live.waitForIdle();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
	);

	// A wake job goes to the conversation that asked. A parent message that named no conversation leaves the
	// asker unknown: no job is registered, so the owner's new conversation (after `/new`) gets no task result; the
	// report reaches the owner's name as one message marked as a report whose conversation could not be identified.
	// "named" is the control: the asker is the conversation that holds the name.
	it.each(["named", "unnamed"] as const)(
		"gives the wake job only to the conversation that asked, after the owner opened a new one: %s",
		async asker => {
			const manager = new AsyncJobManager({});
			const before = registerOwner();
			const { live } = rows.session({
				model: rows.sol,
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () => ({ content: ["The answer to the earlier question"] }),
			});
			monitorWake(live);
			live.yieldQueue.register<string>("parent-wake-unnamed", {
				build: ([message]) => ({
					role: "custom",
					customType: "irc:incoming",
					content: message!,
					display: false,
					details: { id: "unnamed-request", from: parent, message },
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			// The owner opens a new conversation before the wake runs.
			const after = registerOwner();
			expect(after.instanceId).not.toBe(before.instanceId);
			const delivered: string[] = [];
			manager.registerDeliverySink(
				parent,
				(_jobId, text) => {
					delivered.push(text);
				},
				{ instanceId: () => after.instanceId },
			);
			try {
				await withTimeout(
					live.yieldQueue.enqueueWithReceipt(asker === "named" ? "parent-wake" : "parent-wake-unnamed", "Report."),
					5_000,
					"The wake was not delivered",
				);
				await settleWake(live, manager);
				const job = manager.getJob(child);
				if (asker === "named") {
					expect(job?.ownerInstanceId).toBe(after.instanceId);
					expect(delivered).toHaveLength(1);
				} else {
					expect(job).toBeUndefined();
					expect(delivered).toEqual([]);
					await withTimeout(after.waitForIdle(), 5_000, "the owner did not finish");
					const marked = after.agent.state.messages.filter(message => {
						const details = message.role === "custom" ? (message.details as Record<string, unknown>) : undefined;
						return details?.wakeRelay === true && String(details.message).includes("could not be identified");
					});
					expect(marked).toHaveLength(1);
					expect(JSON.stringify(marked[0])).toContain("The answer to the earlier question");
				}
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
	);

	// An owner that holds no conversation at all (no record) gets a job bound to none (`NO_OWNER_CONVERSATION`),
	// which no message answers: an unknown instance does not match every conversation of the parent's name, and no
	// session that takes the name later takes the job as its own.
	it("does not let a message answer a wake job bound to no parent conversation", async () => {
		const { manager } = watchWakeJob();
		const { live } = rows.session({
			model: rows.sol,
			extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
			answer: () => ({ content: [], stopReason: "stop" }),
		});
		const bus = IrcBus.global();
		// Whatever the bus holds for the parent's name, sent or queued, by the wake's own run 1.
		vi.spyOn(bus, "repliesSince").mockReturnValue({ sent: [1], queued: [1] });
		monitorWake(live);
		live.yieldQueue.register<string>("parent-wake-unnamed", {
			build: ([message]) => ({
				role: "custom",
				customType: "irc:incoming",
				content: message!,
				display: false,
				details: { id: "unnamed-request", from: parent, message },
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		try {
			expect(AgentRegistry.global().get(parent)).toBeUndefined();
			await withTimeout(
				live.yieldQueue.enqueueWithReceipt("parent-wake-unnamed", "Report."),
				5_000,
				"The wake was not delivered",
			);
			await settleWake(live, manager);
			const job = manager.getJob(child)!;
			expect(job.ownerInstanceId).toBe(NO_OWNER_CONVERSATION);
			expect(job.status).toBe("failed");
			expect(inspectedResult(manager, job)?.error).toContain("The subagent returned no report");
		} finally {
			await manager.dispose({ timeoutMs: 1_000 });
		}
	});

	// The conversation a reply answers is the one its sender addressed, captured where the `agent://` write
	// resolved the name. The name changing hands between that resolution and the queue entry decides nothing, and
	// a write no record held answers nobody. "X-Y": X held the name at the write's lookup, Y after it, where A is
	// the woken conversation and B another; "A-A" is the control.
	it.each(["A-A", "A-B", "B-A", "no-holder"] as const)(
		"settles a report-less wake by the conversation its queued reply was addressed to: %s",
		async pair => {
			const { manager } = watchWakeJob();
			const held = holdQueuedMessages(manager);
			const registry = AgentRegistry.global();
			const bus = IrcBus.global();
			const woke = registerOwner();
			const other = rows.session({ model: rows.sol, answer: () => ({ content: ["Unused successor"] }) }).live;
			const bind = (session: AgentSession): void => {
				registry.register({ id: parent, displayName: parent, kind: "main", session, status: "idle" });
			};
			const missing = pair === "no-holder";
			const addressed = pair.startsWith("A") ? woke : other;
			const afterwards = pair.endsWith("A") ? woke : other;
			let messageJob: string | undefined;
			let sent = false;
			const send: AgentTool = {
				name: "send_held",
				label: "Send",
				description: "Write a reply through agent://",
				parameters: type({}),
				execute: async () => {
					// The write resolves the name here; the holder changes while its own lookup is in flight.
					if (missing) registry.unregister(parent);
					else bind(addressed);
					// The holder changes right after the write's own lookup of the name returns.
					let rebound = false;
					const lookup = registry.get.bind(registry);
					vi.spyOn(registry, "get").mockImplementation(id => {
						const ref = lookup(id);
						if (id === parent && !missing && !rebound) {
							rebound = true;
							bind(afterwards);
						}
						return ref;
					});
					const session = {
						taskDepth: 1,
						agentRegistry: registry,
						getAgentId: () => child,
						getAgentSession: () => live,
						getSessionFile: () => null,
						settings: live.settings,
						asyncJobManager: manager,
					};
					const written = await new AgentProtocolHandler().write(
						new URL(`agent://${parent}`) as never,
						"Only for the conversation this write resolved",
						{ session } as never,
					);
					sent = true;
					messageJob = written.details?.message?.jobId;
					return { content: written.content };
				},
			};
			const { live } = rows.session({
				model: rows.sol,
				tools: [send],
				extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
				answer: () =>
					!sent
						? { content: [{ type: "toolCall", name: send.name, arguments: {} }] }
						: { content: [], stopReason: "stop" },
			});
			const releaseMarks = bus.holdSentMarks(child);
			monitorWake(live);
			try {
				await wake(live, "woken");
				await live.waitForIdle();
				await withTimeout(live.waitForIrcReplies(), 5_000, "The wake's relay was left unresolved");
				const job = manager.getJob(child)!;
				await withTimeout(
					job.promise.catch(() => undefined),
					5_000,
					"The wake job was left running",
				);
				expect(job.ownerInstanceId).toBe(woke.instanceId);
				expect(messageJob).toBeTruthy();
				// The queued reply decided the job; the delivery that follows only confirms where it went.
				const message = manager.getJob(messageJob!)!;
				if (!missing) bind(addressed);
				held.release();
				await message.promise.catch(() => undefined);
				// The reply answers the woken conversation exactly when the write addressed that conversation.
				const answered = !missing && addressed === woke;
				expect({
					status: job.status,
					message: message.status,
					sent: bus.sentRunsSince(child, parent, 0, live.instanceKey, woke.instanceId),
				}).toEqual(
					answered
						? { status: "completed", message: "completed", sent: [1] }
						: { status: "failed", message: missing ? "failed" : "completed", sent: [] },
				);
				if (!answered) expect(inspectedResult(manager, job)?.error).toContain("The subagent returned no report");
			} finally {
				held.release();
				releaseMarks();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
	);

	// Both halves of the wake's answer, sent and queued, come from one read of the bus. The bus runs in another
	// thread (`test/fixtures/wake3-reply-bus.ts`), as main's bus does for a subagent worker. In "after-first-read"
	// the wake's own reply is delivered right after this thread's first read returns, and this thread blocks until
	// it has landed: one snapshot counts it as queued, while a sent read followed by a queued read sees it in
	// neither. "before" is the control: delivered before any read.
	it.each(["before", "after-first-read"] as const)(
		"counts an own reply delivered %s of the wake's answer read",
		async phase => {
			const { manager, deliveries } = watchWakeJob();
			const woke = registerOwner();
			const worker = new Worker(new URL("../fixtures/wake3-reply-bus.ts", import.meta.url).href, { type: "module" });
			const channel = new MessageChannel();
			const counter = new SharedArrayBuffer(4);
			const flag = new SharedArrayBuffer(4);
			const delivered = new Int32Array(flag);
			const ready = Promise.withResolvers<void>();
			const onReady = (event: MessageEvent): void => {
				if (event.data?.ready) {
					worker.removeEventListener("message", onReady);
					ready.resolve();
				}
			};
			worker.addEventListener("message", onReady);
			worker.postMessage({ channel: channel.port2, counter, delivered: flag }, [channel.port2]);
			const bus = IrcBus.global();
			try {
				await withTimeout(ready.promise, 6_000, "The bus worker did not start");
				const link = new RpcLink<Record<string, never>, ReplyBusApi>(
					{
						send: frame => worker.postMessage(frame),
						listen: handler => {
							const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
							worker.addEventListener("message", listener);
							return () => worker.removeEventListener("message", listener);
						},
					},
					{ name: "wake3-reply-reader", sync: { port: channel.port1, counter: new Int32Array(counter) } },
				);
				link.importClass<RemoteIrcBus, IrcBusProtocol>("bus", remote => new RemoteIrcBus(remote));
				const remote = await withTimeout(link.call("bus"), 3_000, "The bus worker did not answer");
				// Deliver the reserved reply now, and block this thread until it has landed in the other one.
				const deliverAndWait = (): void => {
					link.callSync("deliver");
					Atomics.wait(delivered, 0, 0, 3_000);
				};
				let reads = 0;
				const afterRead = (): void => {
					if (phase === "after-first-read" && reads++ === 0) deliverAndWait();
				};
				vi.spyOn(bus, "repliesSince").mockImplementation((...args) => {
					const value = remote.repliesSince(...args);
					afterRead();
					return value;
				});
				vi.spyOn(bus, "sentRunsSince").mockImplementation((...args) => {
					const value = remote.sentRunsSince(...args);
					afterRead();
					return value;
				});
				let reserved = false;
				const send: AgentTool = {
					name: "send_reserved",
					label: "Send",
					description: "Reserve a reply to the parent on the other thread's bus",
					parameters: type({}),
					execute: async () => {
						const run = Agent.executingRunOrdinal(live.agent);
						if (run === undefined) throw new Error("The reply was not sent from a run");
						link.callSync("reserve", child, parent, woke.instanceId, { sessionKey: live.instanceKey, run });
						reserved = true;
						if (phase === "before") deliverAndWait();
						return { content: [{ type: "text", text: "Queued." }] };
					},
				};
				const { live } = rows.session({
					model: rows.sol,
					tools: [send],
					extra: { agentId: child, agentKind: "sub", ownedAsyncJobManager: manager },
					answer: () =>
						!reserved
							? { content: [{ type: "toolCall", name: send.name, arguments: {} }] }
							: { content: [], stopReason: "stop" },
				});
				monitorWake(live);
				await wake(live, "woken");
				await withTimeout(settleWake(live, manager), 5_000, "The wake did not settle");
				const job = manager.getJob(child)!;
				expect(job.ownerInstanceId).toBe(woke.instanceId);
				expect(Atomics.load(delivered, 0)).toBe(1);
				expect(link.callSync("receipt")).not.toBe("failed");
				expect(job.status).toBe("completed");
				expect(deliveries.join("\n")).toContain("a message during this turn");
				expect(deliveries.join("\n")).not.toContain("no report");
			} finally {
				channel.port1.close();
				worker.terminate();
				await manager.dispose({ timeoutMs: 1_000 });
			}
		},
		16_000,
	);
});
