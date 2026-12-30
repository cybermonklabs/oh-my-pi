import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
// The session initializes the worker service dependencies in the app's load order.
import { AgentSession } from "../src/session/agent-session";
import { AsyncJobManager, type AsyncJobManagerApi } from "../src/async/job-manager";
import type { ClaimedResult, ClaimToken, ResultIdentity, ResultOwnerBinding } from "../src/async/result-custody";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { EVAL_AGENT_JOB_CUSTOM_TYPE } from "../src/eval/agent-job-records";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import type { ThreadId } from "../src/thread/identity";
import type { MainThreadLink, WorkerThreadLink } from "../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../src/thread/rpc";
import type { WorkerPeer } from "../src/thread/services";
import { asyncJobsThreadService } from "../src/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "../src/thread/services/async-jobs-remote";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { commitOffer, currentResult, resultOwner } from "./helpers/async-result-owner";

// Both ends run the real codec and dispatch. Deliver request frames directly here so the sync caller
// can exercise the main handler in the same process. The reply still crosses the real reply port.
async function connectWorker(manager: AsyncJobManager, threadId: ThreadId) {
	const replies = new MessageChannel();
	const counter = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	const ended = Promise.withResolvers<void>();
	let mainReceive: ((frame: RpcFrame) => void) | undefined;
	let workerReceive: ((frame: RpcFrame) => void) | undefined;
	const main: MainThreadLink = new RpcLink(
		{
			send: frame => workerReceive?.(structuredClone(frame)),
			listen: receive => {
				mainReceive = receive;
				return () => {
					mainReceive = undefined;
				};
			},
		},
		{ name: "main", syncReplies: { port: replies.port1, counter } },
	);
	const worker: WorkerThreadLink = new RpcLink(
		{
			send: frame => mainReceive?.(structuredClone(frame)),
			listen: receive => {
				workerReceive = receive;
				return () => {
					workerReceive = undefined;
				};
			},
		},
		{ name: threadId, sync: { port: replies.port2, counter } },
	);
	const peer: WorkerPeer = { threadId, link: main, ended: ended.promise };
	let closed = false;
	function closeLink(): void {
		if (closed) return;
		closed = true;
		main.close();
		worker.close();
		asyncJobsThreadService.onWorkerExit?.(peer, "connection lost");
		replies.port1.close();
		replies.port2.close();
	}
	async function endThread(): Promise<void> {
		closeLink();
		ended.resolve();
		await ended.promise;
	}
	try {
		asyncJobsThreadService.installMain?.(peer);
		asyncJobsThreadService.installWorker?.(worker);
		let imported: unknown;
		worker.handle("boot", globals => {
			imported = globals.manager;
		});
		await main.call("boot", { manager });
		if (!(imported instanceof RemoteAsyncJobManager)) throw new Error("Missing worker manager after boot");
		return { remote: imported, closeLink, endThread, [Symbol.asyncDispose]: endThread };
	} catch (error) {
		await endThread();
		throw error;
	}
}

function claimResult(manager: AsyncJobManagerApi, job: ResultIdentity, binding: ResultOwnerBinding): ClaimedResult {
	const claim = manager.claim(job, "foreground receiver", binding.owner);
	if (!claim) throw new Error("The foreground receiver could not claim its completed job");
	return claim;
}

