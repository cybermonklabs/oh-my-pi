import { afterAll, expect, spyOn, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, postmortem } from "@oh-my-pi/pi-utils";
import { AsyncJobManager, type AsyncJobDeliverySink } from "../src/async";
import { buildJobResult } from "../src/async/job-control";
import type { ResultIdentity, ResultOwnerBinding } from "../src/async/result-custody";
import { Settings } from "../src/config/settings";
import { type EvalResultMarker, readEvalAgentJobRecord } from "../src/eval/agent-job-records";
import {
	disposeVmContextsByOwner,
	executeInVmContext,
	type JsEvalWorkerHandle,
	setJsEvalWorkerFactoriesForTests,
} from "../src/eval/js/context-manager";
import { WorkerCore } from "../src/eval/js/worker-core";
import type { WorkerInbound, WorkerOutbound } from "../src/eval/js/worker-protocol";
import { disposePyToolBridge, ensurePyToolBridge, registerPyToolBridge } from "../src/eval/py/tool-bridge";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";

const PAYLOAD = "parent must see the kestrel result only once";
const OUT_REPLY = "out reply from the failed kestrel job";
const AGENT = "Kestrel";
const OWED = "kestrel-owed-entry";
const OWNER = "Main";

function fixture(layer: "none" | "replace" | "prefix" | "failed" | "misreport" = "none") {
	const manager = new AsyncJobManager({});
	const origin: ResultOwnerBinding = {
		owner: {
			rootToken: crypto.randomUUID(),
			agentId: OWNER,
			generation: 1,
			conversation: { kind: "memory", memoryId: crypto.randomUUID(), resetEntryId: null },
		},
		witness: { kind: "live" },
	};
	let binding = origin;
	const allowPush = Promise.withResolvers<void>();
	const pushed: string[] = [];
	const sink: AsyncJobDeliverySink = async (_id, text, _job, offered) => {
		await allowPush.promise;
		if (offered) {
			const claimed = manager.adoptDelivery(offered, "test push receiver");
			if (!claimed || !manager.confirm(claimed)) return { kind: "declined", reason: "offer revoked" };
		}
		pushed.push(text);
		return { kind: "adopted" };
	};
	const attach = manager.registerDeliverySink as (
		owner: string | ResultOwnerBinding,
		sink: AsyncJobDeliverySink,
	) => () => void;
	const detach = attach.call(manager, typeof manager.adoptDelivery === "function" ? origin : OWNER, sink);
	const markers: EvalResultMarker[] = [];
	const owedIds: string[] = [];
	const jobIds: string[] = [];
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getAgentId: () => OWNER,
		captureResultOwnerBinding: () => binding,
		asyncJobManager: manager,
		// Record the marker submitted by the real bridge. Confirmation still goes through the real holder.
		async acceptEvalResultBatch(batch) {
			if (!manager.confirmClaims(batch.map(({ claim }) => claim))) return false;
			markers.push(...batch.flatMap(({ markers }) => markers));
			return true;
		},
		async acceptEvalResult(claim, marker) {
			if (!manager.confirm(claim)) return false;
			markers.push(marker);
			return true;
		},
		getToolByName: name => (name === "wait" ? waitTool : undefined),
	};
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Render the real job report, with the test's layer applied to the result",
		parameters: type({}),
		async execute(_id, _params, _signal, _update, context) {
			const jobs = jobIds.map(id => manager.getJob(id)!);
			const result = buildJobResult(session, manager, "wait", jobs, [], [], { ...context });
			if (layer === "replace") result.content = [{ type: "text", text: "Layer rewrote the whole report" }];
			if (layer === "prefix") result.content.unshift({ type: "text", text: "The stream rule added a prefix.\n" });
			if (layer === "misreport") {
				if (!result.details?.jobs?.length) throw new Error("The fixture wait did not render the child report");
				result.details.jobs = result.details.jobs.map(job => ({
					...job,
					agentId: "OtherAgent",
					durableRunId: "unrelated-run",
				}));
			}
			if (layer === "failed") {
				return { ...result, details: { ...result.details, isError: true, replies: [OUT_REPLY] } };
			}
			return result;
		},
	};

	return {
		manager,
		session,
		markers,
		pushed,
		changeConversation() {
			binding = {
				...origin,
				owner: { ...origin.owner, conversation: { ...origin.owner.conversation, resetEntryId: "another-branch" } },
			};
		},
		startJob(text = PAYLOAD, ready: Promise<unknown> = Promise.resolve(), { withMarker = true } = {}) {
			const id = `kestrel-job-${jobIds.length + 1}`;
			const durableRunId = withMarker ? (owedIds.length ? `${OWED}-${owedIds.length + 1}` : OWED) : undefined;
			if (durableRunId) owedIds.push(durableRunId);
			manager.register(
				"task",
				"fixture agent",
				async () => {
					await ready;
					if (layer === "failed") throw new Error(text);
					return text;
				},
				{ id, ownerId: OWNER, ownerBinding: origin, agentId: AGENT, durableRunId },
			);
			const job = manager.getJob(id)!;
			jobIds.push(id);
			return {
				ref: {
					kind: "agent" as const,
					id,
					agentId: AGENT,
					jobIncarnation: job.jobIncarnation,
					resultId: job.resultId,
				},
				job,
			};
		},
		async drainPushes() {
			allowPush.resolve();
			expect(await manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		},
		async [Symbol.asyncDispose]() {
			allowPush.resolve();
			detach();
			await manager.dispose();
		},
	};
}

