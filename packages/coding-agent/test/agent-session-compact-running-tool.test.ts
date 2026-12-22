import { afterEach, expect, it, vi } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SessionOptions, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const CALL_ID = "toolu_running";
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

/** Start a turn whose only tool call runs until `settle` resolves. */
async function startTool(name: string, settle: (signal?: AbortSignal) => Promise<void>, options: SessionOptions = {}) {
	const started = Promise.withResolvers<void>();
	const tool = stubTool(name, async (_id, _params, signal) => {
		started.resolve();
		await settle(signal);
		return { content: [{ type: "text", text: `${name} settled` }] };
	});
	const created = h.create({
		tools: [tool],
		toolRegistry: new Map([[name, tool]]),
		mock: {
			responses: [{ content: [{ type: "toolCall", id: CALL_ID, name, arguments: {} }] }],
			handler: { content: ["done"] },
		},
		...options,
	});
	const prompt = created.session.prompt(`run ${name}`);
	await started.promise;
	return { ...created, prompt };
}

/** A running tool that settles when the turn is aborted, like `wait` on a long job, in an on-disk session. */
async function startAbortableTool(toolName = "wait") {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => ({
			compaction: {
				summary: "compacted",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	}, sessionManager);
	const settings = { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false };
	const { session, prompt } = await startTool(
		toolName,
		signal => {
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			return aborted.promise;
		},
		{ settings, sessionManager, extensionRunner },
	);
	const sessionFile = sessionManager.getSessionFile()!;
	/** Roles of the old session file's entries carrying the running call, read back from disk. */
	const persisted = async () => {
		await prompt;
		await sessionManager.flush();
		const reopened = await SessionManager.open(sessionFile, h.dir.join("sessions"));
		return reopened.getEntries().flatMap(entry => {
			if (entry.type !== "message") return [];
			const { message } = entry;
			if (message.role === "toolResult") return message.toolCallId === CALL_ID ? ["toolResult"] : [];
			if (message.role !== "assistant") return [];
			return message.content.some(block => block.type === "toolCall" && block.id === CALL_ID) ? ["assistant"] : [];
		});
	};
	return { session, sessionManager, sessionFile, persisted };
}

it("keeps the interrupted tool's result when /compact aborts it", async () => {
	const { session, sessionManager, persisted } = await startAbortableTool();
	await session.compact();
	expect(await persisted()).toEqual(["assistant", "toolResult"]);
	expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
});

it("does not record a rewind the interrupted turn never applied", async () => {
	const { session, persisted } = await startAbortableTool("rewind");
	await session.compact();
	expect(await persisted()).toEqual(["assistant"]);
});

it("keeps the interrupted tool's result in the old session on /new and on a session switch", async () => {
	const fresh = await startAbortableTool();
	await fresh.session.newSession();
	expect(await fresh.persisted()).toEqual(["assistant", "toolResult"]);
	expect(fresh.sessionManager.getSessionFile()).not.toBe(fresh.sessionFile);

	const target = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	target.appendMessage({ role: "user", content: "other session", timestamp: Date.now() });
	await target.flush();
	const switched = await startAbortableTool();
	await switched.session.switchSession(target.getSessionFile()!);
	expect(await switched.persisted()).toEqual(["assistant", "toolResult"]);
	expect(switched.sessionManager.getSessionFile()).toBe(target.getSessionFile());
});

it("drops the frames of a call the compaction aborted and of a job that ended during it, and keeps a running job's", async () => {
	const jobs = new AsyncJobManager({});
	const job = (label: string) => {
		const done = Promise.withResolvers<string>();
		return { id: jobs.register("task", label, () => done.promise), done };
	};
	const ending = job("ENDING");
	const running = job("RUNNING");
	const frame = (toolCallId: string, jobId: string, state: "running" | "completed"): AgentEvent => ({
		type: "tool_execution_update",
		toolCallId,
		toolName: "task",
		args: {},
		partialResult: {
			content: [{ type: "text", text: `Task ${state}` }],
			details: { async: { state, jobId, type: "task" } },
		},
	});
	const live: { session?: AgentSession } = {};
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	// Inside the compaction the session is away from its agent: it sees neither the job's last frame nor the call's end.
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => {
			live.session?.agent.emitExternalEvent(frame("ending-call", ending.id, "completed"));
			ending.done.resolve("done");
			await jobs.getJob(ending.id)?.promise;
			return {
				compaction: {
					summary: "compacted",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			};
		});
	}, sessionManager);
	const started = Promise.withResolvers<void>();
	const tool = stubTool("wait", async (_id, _params, signal, onUpdate) => {
		onUpdate?.({ content: [{ type: "text", text: "waiting" }], details: {} });
		started.resolve();
		const aborted = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
		return { content: [{ type: "text", text: "wait settled" }] };
	});
	const created = h.create({
		tools: [tool],
		toolRegistry: new Map([["wait", tool]]),
		mock: {
			responses: [{ content: [{ type: "toolCall", id: CALL_ID, name: "wait", arguments: {} }] }],
			handler: { content: ["done"] },
		},
		settings: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
		sessionManager,
		extensionRunner,
		asyncJobManager: jobs,
	});
	const active = created.session;
	live.session = active;
	const prompt = active.prompt("run wait");
	try {
		await started.promise;
		const kept = () => active.activeToolExecutionUpdates().map(update => update.toolCallId);
		const unsettled = () => active.unsettledToolExecutionUpdates().map(update => update.toolCallId);
		// The loop hands a tool's progress to the session from its event stream, after the tool reported it.
		const deadline = Date.now() + 5_000;
		while (!kept().includes(CALL_ID) && Date.now() < deadline) await Bun.sleep(5);
		active.agent.emitExternalEvent(frame("ending-call", ending.id, "running"));
		active.agent.emitExternalEvent(frame("running-call", running.id, "running"));
		const before = unsettled();
		await active.compact();
		await prompt;
		expect({ before, after: unsettled(), kept: kept() }).toEqual({
			before: [CALL_ID, "ending-call", "running-call"],
			after: ["running-call"],
			kept: ["running-call"],
		});
	} finally {
		running.done.resolve("done");
		await prompt.catch(() => {});
		await jobs.dispose();
	}
});