// Plain-release exemption per step 5. The parent has no exact receipt to inspect.
// The repair-head controls are v19-release-on-link-close and detach-revokes-worker-claim.
test("closing the link keeps the exact worker attempt until thread exit and releases it once", async () => {
	const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
	try {
		await using worker = await connectWorker(manager, "w90101");
		const binding = resultOwner("LinkOwner");
		worker.remote.registerDeliverySink(binding, () => ({ kind: "declined", reason: "unexpected worker push" }));
		const result = currentResult(
			manager,
			manager.publishCompleted("task", "worker result", { text: "held result" }, { ownerBinding: binding }),
		);
		const { token, payload } = claimResult(worker.remote, result, binding);
		expect(payload.text).toBe("held result");
		worker.closeLink();
		expect(manager.getResultCustodyState(result)).toEqual({ kind: "adopted", claim: token });

		const pushes: string[] = [];
		manager.registerDeliverySink(binding, (_id, text, _job, receipt) => {
			pushes.push(text);
			return commitOffer(manager, receipt);
		});
		await scheduler.yield();
		expect(pushes).toEqual([]);
		await worker.endThread();
		expect(manager.isCurrentClaim(token)).toBe(false);
		await manager.drainDeliveries({ filter: { identity: result } });
		expect(pushes).toEqual(["held result"]);
		expect(manager.getResultCustodyState(result)).toEqual({ kind: "ended", reason: "delivered" });
	} finally {
		await manager.dispose({ timeoutMs: 0 });
	}
});

// Plain-release exemption per step 5. This tests the evidence that the plain release cannot store.
test("a submitted worker attempt and its marker survive link closure and thread exit", async () => {
	const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
	const markerEntryId = "worker-marker";
	let token: ClaimToken | undefined;
	try {
		await using worker = await connectWorker(manager, "w90102");
		const binding = resultOwner("MarkerOwner");
		worker.remote.registerDeliverySink(binding, () => ({ kind: "declined", reason: "unexpected worker push" }));
		const result = currentResult(
			manager,
			manager.publishCompleted("task", "submitted result", { text: "submitted text" }, { ownerBinding: binding }),
		);
		token = claimResult(worker.remote, result, binding).token;
		expect(worker.remote.markClaimsSubmitted([token], markerEntryId)).toBe(true);
		worker.closeLink();
		expect(manager.getResultCustodyState(result)).toEqual({ kind: "adopted", claim: token, markerEntryId });
		await worker.endThread();
		expect(manager.getResultCustodyState(result)).toEqual({ kind: "adopted", claim: token, markerEntryId });
	} finally {
		if (token) manager.abandon(token, markerEntryId);
		await manager.dispose({ timeoutMs: 0 });
	}
});

// Plain-release exemption per step 5. The hold-on-live-replacement mutant is the red control.
test("a live replacement can publish once and the old worker's later acceptance fails", async () => {
	const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
	try {
		await using oldWorker = await connectWorker(manager, "w90103");
		await using replacement = await connectWorker(manager, "w90104");
		const binding = resultOwner("LiveOwner");
		const pushes: string[] = [];
		const observePush = (_id: string, text: string) => {
			pushes.push(text);
			return { kind: "declined", reason: "unexpected worker push" } as const;
		};
		oldWorker.remote.registerDeliverySink(binding, observePush);
		const result = currentResult(
			manager,
			manager.publishCompleted("task", "replacement result", { text: "one publication" }, { ownerBinding: binding }),
		);
		const oldClaim = claimResult(oldWorker.remote, result, binding);
		replacement.remote.registerDeliverySink(binding, observePush);
		const newClaim = claimResult(replacement.remote, result, binding);
		expect(newClaim.token.attemptId).not.toBe(oldClaim.token.attemptId);
		expect(newClaim.token.attachmentId).not.toBe(oldClaim.token.attachmentId);
		const publications: string[] = [];
		const publish = (remote: AsyncJobManagerApi, claim: ClaimedResult) => {
			if (remote.confirmClaims([claim.token])) publications.push(claim.payload.text);
		};
		publish(replacement.remote, newClaim);
		publish(oldWorker.remote, oldClaim);
		expect(publications).toEqual(["one publication"]);
		expect(manager.getResultCustodyState(result)).toEqual({ kind: "ended", reason: "delivered" });
		await scheduler.yield();
		expect(pushes).toEqual([]);
	} finally {
		await manager.dispose({ timeoutMs: 0 });
	}
});

