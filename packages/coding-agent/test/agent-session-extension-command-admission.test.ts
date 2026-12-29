/**
 * A prompt routed to a registered extension command is admitted (fires
 * `onPromptAdmitted`) once the command resolves, before its handler runs, so an
 * RPC `prompt` ack never waits out the handler's full duration. A turn that ends while the handler still works
 * is announced then, as a pause of its run; the run ends after the command.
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
	const announced: (() => void)[] = [];
	session.subscribe(event => {
		if (event.type === "agent_pause") runEvents.push(event.awaiting ? "wait" : event.yielded ? "yield" : "pause");
		else if (event.type === "agent_end") runEvents.push("end");
		else return;
		for (const wake of announced.splice(0)) wake();
	});
	/** Waits for the `count`th pause or end. */
	const runEvent = async (count: number) => {
		while (runEvents.length < count) {
			const next = Promise.withResolvers<void>();
			announced.push(next.resolve);
			await withTimeout(next.promise, 2_000, `Only ${runEvents.join(", ") || "nothing"} was announced`);
		}
	};
	const command = session.prompt("/slow");
	h.defer(async () => {
		testEnds.resolve();
		await command;
	});
	await withTimeout(entered.promise, 2_000, "Extension command handler never started");
	/** Ends the command, and with it the run it held open. */
	const endCommand = async () => {
		expect(session.isRunActive).toBe(true);
		testEnds.resolve();
		expect(await command).toBe(false);
		await withTimeout(session.waitForRunEnd(), 2_000, "The run outlived the command");
	};
	return { session, runEvents, runEvent, endCommand };
}

it("announces the end of a prompt's turn while an extension command sent before it still runs", async () => {
	const { session, runEvents, runEvent, endCommand } = await besideCommand((_session, ends) => ends);
	await session.prompt("hello");
	await runEvent(1);
	expect(session.getLastAssistantText()).toBe("first");
	expect(runEvents).toEqual(["yield"]);

	await endCommand();
	expect(runEvents).toEqual(["yield", "end"]);
});

it.each([undefined, "steer", "followUp"] as const)(
	"announces the end of a turn that a running extension command starts (deliverAs: %p)",
	async deliverAs => {
		const start = Promise.withResolvers<void>();
		const { session, runEvents, runEvent, endCommand } = await besideCommand(async (session, ends) => {
			await start.promise;
			await session.sendUserMessage("one more", { deliverAs });
			await ends;
		});
		await session.prompt("hello");
		await runEvent(1);
		start.resolve();
		await runEvent(2);
		expect(session.getLastAssistantText()).toBe("second");
		expect(runEvents).toEqual(["yield", "yield"]);

		await endCommand();
		expect(runEvents).toEqual(["yield", "yield", "end"]);
	},
);

it("announces no end of a turn before a message that a running extension command has already sent", async () => {
	const answering = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const loading = Promise.withResolvers<void>();
	const loaded = Promise.withResolvers<void>();
	const { session, runEvents, runEvent, endCommand } = await besideCommand(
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
	await runEvent(2);
	expect(session.getLastAssistantText()).toBe("second");
	// The first loop's yield is announced as the message continues the run.
	expect(runEvents).toEqual(["yield", "yield"]);
	await endCommand();
	expect(runEvents).toEqual(["yield", "yield", "end"]);
});

it("keeps a run open for a background job while an extension command runs", async () => {
	const jobs = new AsyncJobManager({});
	h.defer(() => jobs.dispose());
	const { session, runEvents, endCommand } = await besideCommand((_session, ends) => ends, {
		agentId: MAIN_AGENT_ID,
		asyncJobManager: jobs,
	});
	const job = Promise.withResolvers<string>();
	const id = jobs.register("bash", "sleep 150", () => job.promise, { ownerId: MAIN_AGENT_ID });
	await session.prompt("hello");
	await session.waitForIdle();
	expect(runEvents).toEqual(["wait"]);
	expect(session.wakeSources?.jobs).toEqual([id]);

	// The job's result reaches an idle session once the command has ended, in the same run.
	job.resolve("done");
	await endCommand();
	expect(session.getLastAssistantText()).toBe("second");
	expect(runEvents).toEqual(["wait", "end"]);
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
	const { session, runEvents, endCommand } = await besideCommand((_session, ends) => ends, {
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
	expect(runEvents).toEqual(["wait"]);
	expect(session.wakeSources?.agents).toEqual(["Child"]);

	await session.deliverIrcMessage({ id: "m1", from: "Child", to: MAIN_AGENT_ID, body: "half done", ts: Date.now() });
	registry.setStatus("Child", "idle");
	await endCommand();
	expect(session.getLastAssistantText()).toBe("second");
	expect(runEvents).toEqual(["wait", "end"]);
});