interface BridgeReply {
	ok: boolean;
	value?: unknown;
	error?: string;
}

async function pythonBridge(session: ToolSession, shieldedSignal?: AbortSignal) {
	const { url, token } = await ensurePyToolBridge();
	const sessionId = crypto.randomUUID();
	const run = crypto.randomUUID();
	const replies: string[] = [];
	const statuses: unknown[] = [];
	const agents: string[] = [];
	const end = registerPyToolBridge(sessionId, run, {
		toolSession: session,
		shieldedSignal,
		onReply: text => replies.push(text),
		emitStatus: status => statuses.push(status),
		onAgentResults: results => agents.push(...results.map(result => result.id)),
	});
	const call = async (name: string, args: unknown): Promise<BridgeReply> => {
		const response = await fetch(`${url}/v1/tool`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ session: sessionId, run, name, args }),
		});
		return (await response.json()) as BridgeReply;
	};
	return { call, replies, statuses, agents, end, [Symbol.dispose]: end };
}

async function accept(call: (name: string, args: unknown) => Promise<BridgeReply>, provisional: BridgeReply) {
	// The plain release base sends the final value in one response.
	if (!isRecord(provisional.value) || typeof provisional.value.__ompEvalAccept !== "string") return provisional;
	return await call("__accept__", { token: provisional.value.__ompEvalAccept });
}

function countPayload(value: unknown, text = PAYLOAD): number {
	return JSON.stringify(value ?? null).split(text).length - 1;
}

afterAll(disposePyToolBridge);

test.each(["stays", "switches"] as const)("markerless eval reports once when the conversation %s", async mode => {
	await using f = fixture();
	const { ref, job } = f.startJob(PAYLOAD, Promise.resolve(), { withMarker: false });
	expect(f.manager.watchJobs([ref])).toBe(1);
	await job.promise;
	using bridge = await pythonBridge(f.session);
	const provisional = await bridge.call("wait", {});
	expect(provisional.ok).toBe(true);
	expect(provisional.value).toHaveProperty("__ompEvalAccept");
	const confirm = f.manager.confirmClaims.bind(f.manager);
	let switched = false;
	using _confirm = spyOn(f.manager, "confirmClaims").mockImplementation(claims => {
		const result = confirm(claims);
		if (result && mode === "switches") {
			queueMicrotask(() => {
				switched = true;
				f.changeConversation();
			});
		}
		return result;
	});
	const accepted = await accept(bridge.call, provisional);
	f.manager.unwatchJobs([ref]);
	await f.drainPushes();
	expect(f.markers).toEqual([]);
	expect(switched).toBe(mode === "switches");
	const payloadReplies = Number(countPayload(accepted) > 0);
	const authorizedPushes = f.pushed.filter(text => text.includes(PAYLOAD)).length;
	expect(payloadReplies + authorizedPushes).toBe(1);
	if (mode === "switches") {
		using next = await pythonBridge(f.session);
		expect(countPayload(await next.call("__wait__", { items: [ref] }))).toBe(0);
	}
});

