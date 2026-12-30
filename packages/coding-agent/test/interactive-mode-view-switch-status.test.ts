/**
 * The status line over a change of view in a real `InteractiveMode` with two real sessions: after Esc
 * from a subagent, and on opening one, the turning sign and its start are those of the session in view.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { waitFor } from "./helpers/t-coding-agen-34";
import { useModeHarness } from "./helpers/tcodingagen19";

/** A model whose one reply waits for `answer()`; `asked` resolves once a run has sent its request. */
function heldModel() {
	const asked = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	const mock = createMockModel({
		handler: async () => {
			asked.resolve();
			await answered.promise;
			return { content: ["done"] };
		},
	});
	return { mock, asked: asked.promise, answer: answered.resolve };
}

describe("InteractiveMode status line over a change of view", () => {
	let main: ReturnType<typeof heldModel>;
	let worker: ReturnType<typeof heldModel> & { session: AgentSession };
	const settings = () => Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => main.mock.stream(...args) },
		session: () => {
			main = heldModel();
			return { settings: settings(), agentId: MAIN_AGENT_ID };
		},
	});
	afterEach(async () => {
		main.answer();
		worker.answer();
		await worker.session.dispose();
		AgentRegistry.resetGlobalForTests();
	});

	const turnStartedAt = () => h.mode.statusLine.facts().turnStartedAt;

	/** Start main's run in the initialized mode beside a registered idle worker; both models hold their replies. */
	async function runMain(): Promise<{ run: Promise<unknown> }> {
		const held = heldModel();
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				streamFn: (...args) => held.mock.stream(...args),
				initialState: { model: h.model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.inMemory(),
			settings: settings(),
			modelRegistry: h.modelRegistry,
			agentId: "Worker",
		});
		worker = { ...held, session };
		AgentRegistry.global().register({
			id: "Worker",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session,
			status: "running",
		});
		await h.mode.init({ suppressWelcomeIntro: true });
		const run = h.session.prompt("work");
		await main.asked;
		await waitFor(() => turnStartedAt() !== undefined);
		return { run };
	}

	it("is idle after the return to a main session whose run ended behind a subagent's view", async () => {
		const { run } = await runMain();
		await h.mode.focusAgentSession("Worker");
		expect(turnStartedAt()).toBeUndefined();

		main.answer();
		await run;
		await h.session.waitForIdle();
		await h.mode.unfocusSession();
		expect(h.mode.focusedAgentId).toBeUndefined();
		expect(turnStartedAt()).toBeUndefined();
	});

	it("shows main's next run when the run before it ended and the next began while the view was coming back", async () => {
		const { run } = await runMain();
		await h.mode.focusAgentSession("Worker");
		// The view is back on main's events, but has not read main's state yet.
		const settled = Promise.withResolvers<void>();
		const settle = vi.spyOn(h.session, "settleInFlightMessagePersistence").mockReturnValueOnce(settled.promise);
		const back = h.mode.unfocusSession();
		await waitFor(() => settle.mock.calls.length > 0);
		main.answer();
		await run;
		main = heldModel();
		const next = h.session.prompt("more");
		await main.asked;
		settled.resolve();
		await back;

		expect(h.session.runStartedAt).toBeDefined();
		expect(turnStartedAt()).toBe(h.session.runStartedAt);
		main.answer();
		await next;
		await h.session.waitForIdle();
		expect(turnStartedAt()).toBeUndefined();
	});

	it("shows each running session's own start, and idle once the viewed run ends", async () => {
		await runMain();
		const mainStart = turnStartedAt();
		const work = worker.session.prompt("dig");
		await worker.asked;
		const workerStart = worker.session.runStartedAt;
		expect(workerStart).toBeDefined();
		// A start taken when the view opens would now differ from the run's own.
		await waitFor(() => Date.now() > workerStart!);

		await h.mode.focusAgentSession("Worker");
		expect(turnStartedAt()).toBe(workerStart);
		await h.mode.unfocusSession();
		expect(turnStartedAt()).toBe(mainStart);

		await h.mode.focusAgentSession("Worker");
		worker.answer();
		await work;
		await worker.session.waitForIdle();
		expect(turnStartedAt()).toBeUndefined();
	});
});
