/**
 * `write proc://<id>/kill` of a running subagent answers within seconds, whatever the subagent is doing, and the
 * subagent runs nothing after the answer. The closing goes on behind the answer.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { logger } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-agent-kill-answers-", "test/agent-kill-answers", { jobs: true });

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

		const answer = await host.kill("Worker");

		expect(answer).not.toBe("no answer");
		if (answer === "no answer") return;
		expect(answer.text).toContain("Cancelled background job Worker.");
		// The answer names the tool that still runs: until it ends it can still change files.
		expect(answer.text).toContain("tool calls of it still run: stuck {}");
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");
		expect(host.root.asyncJobManager?.getJob("Worker")?.status).not.toBe("running");
		// The run's slot is free while the tool still runs.
		expect(await slotFreed(host, "Worker")).toBe(true);

		host.stuck.finish();
		await closed(host, "Worker");
		// The stuck tool's late result starts no new model request, and the killed agent stays killed.
		expect(host.subagentRequests()).toBe(before);
		expect(AgentRegistry.global().get("Worker")?.status).toBe("aborted");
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