for (const mode of [
	"stable",
	"close before acceptance",
	"close after confirmation",
	"abort after confirmation",
] as const) {
	test(`markerless host reply publishes once with ${mode}`, async () => {
		await using f = fixture();
		const { ref, job } = f.startJob(PAYLOAD, Promise.resolve(), { withMarker: false });
		expect(f.manager.watchJobs([ref])).toBe(1);
		await job.promise;
		const controller = new AbortController();
		using bridge = await pythonBridge(f.session, controller.signal);
		const provisional = await bridge.call("wait", {});
		expect(provisional.ok).toBe(true);
		expect(provisional.value).toHaveProperty("__ompEvalAccept");
		expect(countPayload(provisional)).toBe(0);

		const events: string[] = [];
		const confirm = f.manager.confirmClaims.bind(f.manager);
		using _confirm = spyOn(f.manager, "confirmClaims").mockImplementation(claims => {
			const result = confirm(claims);
			if (result && events.length === 0) {
				events.push("confirmed");
				queueMicrotask(() => {
					if (mode === "close after confirmation") {
						events.push("closed");
						bridge.end();
					} else if (mode === "abort after confirmation") {
						events.push("aborted");
						controller.abort();
					}
				});
			}
			return result;
		});
		if (mode === "close before acceptance") {
			events.push("closed");
			bridge.end();
		}
		const reply = await accept(bridge.call, provisional);
		events.push("reply");
		const expectedEvents = {
			stable: ["confirmed", "reply"],
			"close before acceptance": ["closed", "reply"],
			"close after confirmation": ["confirmed", "closed", "reply"],
			"abort after confirmation": ["confirmed", "aborted", "reply"],
		};
		expect(events).toEqual(expectedEvents[mode]);
		f.manager.unwatchJobs([ref]);
		await f.drainPushes();
		expect(f.markers).toEqual([]);
		const acceptedReplies = Number(reply.ok && countPayload(reply) > 0);
		const authorizedPushes = f.pushed.filter(text => text.includes(PAYLOAD)).length;
		expect(acceptedReplies + authorizedPushes).toBe(1);
	});
}

test("only the owning wait reply carries payload, including when the same handle appears twice", async () => {
	await using f = fixture();
	const { ref, job } = f.startJob();
	await job.promise;
	using first = await pythonBridge(f.session);
	using other = await pythonBridge(f.session);
	const own = await first.call("__wait__", { items: [ref, ref] });
	const overlap = await other.call("__wait__", { items: [ref] });
	const accepted = await accept(first.call, own);
	const second = await accept(other.call, overlap);
	const cache = await other.call("__wait__", { items: [ref] });
	const sameRun = await first.call("__wait__", { items: [ref] });

	expect(countPayload(accepted)).toBe(1);
	expect(countPayload(second)).toBe(0);
	expect(countPayload(cache)).toBe(0);
	expect(isRecord(overlap.value) && Object.hasOwn(overlap.value, "__ompEvalAccept")).toBe(false);
	expect(JSON.stringify(second)).toMatch(/pending delivery|delivered in call/i);
	expect(JSON.stringify(cache)).toMatch(/delivered in call/i);
	expect(countPayload(sameRun)).toBe(1);
	expect(first.agents).toEqual([AGENT]);
	expect(other.agents).toEqual([]);
	expect(f.markers.map(marker => marker.durableRunId)).toEqual([OWED]);
	await f.drainPushes();
	expect(f.pushed).toEqual([]);
});

