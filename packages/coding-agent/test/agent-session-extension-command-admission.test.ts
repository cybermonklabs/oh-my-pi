/**
 * A prompt routed to a registered extension command is admitted (fires
 * `onPromptAdmitted`) once the command resolves, before its handler runs, so an
 * RPC `prompt` ack never waits out the handler's full duration. A run that ends while the handler still works ends then.
 */
import { expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { type SessionOptions, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

it("fires onPromptAdmitted once the command is routed, before its handler runs", async () => {
	const order: string[] = [];
	const handlerEntered = Promise.withResolvers<void>();
	const releaseHandler = Promise.withResolvers<void>();
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await h.extensions(pi => {
		pi.registerCommand("slow", {
			handler: async () => {
				order.push("handler-entered");
				handlerEntered.resolve();
				await releaseHandler.promise;
				order.push("handler-done");
			},
		});
	}, sessionManager);
	const { session } = h.create({ mock: { responses: [] }, sessionManager, extensionRunner });

	const promptPromise = session.prompt("/slow", { onPromptAdmitted: () => order.push("admitted") });

	await withTimeout(handlerEntered.promise, 2_000, "Extension command handler never started");
	expect(order).toEqual(["admitted", "handler-entered"]);
	releaseHandler.resolve();
	expect(await promptPromise).toBe(false);
	expect(order).toEqual(["admitted", "handler-entered", "handler-done"]);
});

/**
 * Starts `/slow` with `body` as its handler and waits until it runs. `runEvents` lists the pauses and ends of the
 * session's runs. The handler of each case still runs while the case reads them, and ends with the test.
 */
async function besideCommand(
	body: (session: AgentSession, untilTestEnds: Promise<void>) => Promise<void>,
	config: SessionOptions = {},
) {
	const entered = Promise.withResolvers<void>();
	const testEnds = Promise.withResolvers<void>();
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await h.extensions(pi => {
		pi.registerCommand("slow", {
			handler: async () => {
				entered.resolve();
				await body(session, testEnds.promise);
			},
		});
	}, sessionManager);
	const { session } = h.create({
		mock: { responses: [{ content: ["first"] }, { content: ["second"] }] },
		sessionManager,
		extensionRunner,
		...config,
	});
	const runEvents: string[] = [];
	session.subscribe(event => {
		if (event.type === "agent_pause") runEvents.push("pause");
		if (event.type === "agent_end") runEvents.push("end");
	});
	const command = session.prompt("/slow");
	h.defer(async () => {
		testEnds.resolve();
		await command;
	});
	await withTimeout(entered.promise, 2_000, "Extension command handler never started");
	const runEnd = () => withTimeout(session.waitForRunEnd(), 2_000, "The run stayed open while the command still ran");
	return { session, runEvents, runEnd, command, endCommand: () => testEnds.resolve() };
}

it("ends a prompt's run while an extension command sent before it still runs", async () => {
	const { session, runEvents, runEnd, command, endCommand } = await besideCommand((_session, ends) => ends);
	await session.prompt("hello");
	await runEnd();
	expect(runEvents).toEqual(["end"]);
	expect(session.isRunActive).toBe(false);
	expect(session.hasAdmittedSubmission).toBe(true);

	endCommand();
	expect(await command).toBe(false);
	expect(runEvents).toEqual(["end"]);
});

it.each([undefined, "steer", "followUp"] as const)(
	"ends a run of its own for a turn that a running extension command starts (deliverAs: %p)",
	async deliverAs => {
		const start = Promise.withResolvers<void>();
		const { session, runEvents, runEnd } = await besideCommand(async (session, ends) => {
			await start.promise;
			await session.sendUserMessage("one more", { deliverAs });
			await ends;
		});
		await session.prompt("hello");
		await runEnd();
		expect(session.getLastAssistantText()).toBe("first");

		const opened = Promise.withResolvers<void>();
		session.subscribeRunState(state => {
			if (state === "running") opened.resolve();
		});
		start.resolve();
		await withTimeout(opened.promise, 2_000, "The command's send started no run");
		await runEnd();
		expect(session.getLastAssistantText()).toBe("second");
		expect(runEvents).toEqual(["end", "end"]);
	},
);

it("keeps a run open for a message that a running extension command has already sent", async () => {
	const answering = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const loading = Promise.withResolvers<void>();
	const loaded = Promise.withResolvers<void>();
	const { session, runEvents, runEnd } = await besideCommand(
		async (session, ends) => {
			await answering.promise;
			// The send is admitted, and waits until the late extensions are there.
			session.setDeferredExtensionLoader(() => {
				loading.resolve();
				return loaded.promise;
			});
			await session.sendUserMessage("one more");
			await ends;
		},
		{
			mock: {
				handler: async ({ messages }) => {
					if (messages.length > 1) return { content: ["second"] };
					answering.resolve();
					await answer.promise;
					return { content: ["first"] };
				},
			},
		},
	);
	const prompt = session.prompt("hello");
	await withTimeout(loading.promise, 2_000, "The command sent nothing");
	answer.resolve();
	await prompt;
	await session.waitForIdle();
	expect(session.getLastAssistantText()).toBe("first");
	expect(session.isRunActive).toBe(true);
	expect(runEvents).toEqual([]);

	loaded.resolve();
	await runEnd();
	expect(session.getLastAssistantText()).toBe("second");
	// One run: its first loop stopped, and the message continued it.
	expect(runEvents).toEqual(["pause", "end"]);
});

it("keeps a run open for a background job while an extension command runs", async () => {
	const jobs = new AsyncJobManager({});
	h.defer(() => jobs.dispose());
	const { session, runEvents, runEnd } = await besideCommand((_session, ends) => ends, {
		agentId: MAIN_AGENT_ID,
		asyncJobManager: jobs,
	});
	const job = Promise.withResolvers<string>();
	const id = jobs.register("bash", "sleep 150", () => job.promise, { ownerId: MAIN_AGENT_ID });
	await session.prompt("hello");
	await session.waitForIdle();
	expect(runEvents).toEqual(["pause"]);
	expect(session.isRunActive).toBe(true);
	expect(session.wakeSources?.jobs).toEqual([id]);

	job.resolve("done");
	await runEnd();
	expect(session.getLastAssistantText()).toBe("second");
	expect(runEvents).toEqual(["pause", "end"]);
});

it("keeps a run open for a child agent and its message while an extension command runs", async () => {
	const registry = new AgentRegistry();
	const childWork = Promise.withResolvers<void>();
	const child = h.create({
		mock: {
			handler: async () => {
				await childWork.promise;
				return { content: ["child done"] };
			},
		},
	});
	const childRun = child.session.prompt("work");
	h.defer(async () => {
		childWork.resolve();
		await childRun;
	});
	const { session, runEvents, runEnd } = await besideCommand((_session, ends) => ends, {
		agentId: MAIN_AGENT_ID,
		agentRegistry: registry,
	});
	registry.register({
		id: "Child",
		displayName: "Child",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: child.session,
	});
	await session.prompt("hello");
	await session.waitForIdle();
	expect(runEvents).toEqual(["pause"]);
	expect(session.wakeSources?.agents).toEqual(["Child"]);

	const answered = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "agent_pause") answered.resolve();
	});
	await session.deliverIrcMessage({ id: "m1", from: "Child", to: MAIN_AGENT_ID, body: "half done", ts: Date.now() });
	await withTimeout(answered.promise, 2_000, "The message woke no turn");
	expect(session.getLastAssistantText()).toBe("second");
	expect(session.isRunActive).toBe(true);

	registry.setStatus("Child", "idle");
	await runEnd();
	expect(runEvents).toEqual(["pause", "pause", "end"]);
});
