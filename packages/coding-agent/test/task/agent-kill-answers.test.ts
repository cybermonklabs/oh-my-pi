/**
 * `write proc://<id>/kill` of a running subagent answers within seconds, whatever the subagent is doing, and the
 * subagent runs nothing after the answer. The closing goes on behind the answer.
 */
import * as fs from "node:fs";
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { describeAgentKill, killAgent, stopAgentRun } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { handleRpcCancelSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AGENT_KILL_LABEL, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

// The bus is reset with the registry: a bus kept from an earlier test looks recipients up in that test's registry.
const workspace = useMockWorkspace("omp-agent-kill-answers-", "test/agent-kill-answers", { jobs: true, irc: true });

/** Longest a kill may take to answer. A real clock: the claim under test is how long the caller waits. */
const ANSWER_MS = 5_000;

const STUCK_TASK = "Run the stuck tool.";
const WAITING_TASK = "Spawn the inline helper and wait for it.";
const NESTED_TASK = "Nested: run the stuck tool.";
const SUBAGENT_PROMPT = "You are a subagent under test. Reply directly.";

/** The `stuck` tool: it ignores its abort signal and ends only when the test lets it. */
interface StuckTool {
	started: Promise<void>;
	/** Calls of the tool so far. */
	calls: number;
	finish(): void;
}

interface Host extends AsyncDisposable {
	readonly root: AgentSession;
	/** Model requests of subagents so far; the main session's own turns are not counted. */
	subagentRequests(): number;
	/** Model requests of the main session so far. */
	mainRequests(): number;
	readonly stuck: StuckTool;
	spawn(name: string, task: string): Promise<void>;
	/** Holds the start of every subagent session from now on (a restore among them) until `release()`. */
	holdStarts(): { reached: Promise<void>; release(): void };
	kill(id: string): Promise<{ text: string; ms: number } | "no answer">;
}

async function openHost(): Promise<Host> {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({
		handler: async (context): Promise<MockResponse> => {
			if (context.messages.at(-1)?.role === "toolResult") return { content: ["done"] };
			const transcript = JSON.stringify(context.messages);
			if (transcript.includes(NESTED_TASK) || transcript.includes(STUCK_TASK)) {
				return { content: [{ type: "toolCall", name: "stuck", arguments: {} }] };
			}
			if (transcript.includes(WAITING_TASK)) {
				return {
					content: [
						{
							type: "toolCall",
							name: "task",
							arguments: { context: "c", tasks: [{ agent: "inline", name: "Nested", task: NESTED_TASK }] },
						},
					],
				};
			}
			return { content: ["done"] };
		},
	});
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	mockDiscovery([
		{ name: "task", description: "Test task", systemPrompt: SUBAGENT_PROMPT, source: "bundled", spawns: "*" },
		{ name: "inline", description: "Inline task", systemPrompt: SUBAGENT_PROMPT, source: "bundled", blocking: true },
	]);
	const settings = quietWorkerSettings({
		"task.isolation.enabled": false,
		"todo.enabled": false,
		"launch.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const stuck: StuckTool = { started: started.promise, calls: 0, finish: () => gate.resolve() };
	let startHold: { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	const extension: PreparedExtension = {
		path: workspace.join("stuck.ts"),
		resolvedPath: workspace.join("stuck.ts"),
		error: null,
		factory: api => {
			api.registerTool({
				name: "stuck",
				label: "Stuck",
				description: "Waits until the test lets it end, whatever its abort signal says.",
				parameters: type({}),
				async execute() {
					stuck.calls++;
					started.resolve();
					await gate.promise;
					return { content: [{ type: "text", text: "the stuck tool ended" }] };
				},
			});
			api.on("session_start", async (_event, context) => {
				if (context.agent.kind !== "sub" || !startHold) return;
				startHold.reached.resolve();
				await startHold.release.promise;
			});
		},
	};
	const { session: root } = await createAgentSession({
		cwd,
		authStorage,
		model,
		modelRegistry,
		settings,
		sessionManager: SessionManager.create(cwd, workspace.join("sessions")),
		toolNames: ["task", "write"],
		preloadedPreparedExtensions: [extension],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
	});
	await initializeExtensions(root, {
		reportSendError: (_action, error) => {
			throw error;
		},
		reportRuntimeError: error => {
			throw new Error(error.error);
		},
	});
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory({ session: root, authStorage, modelRegistry, settings, enableLsp: false }),
		() => 0,
	);
	return {
		root,
		stuck,
		subagentRequests: () =>
			model.calls.filter(call => JSON.stringify(call.context.systemPrompt).includes(SUBAGENT_PROMPT)).length,
		mainRequests: () =>
			model.calls.filter(call => !JSON.stringify(call.context.systemPrompt).includes(SUBAGENT_PROMPT)).length,
		async spawn(name, task) {
			await root.getToolByName("task")!.execute("spawn", { context: "c", tasks: [{ agent: "task", name, task }] });
		},
		holdStarts() {
			const hold = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			startHold = hold;
			return { reached: hold.reached.promise, release: () => hold.release.resolve() };
		},
		async kill(id) {
			const startedAt = performance.now();
			const killing = root.getToolByName("write")!.execute("kill", { path: `proc://${id}/kill`, content: "" });
			const timer = Promise.withResolvers<"no answer">();
			const timeout = setTimeout(() => timer.resolve("no answer"), ANSWER_MS);
			try {
				const result = await Promise.race([killing, timer.promise]);
				if (result === "no answer") return result;
				const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
				return { text, ms: performance.now() - startedAt };
			} finally {
				clearTimeout(timeout);
			}
		},
		async [Symbol.asyncDispose]() {
			gate.resolve();
			startHold?.release.resolve();
			await root.dispose();
			authStorage.close();
		},
	};
}

/** Waits until the agent's job and every release of it have ended: a run that went on would have asked the model by then. */
async function closed(host: Host, id: string): Promise<void> {
	await host.root.asyncJobManager?.getJob(id)?.promise;
	await AgentLifecycleManager.global().whenReleased(id);
}

/** Longest a killed run may hold its slot after the kill answers. A real clock, as for {@link ANSWER_MS}. */
const SLOT_MS = 3_000;

/** Whether the job running agent `id` settles, which frees its slot, within {@link SLOT_MS}. */
async function slotFreed(host: Host, id: string): Promise<boolean> {
	const job = host.root.asyncJobManager?.getJob(id);
	if (!job) throw new Error(`No job ${id}`);
	const timer = Promise.withResolvers<false>();
	const timeout = setTimeout(() => timer.resolve(false), SLOT_MS);
	try {
		return await Promise.race([job.promise.then(() => true as const), timer.promise]);
	} finally {
		clearTimeout(timeout);
	}
}

/** Waits, within {@link ANSWER_MS}, until agent `id` no longer runs a turn. */
async function stopsRunning(id: string): Promise<void> {
	const until = Date.now() + ANSWER_MS;
	while (AgentRegistry.global().get(id)?.status === "running" && Date.now() < until) await Bun.sleep(10);
}

/** Waits, within {@link ANSWER_MS}, until `ready` holds. */
async function until(ready: () => boolean): Promise<void> {
	const deadline = Date.now() + ANSWER_MS;
	while (!ready() && Date.now() < deadline) await Bun.sleep(10);
}

/**
 * Waits past the window in which an idle session collects background deliveries before it starts the turn that
 * delivers them (one second), so a notice sent to the parent is among its messages by then.
 */
async function pastDeliveryWindow(): Promise<void> {
	await Bun.sleep(2_500);
}

/** Each job notice (a background job's result) that `session` received after its first `from` messages, as JSON. */
function jobNotices(session: AgentSession, from: number): string[] {
	return session.messages
		.slice(from)
		.map(message => JSON.stringify(message))
		.filter(text => /background job/i.test(text));
}

interface TranscriptMessage {
	role: string;
	content?: unknown;
	toolCallId?: string;
	isError?: boolean;
	stopReason?: string;
	errorMessage?: string;
}

/** The messages of the transcript at `file`, in order. */
function transcriptMessages(file: string): TranscriptMessage[] {
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as { type?: string; message?: TranscriptMessage })
		.flatMap(entry => (entry.type === "message" && entry.message ? [entry.message] : []));
}

/** The result that `messages` hold for the call of the `stuck` tool. */
function stuckResult(messages: readonly TranscriptMessage[]): TranscriptMessage | undefined {
	const call = messages
		.filter(message => message.role === "assistant" && Array.isArray(message.content))
		.flatMap(message => message.content as Array<{ type?: string; name?: string; id?: string }>)
		.find(block => block.type === "toolCall" && block.name === "stuck");
	if (!call) throw new Error("The transcript holds no call of the stuck tool");
	return messages.find(message => message.role === "toolResult" && message.toolCallId === call.id);
}

describe("write proc://<id>/kill of a running subagent", () => {
	// The control of the checks below: with no kill, the tool's late result does start a new model request.
	it.each([
		["a tool of the subagent", STUCK_TASK, "Worker"],
		["a helper of the subagent", WAITING_TASK, "Worker.Nested"],
	])(
		"counts the request that %s makes once the stuck tool ends, when nothing kills it",
		async (_, task, runsTool) => {
			await using host = await openHost();
			await host.spawn("Worker", task);
			await host.stuck.started;
			expect(AgentRegistry.global().get(runsTool)?.status).toBe("running");
			const before = host.subagentRequests();
			expect(before).toBeGreaterThan(0);

			host.stuck.finish();
			await closed(host, "Worker");

			expect(host.subagentRequests()).toBeGreaterThan(before);
			expect(AgentRegistry.global().get("Worker")?.status).not.toBe("aborted");
		},
		30_000,
	);

	it("answers while a tool of the subagent ignores the abort, and the subagent runs nothing after", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const before = host.subagentRequests();
		// The count sees the subagent: it asked the model at least once already.
		expect(before).toBeGreaterThan(0);
		const parent = { messages: host.root.messages.length, requests: host.mainRequests() };

		const answer = await host.kill("Worker");

		expect(answer).not.toBe("no answer");
		if (answer === "no answer") return;
		expect(answer.text).toContain("Cancelled background job Worker.");
		// The answer names the tool that still runs: until it ends it can still change files.
		expect(answer.text).toContain("tool calls of it still run: stuck {}");
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");
		expect(host.root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		// The run's slot is free while the tool still runs.
		expect(await slotFreed(host, "Worker")).toBe(true);

		host.stuck.finish();
		await closed(host, "Worker");
		await pastDeliveryWindow();
		// The stuck tool's late result starts no new model request, and the killed agent stays killed.
		expect(host.subagentRequests()).toBe(before);
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");
		// The kill's answer told the parent of the end: the job reads cancelled and tells it nothing more.
		expect(host.root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		expect(jobNotices(host.root, parent.messages)).toEqual([]);
		expect(host.mainRequests()).toBe(parent.requests);
	}, 30_000);

	it("answers while the subagent waits for a helper of its own, and neither runs after", async () => {
		await using host = await openHost();
		await host.spawn("Worker", WAITING_TASK);
		await host.stuck.started;
		const before = host.subagentRequests();
		// The count sees the subagent: it asked the model at least once already.
		expect(before).toBeGreaterThan(0);

		const answer = await host.kill("Worker");

		expect(answer).not.toBe("no answer");
		if (answer === "no answer") return;
		expect(answer.text).toContain("tool calls of it still run: task ");
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");
		// The helper of the killed subagent is `Worker.Nested`. Its stuck tool still runs at the answer, and the answer
		// names it: until it ends it can still change files.
		expect(AgentRegistry.global().get("Worker.Nested")?.status).toBe("running");
		expect(answer.text).toContain("; stuck {} (in its helper Worker.Nested).");
		expect(await slotFreed(host, "Worker")).toBe(true);

		host.stuck.finish();
		await closed(host, "Worker");
		await stopsRunning("Worker.Nested");
		// The helper's turn ends with its tool, and neither it nor the killed subagent asks the model again.
		expect(AgentRegistry.global().get("Worker.Nested")?.status).not.toBe("running");
		expect(host.subagentRequests()).toBe(before);
		expect(host.stuck.calls).toBe(1);
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");
	}, 30_000);

	it("answers while the subagent's transcript write does not end, and reports the write's failure later", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const worker = localSession(AgentRegistry.global().get("Worker")?.session);
		const store = Promise.withResolvers<void>();
		const close = worker.sessionManager.close.bind(worker.sessionManager);
		worker.sessionManager.close = async () => {
			await store.promise;
			await close();
			throw new Error("the transcript store failed");
		};
		const warn = vi.spyOn(logger, "warn");
		// The tool ends as soon as the kill aborts it: only the store write holds the close.
		host.stuck.finish();
		const before = host.subagentRequests();
		// The count sees the subagent: it asked the model at least once already.
		expect(before).toBeGreaterThan(0);

		const answer = await host.kill("Worker");

		expect(answer).not.toBe("no answer");
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");

		store.resolve();
		await closed(host, "Worker");
		expect(host.subagentRequests()).toBe(before);
		expect(warn.mock.calls.map(call => JSON.stringify(call))).toContainEqual(
			expect.stringContaining("the transcript store failed"),
		);
	}, 30_000);

	it("answers while the subagent is being restored, and the restored session never runs", async () => {
		await using host = await openHost();
		await host.spawn("Worker", "Reply.");
		await host.root.asyncJobManager?.waitForAll();
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("Worker");
		expect(AgentRegistry.global().get("Worker")?.status).toBe("parked");
		// The restore builds the session again and waits in its start, as a slow extension or transcript read does.
		const restore = host.holdStarts();
		const revival = lifecycle.ensureLive("Worker");
		revival.catch(() => {});
		await restore.reached;
		const before = host.subagentRequests();
		// The count sees the subagent: it asked the model at least once already.
		expect(before).toBeGreaterThan(0);

		const answer = await host.kill("Worker");

		expect(answer).not.toBe("no answer");
		expect(AgentRegistry.global().get("Worker")).toMatchObject({ status: "aborted", session: null });

		restore.release();
		await expect(revival).rejects.toThrow();
		await closed(host, "Worker");
		expect(host.subagentRequests()).toBe(before);
		expect(AgentRegistry.global().get("Worker")).toMatchObject({ status: "aborted", session: null });
	}, 30_000);

	it("answers while the subagent is being put away and its transcript write does not end", async () => {
		await using host = await openHost();
		await host.spawn("Worker", "Reply.");
		await host.root.asyncJobManager?.waitForAll();
		const worker = localSession(AgentRegistry.global().get("Worker")?.session);
		const store = Promise.withResolvers<void>();
		const close = worker.sessionManager.close.bind(worker.sessionManager);
		worker.sessionManager.close = async () => {
			await store.promise;
			await close();
		};
		const lifecycle = AgentLifecycleManager.global();
		const parking = lifecycle.park("Worker");
		for (let turn = 0; turn < 20 && AgentRegistry.global().get("Worker")?.status !== "parked"; turn++) {
			await Promise.resolve();
		}
		expect(AgentRegistry.global().get("Worker")?.status).toBe("parked");
		const before = host.subagentRequests();
		// The count sees the subagent: it asked the model at least once already.
		expect(before).toBeGreaterThan(0);

		const answer = await host.kill("Worker");

		expect(answer).not.toBe("no answer");
		// Nothing restarts it while it closes: a message that would revive it is refused.
		await expect(lifecycle.ensureLive("Worker")).rejects.toThrow(/shutting down after its kill/);

		store.resolve();
		await parking;
		await closed(host, "Worker");
		expect(host.subagentRequests()).toBe(before);
		expect(AgentRegistry.global().get("Worker")).toMatchObject({ status: "aborted", session: null });
	}, 30_000);
});

describe("the transcript of a killed subagent", () => {
	it("keeps the result of a tool that ends past the default 5 s drain, and the turn's stop after it", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const file = AgentRegistry.global().get("Worker")?.sessionFile;
		if (!file) throw new Error("Worker has no transcript");

		expect(await host.kill("Worker")).not.toBe("no answer");
		// Past the 5 s that a dispose waits by default for its turn to end.
		await Bun.sleep(6_000);
		host.stuck.finish();
		await closed(host, "Worker");

		const messages = transcriptMessages(file);
		expect(JSON.stringify(stuckResult(messages)?.content)).toContain("the stuck tool ended");
		expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	}, 30_000);

	it("records the call still running and the turn's stop when the process ends before the tool does", async () => {
		const register = postmortem.register;
		const processEnd = Promise.withResolvers<(reason: postmortem.Reason) => void | Promise<void>>();
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			if (!id.startsWith("agent-session-drain:")) return register(id, callback, options);
			processEnd.resolve(callback);
			return () => {};
		});
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const file = AgentRegistry.global().get("Worker")?.sessionFile;
		if (!file) throw new Error("Worker has no transcript");

		expect(await host.kill("Worker")).not.toBe("no answer");
		// The process ends (a SIGTERM) while the killed agent's tool still runs, and its cleanup reaches the closing
		// session. A close with no such hook ends at the default 5 s drain, so this waits past that.
		const ending = await Promise.race([processEnd.promise, Bun.sleep(6_000).then(() => undefined)]);
		await ending?.(postmortem.Reason.SIGTERM);
		await closed(host, "Worker");

		const messages = transcriptMessages(file);
		const result = stuckResult(messages);
		expect(result).toMatchObject({ isError: true });
		expect(JSON.stringify(result?.content)).toContain("The process ended while this tool call was still running");
		expect(messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "aborted",
			errorMessage: AGENT_KILL_LABEL,
		});
	}, 30_000);

	it("records the call still running and the turn's stop when the drain ends before the tool does", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const worker = AgentRegistry.global().get("Worker");
		const file = worker?.sessionFile;
		if (!worker?.session || !file) throw new Error("Worker has no live session or transcript");

		// The dispose a kill starts, with a drain of 0.2 s in place of its 10 minutes.
		await worker.session.dispose({ drainTimeoutMs: 200, stoppedTurnReason: AGENT_KILL_LABEL });

		const messages = transcriptMessages(file);
		const result = stuckResult(messages);
		expect(result).toMatchObject({ isError: true });
		expect(JSON.stringify(result?.content)).toContain("The session closed while this tool call was still running");
		expect(messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "aborted",
			errorMessage: AGENT_KILL_LABEL,
		});
	}, 30_000);

	it("is refused a new message while its transcript waits for the tool, with how long that may last", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		expect(await host.kill("Worker")).not.toBe("no answer");

		const sent = await host.root
			.getToolByName("write")!
			.execute("again", { path: "agent://Worker", content: "Reply." });

		expect(JSON.stringify(sent.content)).toMatch(
			/still shutting down after its kill: its transcript waits for the tool calls it still runs, for at most 9m\d+s more/,
		);
		host.stuck.finish();
		await closed(host, "Worker");
	}, 30_000);
});