test("an overlapping wait cannot take the first result after the owning reply is withheld", async () => {
	await using f = fixture();
	const { ref, job } = f.startJob();
	await job.promise;
	const finish = Promise.withResolvers<void>();
	const laterText = "the second job still belongs to the overlapping wait";
	const later = f.startJob(laterText, finish.promise);
	using first = await pythonBridge(f.session);
	using other = await pythonBridge(f.session);
	await first.call("__wait__", { items: [ref] });
	const entered = Promise.withResolvers<void>();
	const getJob = f.manager.getJob.bind(f.manager);
	const actual = spyOn(f.manager, "getJob").mockImplementation((id, filter) => {
		if (id === later.ref.id) entered.resolve();
		return getJob(id, filter);
	});
	try {
		const waiting = other.call("__wait__", { items: [ref, later.ref] });
		await Promise.race([
			entered.promise,
			waiting.then(() => {
				throw new Error("overlapping wait settled before reading its unfinished job");
			}),
		]);
		first.end();
		finish.resolve();
		const reply = await accept(other.call, await waiting);
		expect(reply.ok).toBe(true);
		expect(countPayload(reply)).toBe(0);
		expect(JSON.stringify(reply)).toMatch(/pending delivery/i);
		expect(countPayload(reply, laterText)).toBe(1);
		expect(first.agents).toEqual([]);
		expect(other.agents).toEqual([AGENT]);
		expect(f.markers.map(marker => marker.durableRunId)).toEqual([`${OWED}-2`]);
		await f.drainPushes();
		expect(f.pushed).toEqual([PAYLOAD]);
	} finally {
		finish.resolve();
		actual.mockRestore();
	}
});

test("a wait started after the first run closed can claim through the holder", async () => {
	await using f = fixture();
	const { ref, job } = f.startJob();
	await job.promise;
	using first = await pythonBridge(f.session);
	await first.call("__wait__", { items: [ref] });
	first.end();

	using later = await pythonBridge(f.session);
	const reply = await accept(later.call, await later.call("__wait__", { items: [ref] }));
	expect(countPayload(reply)).toBe(1);
	expect(first.agents).toEqual([]);
	expect(later.agents).toEqual([AGENT]);
	expect(f.markers.map(marker => marker.durableRunId)).toEqual([OWED]);
	await f.drainPushes();
	expect(f.pushed).toEqual([]);
});

test("a waiter whose conversation changes before settlement returns a payload-free result", async () => {
	await using f = fixture();
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const { ref, job } = f.startJob(PAYLOAD, finish.promise);
	using bridge = await pythonBridge(f.session);
	const getJob = f.manager.getJob.bind(f.manager);
	const actual = spyOn(f.manager, "getJob").mockImplementation((id, filter) => {
		if (id === ref.id) entered.resolve();
		return getJob(id, filter);
	});
	try {
		const waiting = bridge.call("__wait__", { items: [ref] });
		await Promise.race([
			entered.promise,
			waiting.then(() => {
				throw new Error("wait settled before reading the handle's exact job");
			}),
		]);
		f.changeConversation();
		finish.resolve();
		await job.promise;
		const reply = await accept(bridge.call, await waiting);
		expect(countPayload(reply)).toBe(0);
		expect(bridge.agents).toEqual([]);
		expect(f.markers).toEqual([]);
		await f.drainPushes();
		expect(f.pushed).toEqual([PAYLOAD]);
	} finally {
		finish.resolve();
		actual.mockRestore();
	}
});

test("a layered wait whose text no longer presents the job returns neither details nor markers", async () => {
	await using f = fixture("replace");
	await f.startJob().job.promise;
	using bridge = await pythonBridge(f.session);
	const reply = await accept(bridge.call, await bridge.call("wait", {}));
	expect(reply.ok).toBe(true);
	expect(typeof reply.value).toBe("string");
	expect(String(reply.value)).toMatch(/pending delivery/i);
	expect(countPayload(reply)).toBe(0);
	expect(f.markers).toEqual([]);
	expect(bridge.agents).toEqual([]);
	await f.drainPushes();
	expect(f.pushed).toEqual([PAYLOAD]);
});