/**
 * Regression (#18450): a tool that settles inside dispose's bounded run drain must still reach
 * session subscribers as `tool_execution_end`; one that outlives the drain must not be forwarded.
 */
async function startUncancellableTool() {
	// Ignores abort and settles only when released, like a client-bridge read.
	const release = Promise.withResolvers<void>();
	const started = await startTool("read", () => release.promise);
	started.prompt.catch(() => {});
	const forwardedEnds: string[] = [];
	started.session.subscribe(event => {
		if (event.type === "tool_execution_end") forwardedEnds.push(event.toolCallId);
	});
	return { ...started, release: () => release.resolve(), forwardedEnds };
}

it("delivers the terminal tool event when the tool settles during dispose's bounded drain", async () => {
	const { session, agent, release, forwardedEnds, prompt } = await startUncancellableTool();
	// Detaching the provider interceptor is the first step of the bounded run drain; settle the
	// tool exactly there, after every earlier teardown stage.
	const setInterceptor = agent.setProviderResponseInterceptor.bind(agent);
	vi.spyOn(agent, "setProviderResponseInterceptor").mockImplementation(interceptor => {
		setInterceptor(interceptor);
		if (interceptor === undefined && session.isDisposed) release();
	});

	await session.dispose();
	await prompt.catch(() => {});
	expect(forwardedEnds).toEqual([CALL_ID]);
});

it("does not forward a tool end that lands after dispose's drain deadline", async () => {
	const { session, agent, release, forwardedEnds, prompt } = await startUncancellableTool();

	await session.dispose({ drainTimeoutMs: 20 });
	release();
	await agent.waitForIdle();
	await prompt.catch(() => {});
	expect(forwardedEnds).toEqual([]);
});