test("a worker can prove an older launch entry only when a held result needs it", async () => {
	const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
	try {
		await using worker = await connectWorker(manager, "w90105");
		const launch: ResultOwnerBinding = {
			owner: {
				rootToken: "worker-root",
				generation: 1,
				agentId: "WorkerOwner",
				conversation: {
					kind: "persistent",
					journalPath: "/fixture/worker.jsonl",
					sessionId: "worker-journal",
					resetEntryId: null,
				},
			},
			witness: { kind: "entry", entryId: "earlier-launch" },
		};
		const pushes: string[] = [];
		let reads = 0;
		worker.remote.registerDeliverySink(
			{ owner: launch.owner, witness: { kind: "entry", entryId: "resident-tail" } },
			(_id, text, _job, receipt) => {
				pushes.push(text);
				return commitOffer(worker.remote, receipt);
			},
			{ header: true, entryIds: ["resident-tail"] },
			async () => {
				reads++;
				return { header: true, entryIds: ["earlier-launch", "resident-tail"] };
			},
		);
		await scheduler.yield();
		expect(reads).toBe(0);
		const result = currentResult(
			manager,
			manager.publishCompleted(
				"task",
				"a prior worker job",
				{ text: "the earlier worker result" },
				{ ownerBinding: launch },
			),
		);
		// A held result is outside drainDeliveries until its proof callback finishes.
		await scheduler.yield();
		await manager.drainDeliveries({ timeoutMs: 500, filter: { identity: result } });
		expect(pushes).toEqual(["the earlier worker result"]);
		expect(reads).toBe(1);
		expect(manager.getResultCustodyState(result)).toEqual({ kind: "ended", reason: "delivered" });
	} finally {
		await manager.dispose({ timeoutMs: 0 });
	}
});

async function openSession(manager: AsyncJobManager, store: SessionManager) {
	const auth = createInMemoryAuthStorage();
	const mock = createMockModel({ handler: () => ({ content: ["Recorded"] }) });
	const agent = new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [] },
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: store,
		modelRegistry: new ModelRegistry(auth),
		settings: Settings.isolated(),
		agentId: "Main",
		asyncJobManager: manager,
	});
	return {
		agent,
		session,
		mock,
		async [Symbol.asyncDispose]() {
			try {
				await session.dispose();
			} finally {
				auth.close();
			}
		},
	};
}

// Plain-release exemption per step 5. The base cannot issue a claim for a main-thread attachment.
test("a main-thread session switch revokes the outgoing attempt", async () => {
	const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
	try {
		await using fixture = await openSession(manager, SessionManager.inMemory());
		const { session } = fixture;
		const previous = session.captureResultOwnerBinding();
		if (!previous) throw new Error("No outgoing session binding");
		const job = currentResult(
			manager,
			manager.publishCompleted(
				"task",
				"prior session result",
				{ text: "prior conversation" },
				{ ownerBinding: previous },
			),
		);
		const { token } = claimResult(manager, job, previous);
		expect(manager.isCurrentClaim(token)).toBe(true);
		expect(await session.newSession()).toBe(true);
		expect(session.captureResultOwnerBinding()?.owner.conversation).not.toEqual(previous.owner.conversation);
		expect(manager.isCurrentClaim(token)).toBe(false);
		expect(manager.confirmClaims([token])).toBe(false);
	} finally {
		await manager.dispose({ timeoutMs: 0 });
	}
});