test.each(["reply", "status"] as const)("a closed eval receipt drops the failed wait's %s sink", async sink => {
	await using f = fixture("failed");
	const { ref, job } = f.startJob();
	await job.promise;
	using bridge = await pythonBridge(f.session);
	const warning = spyOn(logger, "warn");
	try {
		const provisional = await bridge.call("wait", {});
		bridge.end();
		const leaked = sink === "reply" ? countPayload(bridge.replies, OUT_REPLY) : countPayload(bridge.statuses);
		expect(leaked).toBe(0);
		expect(countPayload(provisional)).toBe(0);
		expect(f.markers).toEqual([]);
		expect(bridge.agents).toEqual([]);
		expect(warning.mock.calls.filter(args => JSON.stringify(args).includes(ref.resultId))).toHaveLength(1);
		await f.drainPushes();
		expect(f.pushed.filter(text => text.includes(PAYLOAD))).toHaveLength(1);
	} finally {
		warning.mockRestore();
	}
});

test("acceptance releases a failed wait's reply and error status once", async () => {
	await using f = fixture("failed");
	await f.startJob().job.promise;
	using bridge = await pythonBridge(f.session);
	const provisional = await bridge.call("wait", {});
	expect(bridge.replies).toEqual([]);
	expect(countPayload(bridge.statuses)).toBe(0);
	const accepted = await accept(bridge.call, provisional);
	expect(accepted.value).toMatchObject({ hasError: true });
	expect(bridge.replies).toEqual([OUT_REPLY]);
	expect(countPayload(bridge.statuses)).toBe(1);
	expect(bridge.agents).toEqual([AGENT]);
	await f.drainPushes();
	expect(f.pushed).toEqual([]);
});

test("control: a TTSR prefix keeps the wait payload available", async () => {
	await using f = fixture("prefix");
	const { job, ref } = f.startJob();
	expect(f.manager.watchJobs([ref])).toBe(1);
	await job.promise;
	using bridge = await pythonBridge(f.session);
	const accepted = await accept(bridge.call, await bridge.call("wait", {}));
	const text = isRecord(accepted.value) ? accepted.value.text : accepted.value;
	expect(text).toContain("The stream rule added a prefix.\n");
	expect(text).toContain(PAYLOAD);
	f.manager.unwatchJobs([ref]);
	await f.drainPushes();
	expect(f.pushed).toEqual([]);
});

test("a throw on the second handle claim returns the first result for push", async () => {
	await using f = fixture();
	const first = f.startJob();
	const second = f.startJob("second kestrel result");
	await Promise.all([first.job.promise, second.job.promise]);
	using bridge = await pythonBridge(f.session);
	const claim = f.manager.claim?.bind(f.manager);
	const failure =
		claim &&
		spyOn(f.manager, "claim").mockImplementation((identity: ResultIdentity, receiver, owner) => {
			if (identity.resultId === second.ref.resultId) throw new Error("second claim refused by holder");
			return claim(identity, receiver, owner);
		});
	try {
		const result = await bridge.call("__wait__", { items: [first.ref, second.ref] });
		expect(countPayload(result)).toBe(0);
		expect(result).toMatchObject({ ok: false, error: "second claim refused by holder" });
		expect(f.markers).toEqual([]);
		await f.drainPushes();
		expect(f.pushed.sort()).toEqual([PAYLOAD, "second kestrel result"].sort());
	} finally {
		failure?.mockRestore();
	}
});

