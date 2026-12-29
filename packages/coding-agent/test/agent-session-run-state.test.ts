import { afterEach, expect, it, vi } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

/**
 * Run state drives the agent registry (Agent Hub status, `wait`). A streaming edit
 * abort schedules its recovery run before the aborted run's `agent_end` maintenance
 * settles; that late settle must not report the recovery run idle.
 */
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

it("reports the streaming-edit recovery run as running, not idle", async () => {
	const reports: { state: string; streaming: boolean }[] = [];
	let atFirstSettle: { lastReport: string | undefined; streaming: boolean } | undefined;
	let providerCalls = 0;
	const gate = Promise.withResolvers<void>();
	h.defer(() => gate.resolve());
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const extensionRunner = await h.extensions(pi => {
		pi.on("agent_end", () => {
			if (atFirstSettle) return;
			atFirstSettle = { lastReport: reports.at(-1)?.state, streaming: session.agent.state.isStreaming };
			gate.resolve();
		});
	}, sessionManager);
	const { session } = h.create({
		mock: {
			provider: "anthropic",
			// The abort lands before the aborted run reaches the provider, so the recovery run makes
			// the only call; holding it keeps the recovery run streaming until the aborted run settled.
			handler: async (_context, options) => {
				providerCalls++;
				const aborted = Promise.withResolvers<void>();
				options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([gate.promise, aborted.promise]);
				return { content: ["recovered"] };
			},
		},
		settings: { "compaction.enabled": false, "edit.streamingAbort": true },
		sessionManager,
		extensionRunner,
	});
	h.defer(session.subscribeRunState(state => reports.push({ state, streaming: session.agent.state.isStreaming })));
	let aborted = false;
	h.defer(
		session.agent.subscribe(event => {
			if (event.type !== "agent_start" || aborted) return;
			aborted = true;
			// A failed final edit preview aborts the run and schedules a recovery continue.
			session.agent.emitExternalEvent({
				type: "tool_stream_update",
				toolCallId: "call-edit",
				toolName: "edit",
				update: { streaming: false, files: [{ path: "a.ts", error: "anchor mismatch" }] },
			});
		}),
	);

	await session.prompt("Edit the file.");
	await session.waitForIdle();

	expect(providerCalls).toBe(1);
	// The aborted run settled while the recovery run was still streaming.
	expect(atFirstSettle).toEqual({ lastReport: "running", streaming: true });
	expect(reports.filter(report => report.state === "idle" && report.streaming)).toEqual([]);
	expect(reports.at(-1)).toEqual({ state: "idle", streaming: false });
});

/**
 * Dispose abandons the open run, and the turn it aborts can settle only later, inside dispose's drain of
 * that turn. That settle must not open a run again: nothing ends a disposed session's run, so a host that
 * waits for the run to end (the task executor) would wait on it forever.
 */
it("keeps the run closed once dispose abandoned it, though the aborted turn settles during the dispose", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	// Ignores the abort, so the turn the dispose aborts settles only once released.
	const tool = stubTool("read", async () => {
		started.resolve();
		await release.promise;
		return { content: [{ type: "text", text: "read settled" }] };
	});
	const { session, agent } = h.create({
		tools: [tool],
		toolRegistry: new Map([["read", tool]]),
		mock: {
			responses: [{ content: [{ type: "toolCall", id: "toolu_held", name: "read", arguments: {} }] }],
			handler: { content: ["done"] },
		},
	});
	const states: string[] = [];
	h.defer(session.subscribeRunState(state => states.push(state)));
	// Dispose detaches the provider interceptor right before it drains the aborted turn, after its last step that
	// closes an open run (ending the session's own jobs): the turn released there settles after that step.
	const setInterceptor = agent.setProviderResponseInterceptor.bind(agent);
	vi.spyOn(agent, "setProviderResponseInterceptor").mockImplementation(interceptor => {
		setInterceptor(interceptor);
		if (interceptor === undefined && session.isDisposed) release.resolve();
	});
	const prompt = session.prompt("Read the file.");
	await started.promise;

	await session.dispose();
	await prompt.catch(() => {});

	expect(session.isRunActive).toBe(false);
	expect(states).toEqual(["running", "idle"]);
});