// Plain-release exemption per the Leases section. The base has no post-close reconcile.
// The repair-head control is reconcile-throws-on-removed-journal.
test.each(["missing journal", "read throws"] as const)(
	"post-close reconciliation preserves the exact marker when %s",
	async mode => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-receipt-journal-"));
		const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
		const release = Promise.withResolvers<void>();
		let token: ClaimToken | undefined;
		let markerEntryId: string | undefined;
		const warn = vi.spyOn(logger, "warn");
		try {
			const store = SessionManager.create(directory, directory);
			await using fixture = await openSession(manager, store);
			store.appendMessage({ role: "user", content: "Start the temporary session", timestamp: 1 });
			await store.ensureOnDisk();
			const child = "temp-child";
			const durableRunId = store.appendCustomEntry(EVAL_AGENT_JOB_CUSTOM_TYPE, { agentId: child, state: "owed" });
			await store.flush();
			const binding = fixture.session.captureResultOwnerBinding();
			const journalPath = store.getSessionFile();
			if (!binding || !journalPath) throw new Error("No persistent owner journal");
			const proof = store.getResultJournalEvidence();
			const result = currentResult(
				manager,
				manager.publishCompleted(
					"task",
					"temporary child",
					{ text: "child result" },
					{ ownerBinding: binding, agentId: child, durableRunId },
				),
			);
			token = claimResult(manager, result, binding).token;
			// Simulate loss of the acceptance after the real transaction stages its durable marker.
			const confirm = vi.spyOn(manager, "confirmClaims").mockReturnValueOnce(false);
			try {
				expect(
					await fixture.session.acceptEvalResult(token, { agentId: child, durableRunId, handedAt: Date.now() }),
				).toBe(false);
			} finally {
				confirm.mockRestore();
			}
			const [pending] = manager.getPendingResultMarkers(binding.owner);
			if (!pending) throw new Error("The attempt was never submitted");
			markerEntryId = pending.markerEntryId;
			expect(pending.claim).toEqual(token);
			expect(await Bun.file(journalPath).exists()).toBe(true);
			// Defer the first writer-fence check to the held transcript's release, then use the real fence.
			const fence = vi.spyOn(store, "resultWriterFenced").mockResolvedValueOnce(false);
			const held = vi.spyOn(store, "whenHeldTranscriptReleased").mockReturnValue(release.promise);
			try {
				await fixture.session.dispose();
			} finally {
				fence.mockRestore();
				held.mockRestore();
			}
			const pushes: string[] = [];
			manager.registerDeliverySink(
				binding,
				(_id, text, _job, receipt) => {
					pushes.push(text);
					return commitOffer(manager, receipt);
				},
				proof,
			);
			await fs.rm(directory, { recursive: true });
			expect(await Bun.file(journalPath).exists()).toBe(false);
			const started = Promise.withResolvers<void>();
			const inspect = store.inspectResultJournal.bind(store);
			const read = vi.spyOn(store, "inspectResultJournal").mockImplementation((file, marker) => {
				started.resolve();
				if (mode === "read throws") return Promise.reject(new Error("Reader could not open the removed journal"));
				return inspect(file, marker);
			});
			try {
				release.resolve();
				await started.promise;
				expect(read.mock.calls).toEqual([[journalPath, markerEntryId]]);
				const completion = read.mock.results[0];
				if (completion?.type !== "return") throw new Error("Journal read did not return its result");
				if (mode === "missing journal") {
					await expect(completion.value).resolves.toBeUndefined();
				} else {
					await expect(completion.value).rejects.toThrow();
				}
				await scheduler.yield();
				expect(manager.getResultCustodyState(result)).toEqual({ kind: "adopted", claim: token, markerEntryId });
				const warnings = warn.mock.calls.filter(
					([, details]) =>
						details?.resultId === result.resultId ||
						(Array.isArray(details?.resultIds) && details.resultIds.includes(result.resultId)),
				);
				expect(warnings.map(([, details]) => details)).toEqual([
					expect.objectContaining({ resultId: result.resultId, markerEntryId, journalPath }),
				]);
				expect(pushes).toEqual([]);
			} finally {
				read.mockRestore();
			}
		} finally {
			warn.mockRestore();
			release.resolve();
			if (token && markerEntryId) manager.abandon(token, markerEntryId);
			await manager.dispose({ timeoutMs: 0 });
			await fs.rm(directory, { recursive: true, force: true });
		}
	},
);