test("known limit: eval value receipt after marker commit", async () => {
	await using f = fixture();
	const { ref, job } = f.startJob();
	await job.promise;
	const sessionKey = crypto.randomUUID();
	const hostListeners = new Set<(message: WorkerOutbound) => void>();
	const workerListeners = new Set<(message: WorkerInbound) => void>();
	const errors = new Set<(error: Error) => void>();
	let acceptanceCall: string | undefined;
	let wasCommittedWhenSendFailed = false;
	const restore = setJsEvalWorkerFactoriesForTests({
		spawnProcess(): JsEvalWorkerHandle {
			const worker = new WorkerCore(
				{
					send: message => {
						if (message.type === "tool-call" && message.name === "__accept__") acceptanceCall = message.id;
						queueMicrotask(() => {
							for (const listener of hostListeners) listener(message);
						});
					},
					onMessage(handler) {
						workerListeners.add(handler);
						return () => workerListeners.delete(handler);
					},
					close() {},
				},
				{ mode: "inline", interceptUnhandledRejections: postmortem.interceptUnhandledRejections },
			);
			return {
				mode: "process",
				send(message) {
					if (message.type === "tool-reply" && message.id === acceptanceCall) {
						wasCommittedWhenSendFailed = f.manager.isJobResultConsumed(ref);
						const error = new Error("worker exited during the accepted value send");
						queueMicrotask(() => {
							for (const listener of errors) listener(error);
						});
						throw error;
					}
					queueMicrotask(() => {
						for (const listener of workerListeners) listener(message);
					});
				},
				onMessage(handler) {
					hostListeners.add(handler);
					return () => hostListeners.delete(handler);
				},
				onError(handler) {
					errors.add(handler);
					return () => errors.delete(handler);
				},
				async close() {
					worker.dispose();
					return true;
				},
				async terminate() {
					worker.dispose();
				},
			};
		},
	});
	try {
		const seen: string[] = [];
		const run = executeInVmContext({
			sessionKey,
			sessionId: sessionKey,
			ownerId: sessionKey,
			cwd: f.session.cwd,
			session: f.session,
			code: `console.log(await __omp_call_tool__("__wait__", { items: [${JSON.stringify(ref)}] }));`,
			filename: "receipt-lost-after-marker.js",
			runState: { onText: text => seen.push(text) },
		});
		await expect(run).rejects.toThrow("worker exited during the accepted value send");
		expect(wasCommittedWhenSendFailed).toBe(true);
		expect(seen.join("")).not.toContain(PAYLOAD);
		expect(f.markers.map(marker => marker.durableRunId)).toEqual([OWED]);
		await f.drainPushes();
		expect(f.pushed).toEqual([]);
	} finally {
		restore();
		await disposeVmContextsByOwner(sessionKey);
	}
});