describe("the parent of a killed subagent", () => {
	it("hears nothing of a kill from the tray, and the job reads cancelled", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const root = host.root;
		const parent = { messages: root.messages.length, requests: host.mainRequests() };
		const scope = { agentRegistry: AgentRegistry.global(), agentLifecycle: () => AgentLifecycleManager.global() };

		const outcome = await stopAgentRun(scope, root.asyncJobManager, "Worker", USER_INTERRUPT_LABEL, "the user");

		expect(outcome.status).toBe("cancelled");
		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		host.stuck.finish();
		await closed(host, "Worker");
		await pastDeliveryWindow();
		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		expect(jobNotices(root, parent.messages)).toEqual([]);
		expect(host.mainRequests()).toBe(parent.requests);
	}, 30_000);

	it("hears nothing of a proc kill whose caller stops waiting before the answer, and runs no turn", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const root = host.root;
		const parent = { messages: root.messages.length, requests: host.mainRequests() };
		const caller = new AbortController();

		const killing = root
			.getToolByName("write")!
			.execute("kill", { path: "proc://Worker/kill", content: "" }, caller.signal)
			.catch((error: unknown) => error);
		// The kill's first step ended the job; its answer still waits for the stopped run. The caller's turn stops
		// then, not by the user.
		await until(() => root.asyncJobManager?.getJob("Worker")?.status === "cancelled");
		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		caller.abort(new Error("the turn's tool-call deadline passed"));
		await killing;

		host.stuck.finish();
		await closed(host, "Worker");
		await pastDeliveryWindow();
		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		expect(jobNotices(root, parent.messages)).toEqual([]);
		expect(host.mainRequests()).toBe(parent.requests);
	}, 30_000);

	it("is told once that the host cancelled the subagent, by RPC cancel_subagent, and the job reads cancelled", async () => {
		await using host = await openHost();
		await host.spawn("Worker", STUCK_TASK);
		await host.stuck.started;
		const root = host.root;
		const parent = root.messages.length;
		const sessionFile = AgentRegistry.global().get("Worker")?.sessionFile;
		const roster = { getSubagents: () => [{ id: "Worker", status: "running", sessionFile }] as never };

		expect(await handleRpcCancelSubagent(roster, "Worker")).toBe(true);

		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
		host.stuck.finish();
		await closed(host, "Worker");
		await until(() => jobNotices(root, parent).length > 0);
		await pastDeliveryWindow();
		const notices = jobNotices(root, parent);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Background job Worker was cancelled by the host.");
		expect(notices[0]).not.toContain("has completed");
		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("cancelled");
	}, 30_000);

	it("sees the job of a later turn end cancelled, told once, when a proc kill reaches the agent past its own job", async () => {
		await using host = await openHost();
		await host.spawn("Worker", "Reply.");
		await host.root.asyncJobManager?.waitForAll();
		const root = host.root;
		expect(root.asyncJobManager?.getJob("Worker")?.status).toBe("completed");
		// A message wakes the idle agent: its turn runs as a job of its own, and runs the stuck tool.
		const wake = await root.getToolByName("write")!.execute("wake", { path: "agent://Worker", content: STUCK_TASK });
		expect(JSON.stringify(wake.content)).not.toContain("Failed");
		await host.stuck.started;
		const turn = root.asyncJobManager?.getRunningJobs().find(job => job.agentId === "Worker");
		if (!turn) throw new Error("The woken agent's turn runs no job");
		expect(turn.id).not.toBe("Worker");
		const parent = root.messages.length;

		expect(await host.kill("Worker")).not.toBe("no answer");

		expect(root.asyncJobManager?.getJob(turn.id)?.status).toBe("cancelled");
		host.stuck.finish();
		await closed(host, "Worker");
		await until(() => jobNotices(root, parent).length > 0);
		await pastDeliveryWindow();
		const notices = jobNotices(root, parent);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(`Background job ${turn.id} was cancelled by you.`);
		expect(notices[0]).not.toContain("has completed");
		expect(root.asyncJobManager?.getJob(turn.id)?.status).toBe("cancelled");
	}, 30_000);
});

describe("the answer of a kill", () => {
	it("still comes when the session of the killed agent can no longer be read", async () => {
		const ref = {
			id: "Gone",
			status: "running",
			session: {
				abort: async () => {},
				get agent(): never {
					throw new Error("the thread of the session is gone");
				},
			},
		};

		const close = await killAgent({ release: async () => true }, ref, AGENT_KILL_LABEL);

		expect(close).toEqual({ state: "closed", released: true, runningTools: [] });
	});

	it("names the tool calls still running when the close failed", () => {
		const close = { state: "failed" as const, error: new Error("the store refused"), runningTools: ["stuck {}"] };

		expect(describeAgentKill("Worker", close)).toBe(
			"Agent Worker could not be fully cancelled: the store refused. Tool calls of it still run: stuck {}.",
		);
	});
});