test("run end releases its unexposed attempt and keeps other exact attempts", async () => {
	const manager = new AsyncJobManager({ resultScope: "worker-warm-up" });
	const binding = resultOwner("FinishingRun");
	const pushes: string[] = [];
	manager.registerDeliverySink(binding, (_id, text, _job, receipt) => {
		pushes.push(text);
		return commitOffer(manager, receipt);
	});
	const pending = currentResult(
		manager,
		manager.publishCompleted("task", "unexposed result", { text: "recover me" }, { ownerBinding: binding }),
	);
	const other = currentResult(
		manager,
		manager.publishCompleted("task", "unrelated result", { text: "another receiver" }, { ownerBinding: binding }),
	);
	const submitted = currentResult(
		manager,
		manager.publishCompleted("task", "submitted result", { text: "awaiting journal" }, { ownerBinding: binding }),
	);
	const otherToken = claimResult(manager, other, binding).token;
	const markerEntryId = "surviving-run-marker";
	let unexposedToken: ClaimToken | undefined;
	let submittedToken: ClaimToken | undefined;
	let dispatcherDiscard: { mockRestore(): void } | undefined;
	const warn = vi.spyOn(logger, "warn");
	try {
		expect(manager.watchJobs([pending, submitted])).toBe(2);
		const tool: AgentTool = {
			name: "leave_unexposed",
			label: "Leave unexposed",
			description: "Take a result without exposing it in the tool reply",
			parameters: type({}),
			execute: async (_id, _params, _signal, _onUpdate, context) => {
				const { token } = claimResult(manager, pending, binding);
				const submittedClaim = claimResult(manager, submitted, binding).token;
				unexposedToken = token;
				submittedToken = submittedClaim;
				if (!manager.markClaimsSubmitted([submittedClaim], markerEntryId)) {
					throw new Error("Could not stage the submitted control");
				}
				const receipt = context?.toolCallReceipt;
				if (receipt) {
					// Simulate missing per-call settlement. Only the enclosing run can recover this attempt.
					dispatcherDiscard = vi.spyOn(receipt, "discard").mockResolvedValue(undefined);
					for (const claim of [token, submittedClaim]) {
						if (
							!receipt.register({
								resultId: claim.resultId,
								jobId: claim === token ? pending.id : submitted.id,
								token: claim,
								abandon: () => manager.abandon(claim),
								confirm: () => false,
							})
						)
							throw new Error("The fixture receipt did not accept a claim");
					}
				}
				return { content: [{ type: "text", text: "The tool did not expose a result" }] };
			},
		};
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", name: tool.name, arguments: {} }] }, { content: ["Finished"] }],
		});
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: mock.stream,
		});
		await agent.prompt("Run the tool");
		if (!unexposedToken || !submittedToken) throw new Error("The tool did not acquire both attempts");
		const modelMessages = mock.calls.flatMap(call => call.context.messages);
		expect(JSON.stringify(modelMessages)).not.toContain("recover me");
		expect(manager.isCurrentClaim(otherToken)).toBe(true);
		expect(manager.getResultCustodyState(submitted)).toEqual({
			kind: "adopted",
			claim: submittedToken,
			markerEntryId,
		});
		expect(manager.getResultCustodyState(pending)).toEqual({ kind: "scheduled" });
		expect(warn.mock.calls.filter(([, details]) => details?.resultId === pending.resultId)).toHaveLength(1);
		expect(pushes).toEqual([]);

		manager.unwatchJobs([pending]);
		await manager.drainDeliveries({ filter: { identity: pending } });
		expect(pushes).toEqual(["recover me"]);
	} finally {
		dispatcherDiscard?.mockRestore();
		warn.mockRestore();
		if (submittedToken) manager.abandon(submittedToken, markerEntryId);
		await manager.dispose({ timeoutMs: 0 });
	}
});