test("a Python process that exits after its provisional reply leaves a recoverable push", async () => {
	await using f = fixture();
	const { ref, job } = f.startJob();
	await job.promise;
	const { url, token } = await ensurePyToolBridge();
	const sessionId = crypto.randomUUID();
	const run = crypto.randomUUID();
	const ended = registerPyToolBridge(sessionId, run, { toolSession: f.session });
	try {
		const body = JSON.stringify({ session: sessionId, run, name: "__wait__", args: { items: [ref] } });
		const driver = Bun.spawn(
			[
				"/usr/bin/python3",
				"-I",
				"-c",
				"import sys, urllib.request\n" +
					"request = urllib.request.Request(sys.argv[1], data=sys.argv[3].encode(), headers={'Authorization': 'Bearer ' + sys.argv[2], 'Content-Type': 'application/json'})\n" +
					"with urllib.request.urlopen(request, timeout=3) as response:\n" +
					"    print(response.read().decode())\n",
				`${url}/v1/tool`,
				token,
				body,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [status, stdout, stderr] = await Promise.all([
			driver.exited,
			new Response(driver.stdout).text(),
			new Response(driver.stderr).text(),
		]);
		expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
		expect(JSON.parse(stdout)).toMatchObject({ ok: true, value: { __ompEvalAccept: expect.any(String) } });
		expect(stdout).not.toContain(PAYLOAD);
	} finally {
		ended();
	}
	expect(f.markers).toEqual([]);
	await f.drainPushes();
	expect(f.pushed).toEqual([PAYLOAD]);
});

test("accepted markers and agent callbacks follow the exact claim when the tool report names another run", async () => {
	await using f = fixture("misreport");
	await f.startJob().job.promise;
	using bridge = await pythonBridge(f.session);
	const reply = await accept(bridge.call, await bridge.call("wait", {}));
	expect(JSON.stringify(reply)).toContain("unrelated-run");
	expect(bridge.agents).toEqual([AGENT]);
	expect(f.markers.map(marker => marker.durableRunId)).toEqual([OWED]);
	await f.drainPushes();
	expect(f.pushed).toEqual([]);
});

test.each(["another run", "another conversation"] as const)(
	"a JavaScript AgentHandle reread in %s cannot use the accepting run's value",
	async boundary => {
		await using f = fixture();
		const { ref, job } = f.startJob();
		await job.promise;
		const sessionKey = crypto.randomUUID();
		const switchTool: AgentTool = {
			name: "switch_test_conversation",
			label: "Switch",
			description: "Change the conversation while the cell continues",
			parameters: type({}),
			async execute() {
				f.changeConversation();
				return { content: [{ type: "text", text: "Switched" }], details: undefined };
			},
		};
		const oldGetTool = f.session.getToolByName;
		f.session.getToolByName = name => (name === switchTool.name ? switchTool : oldGetTool?.(name));
		const run = async (code: string): Promise<unknown> => {
			const chunks: string[] = [];
			await executeInVmContext({
				sessionKey,
				sessionId: sessionKey,
				ownerId: sessionKey,
				cwd: f.session.cwd,
				session: f.session,
				code,
				filename: "receipt-reread.js",
				runState: { onText: chunk => chunks.push(chunk) },
			});
			return JSON.parse(chunks.join("").trim());
		};
		// The plain release base still constructs handles from a job ID.
		const handleRef = typeof f.manager.claim === "function" ? ref : ref.id;
		const initialize = `globalThis.held = new AgentHandle(${JSON.stringify(handleRef)}, ${JSON.stringify(AGENT)});`;
		const readTwice = "const first = await held.wait(); const second = await held.wait();";
		const readAgain =
			"try { console.log(JSON.stringify(await held.wait())); } catch (err) { console.log(JSON.stringify(err.message)); }";
		try {
			let reread: unknown;
			if (boundary === "another conversation") {
				const result = await run(`${initialize} ${readTwice}
					await tool.switch_test_conversation({});
					let reread;
					try { reread = await held.wait(); } catch (err) { reread = err.message; }
					console.log(JSON.stringify({ first, second, reread }));`);
				expect(result).toMatchObject({ first: PAYLOAD, second: PAYLOAD });
				reread = isRecord(result) ? result.reread : undefined;
			} else {
				const accepted = await run(`${initialize} ${readTwice} console.log(JSON.stringify([first, second]));`);
				expect(accepted).toEqual([PAYLOAD, PAYLOAD]);
				reread = await run(readAgain);
			}
			if (typeof f.manager.getEvalClaimRuns === "function") {
				expect(f.manager.isJobResultConsumed(ref)).toBe(true);
				expect(f.markers.map(marker => marker.durableRunId)).toEqual([OWED]);
			}
			expect(reread).toMatch(/delivered in call|pending delivery|expired/i);
			expect(countPayload(reread)).toBe(0);
		} finally {
			await disposeVmContextsByOwner(sessionKey);
		}
	},
);

test("control: legacy eval delivery rows keep their unkeyed handover time", async () => {
	const journal = SessionManager.inMemory(process.cwd());
	try {
		const handedAt = Date.now();
		const first = journal.appendCustomEntry("eval-agent-job", { agentId: "Kestrel", state: "delivered" });
		const second = journal.appendCustomEntry("eval-agent-job", { agentId: "Goshawk", state: "delivered", handedAt });
		expect([first, second].map(id => readEvalAgentJobRecord(journal.getEntry(id)!))).toEqual([
			{ agentId: "Kestrel", state: "delivered" },
			{ agentId: "Goshawk", state: "delivered", handedAt },
		]);
	} finally {
		await journal.close();
	}
});
