import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SendUserInputResult, WithdrawQueuedResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { GoalUpdatedEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import {
	headlessSlashCommandHost,
	sendSessionUserInput,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

const TAG = "bridge-input";
const h = useSessionHarness();

function userInputs(messages: readonly AgentMessage[]): { text: string; tag?: string }[] {
	return messages
		.filter(message => message.role === "user")
		.map(({ content, tag }) => ({
			text:
				typeof content === "string"
					? content
					: content.map(part => (part.type === "text" ? part.text : "")).join(""),
			tag,
		}));
}

function goalContextsNaming(messages: readonly AgentMessage[], text: string, after = -1): string[] {
	return messages.flatMap((message, index) =>
		index > after &&
		message.role === "custom" &&
		message.customType === "goal-mode-context" &&
		JSON.stringify(message.content).includes(text)
			? [message.customType]
			: [],
	);
}

function customTypes(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
}

function turnsFalseAfterFirstCheck(): () => boolean {
	let current = true;
	let checked = false;
	return () => {
		if (!checked) {
			checked = true;
			queueMicrotask(() => {
				current = false;
			});
		}
		return current;
	};
}

function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

interface Hold {
	held: Promise<void>;
	release: () => void;
}

async function start(options: { holdInput?: boolean; persisted?: boolean } = {}) {
	const sessionManager = options.persisted
		? SessionManager.create(h.dir.path(), path.join(h.dir.path(), "sessions"))
		: SessionManager.inMemory(h.dir.path());
	const inputHeld = Promise.withResolvers<void>();
	const inputRelease = Promise.withResolvers<void>();
	let goalUpdateHold:
		| { matches: (event: GoalUpdatedEvent) => boolean; reached: () => void; released: Promise<void> }
		| undefined;
	const probeRuns: string[] = [];
	const extensionRunner = await h.extensions(pi => {
		if (options.holdInput) {
			pi.on("input", async () => {
				inputHeld.resolve();
				await inputRelease.promise;
			});
		}
		pi.on("goal_updated", async event => {
			const hold = goalUpdateHold;
			if (!hold?.matches(event)) return;
			goalUpdateHold = undefined;
			hold.reached();
			await hold.released;
		});
		pi.registerCommand("probe", {
			description: "records each run",
			handler: async args => {
				probeRuns.push(args);
			},
		});
	}, sessionManager);
	let stall: PromiseWithResolvers<void> | undefined;
	let stalled = Promise.withResolvers<void>();
	const callTools: string[][] = [];
	const goalTool = stubTool("goal");
	const created = h.create({
		sessionManager,
		extensionRunner,
		toolRegistry: new Map([[goalTool.name, goalTool]]),
		streamFn: async (model, context, streamOptions) => {
			callTools.push((context.tools ?? []).map(tool => tool.name));
			const gate = stall;
			if (gate) {
				stall = undefined;
				stalled.resolve();
				await gate.promise;
			}
			return created.mock.stream(model, context, streamOptions);
		},
	});
	const { session } = created;
	const controller = new RpcGoalController(session);
	h.defer(session.subscribe(event => controller.observe(event)));
	await controller.reconcile();
	const host = { ...headlessSlashCommandHost(session), ...controller.slashCommandHooks() };
	return {
		session,
		controller,
		mock: created.mock,
		callTools,
		probeRuns,
		send: (text: string, deliverAs?: "steer" | "aside", tag = TAG): Promise<SendUserInputResult> =>
			sendSessionUserInput(session, text, { tag, deliverAs }, host),
		sendUntagged: (text: string): Promise<SendUserInputResult> => sendSessionUserInput(session, text, {}, host),
		async holdKickoffByAbort(finishTurn: () => Promise<void>): Promise<void> {
			const aborting = session.abort({ reason: USER_INTERRUPT_LABEL, holdQueuedMessages: true });
			await finishTurn();
			await aborting;
			await session.waitForIdle();
		},
		async stallTurn(text: string): Promise<() => Promise<void>> {
			const gate = Promise.withResolvers<void>();
			stall = gate;
			stalled = Promise.withResolvers<void>();
			const running = session.prompt(text);
			await stalled.promise;
			return async () => {
				gate.resolve();
				await running;
				await session.waitForIdle();
			};
		},
		holdNextGoalUpdate(matches: (event: GoalUpdatedEvent) => boolean = () => true): Hold {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			goalUpdateHold = { matches, reached: reached.resolve, released: release.promise };
			return { held: reached.promise, release: release.resolve };
		},
		holdNextToolChange(): Hold {
			const apply = session.setActiveToolsByName.bind(session);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			session.setActiveToolsByName = async (names, toolOptions) => {
				session.setActiveToolsByName = apply;
				reached.resolve();
				await release.promise;
				await apply(names, toolOptions);
			};
			return { held: reached.promise, release: release.resolve };
		},
		holdReload(): { held: Promise<void>; release: () => Promise<void> } {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reloading = session.reloadAll(async () => {
				reached.resolve();
				await release.promise;
			});
			return {
				held: reached.promise,
				release: async () => {
					release.resolve();
					await reloading;
				},
			};
		},
		holdToolMutations(): Hold {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			void session.runToolRegistryMutation(async () => {
				reached.resolve();
				await release.promise;
			});
			return { held: reached.promise, release: release.resolve };
		},
		nextToolChange(): Promise<string[]> {
			const apply = session.setActiveToolsByName.bind(session);
			const called = Promise.withResolvers<string[]>();
			session.setActiveToolsByName = (names, toolOptions) => {
				session.setActiveToolsByName = apply;
				called.resolve(names);
				return apply(names, toolOptions);
			};
			return called.promise;
		},
		holdKeyLookup(): Hold {
			const registry = h.registry;
			const lookup = registry.getApiKey.bind(registry);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			registry.getApiKey = async (...args: Parameters<typeof lookup>) => {
				registry.getApiKey = lookup;
				reached.resolve();
				await release.promise;
				return lookup(...args);
			};
			return { held: reached.promise, release: release.resolve };
		},
		holdExtensionLoad(): Hold {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			session.setDeferredExtensionLoader(async () => {
				reached.resolve();
				await release.promise;
			});
			return { held: reached.promise, release: release.resolve };
		},
		nextPrompt(): Promise<void> {
			const prompt = session.prompt.bind(session);
			const called = Promise.withResolvers<void>();
			session.prompt = (text, promptOptions) => {
				session.prompt = prompt;
				called.resolve();
				return prompt(text, promptOptions);
			};
			return called.promise;
		},
		async hostAbort(): Promise<void> {
			controller.stopForHostAbort();
			await session.abort();
		},
		inputHeld: inputHeld.promise,
		releaseInput: () => inputRelease.resolve(),
	};
}

describe("pi.sendUserInput with /goal in a host with a goal controller", () => {
	it("creates the goal and sends its objective once, with the input's tag", async () => {
		const { session, mock, send } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(session.getGoalModeState()?.goal).toMatchObject({ objective: "sort the colors", status: "active" });
		expect(userInputs(session.messages)).toEqual([{ text: "sort the colors", tag: TAG }]);
		expect(mock.calls).toHaveLength(1);
	});

	it("runs the goal subcommands as local commands and answers with their report", async () => {
		const { session, mock, send } = await start();
		expect(await send("/goal show")).toEqual({ handled: "command", output: "No goal set." });
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(await send("/goal show")).toMatchObject({
			handled: "command",
			output: expect.stringContaining("sort the colors"),
		});
		expect(await send("/goal budget 5000")).toMatchObject({ handled: "command" });
		expect(session.getGoalModeState()?.goal.tokenBudget).toBe(5000);
		expect(await send("/goal pause")).toEqual({ handled: "command", output: "Goal paused." });
		expect(session.getGoalModeState()?.goal.status).toBe("paused");
		expect(await send("/goal group the shapes")).toEqual({
			handled: "command",
			output: "Resume the current goal first, or drop it before setting a new objective.",
		});
		expect(await send("/goal resume")).toEqual({ handled: "command", output: "Goal mode resumed." });
		expect(session.getGoalModeState()?.goal.status).toBe("active");
		expect(await send("/goal drop")).toEqual({ handled: "command", output: "Goal dropped." });
		expect(session.getGoalModeState()).toBeUndefined();
		expect(userInputs(session.messages)).toEqual([{ text: "sort the colors", tag: TAG }]);
		expect(mock.calls).toHaveLength(1);
	});

	it("sends an objective that starts with a slash as the objective, without running the command it names", async () => {
		const { session, mock, send, probeRuns } = await start();
		expect(await send("/goal /probe the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(probeRuns).toEqual([]);
		expect(session.getGoalModeState()?.goal.objective).toBe("/probe the colors");
		expect(userInputs(session.messages)).toEqual([{ text: "/probe the colors", tag: TAG }]);
		expect(mock.calls).toHaveLength(1);
	});

	it("changes no goal when its input is withdrawn before the goal changes", async () => {
		const { session, send, stallTurn } = await start();
		const finishTurn = await stallTurn("first, stalls");
		const sending = send("/goal sort the colors");
		const withdrawal = session.withdrawQueued([TAG]);
		await finishTurn();
		expect(await sending).toEqual({ handled: "withdrawn" });
		expect(withdrawal.withdrawn.map(entry => [entry.tag, entry.state])).toEqual([[TAG, "admitting"]]);
		expect(session.getGoalModeState()).toBeUndefined();
		expect(userInputs(session.messages)).toEqual([{ text: "first, stalls", tag: undefined }]);
	});

	it("keeps the goal when a /goal set is withdrawn while it waits for the goal's accounting", async () => {
		const { session, send, stallTurn, holdNextGoalUpdate } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		const finishTurn = await stallTurn("second, stalls");
		const accounting = holdNextGoalUpdate();
		const budget = session.goalRuntime.onBudgetMutated(50_000);
		await accounting.held;
		const sending = send("/goal set group the shapes");
		await nextMacrotask();
		const withdrawal = session.withdrawQueued([TAG]);
		accounting.release();
		await budget;
		await finishTurn();
		expect(withdrawal.withdrawn.map(entry => [entry.tag, entry.state])).toEqual([[TAG, "admitting"]]);
		expect(await sending).toEqual({ handled: "withdrawn" });
		expect(session.getGoalModeState()?.goal).toMatchObject({ objective: "sort the colors", status: "active" });
		expect(userInputs(session.messages)).toEqual([
			{ text: "sort the colors", tag: TAG },
			{ text: "second, stalls", tag: undefined },
		]);
	});

	it("reports its input taken once the goal changed, and still sends the objective", async () => {
		const { session, send, stallTurn } = await start();
		const withdrawal = Promise.withResolvers<WithdrawQueuedResult>();
		let withdrew = false;
		h.defer(
			session.subscribe(event => {
				if (event.type !== "goal_updated" || event.goal?.status !== "active" || withdrew) return;
				withdrew = true;
				withdrawal.resolve(session.withdrawQueued([TAG]));
			}),
		);
		const finishTurn = await stallTurn("first, stalls");
		const sending = send("/goal sort the colors");
		expect(await withdrawal.promise).toEqual({ withdrawn: [], taken: [TAG] });
		await finishTurn();
		expect(await sending).toEqual({ handled: "prompt" });
		expect(session.getGoalModeState()?.goal).toMatchObject({ objective: "sort the colors", status: "active" });
		expect(userInputs(session.messages)).toEqual([
			{ text: "first, stalls", tag: undefined },
			{ text: "sort the colors", tag: TAG },
		]);
	});

	it("is refused when the host aborts while an extension's input handler holds it", async () => {
		const { session, mock, controller, send, inputHeld, releaseInput } = await start({ holdInput: true });
		const sending = send("/goal sort the colors");
		await inputHeld;
		controller.stopForHostAbort();
		releaseInput();
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(session.getGoalModeState()).toBeUndefined();
		expect(userInputs(session.messages)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
	});

	it("sends no objective when the host aborts while the goal's tool is being set up", async () => {
		const { session, mock, send, hostAbort, holdNextToolChange } = await start();
		const tools = holdNextToolChange();
		const sending = send("/goal sort the colors");
		await tools.held;
		await hostAbort();
		tools.release();
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
	});

	it("sends no objective when the host aborts while a /goal set's goal change is announced", async () => {
		const { session, mock, send, hostAbort, holdNextGoalUpdate } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		const update = holdNextGoalUpdate(event => event.goal?.objective === "group the shapes");
		const sending = send("/goal set group the shapes");
		await update.held;
		const aborting = hostAbort();
		update.release();
		await aborting;
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([{ text: "sort the colors", tag: TAG }]);
		expect(mock.calls).toHaveLength(1);
	});

	it("sends no budget-limit notice when the host aborts while a spent budget is announced", async () => {
		const { session, send, hostAbort, holdNextGoalUpdate } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		const state = session.getGoalModeState();
		if (!state) throw new Error("the goal was not created");
		session.setGoalModeState({ ...state, goal: { ...state.goal, tokensUsed: 500 } });
		const update = holdNextGoalUpdate(event => event.goal?.status === "budget-limited");
		const sending = send("/goal budget 100");
		await update.held;
		const aborting = hostAbort();
		update.release();
		await aborting;
		expect(await sending).toEqual({ handled: "command", output: "Goal budget set to 100." });
		await session.waitForIdle();
		expect(session.getGoalModeState()?.goal).toMatchObject({ tokenBudget: 100, status: "budget-limited" });
		const customTypes = session.messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
		expect(customTypes).not.toContain("goal-budget-limit");
	});

	it("sends no objective when the host aborts while a plugin reload holds it", async () => {
		const { session, mock, send, hostAbort, holdReload, nextPrompt } = await start();
		const reload = holdReload();
		await reload.held;
		const prompted = nextPrompt();
		const sending = send("/goal sort the colors");
		await prompted;
		await hostAbort();
		await reload.release();
		expect(await sending).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
	});

	it("sends no /goal set objective or goal context when the host aborts while extensions load before the context is sent", async () => {
		const { session, send, stallTurn, hostAbort, holdExtensionLoad } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		const finishTurn = await stallTurn("second, stalls");
		const load = holdExtensionLoad();
		const sending = send("/goal set group the shapes");
		await load.held;
		const aborting = hostAbort();
		load.release();
		await finishTurn();
		await aborting;
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([
			{ text: "sort the colors", tag: TAG },
			{ text: "second, stalls", tag: undefined },
		]);
		const contexts = session.messages.flatMap(message =>
			message.role === "custom" && message.customType === "goal-mode-context"
				? [JSON.stringify(message.content)]
				: [],
		);
		expect(contexts.length).toBeGreaterThan(0);
		expect(contexts.filter(content => content.includes("group the shapes"))).toEqual([]);
	});

	it("sends no /goal set objective when the host aborts once the new goal's context is sent", async () => {
		const { session, controller, send, stallTurn } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		const finishTurn = await stallTurn("second, stalls");
		const sendContext = session.sendGoalModeContext.bind(session);
		const aborted = Promise.withResolvers<{ done: Promise<void> }>();
		session.sendGoalModeContext = async contextOptions => {
			session.sendGoalModeContext = sendContext;
			await sendContext(contextOptions);
			controller.stopForHostAbort();
			aborted.resolve({ done: session.abort() });
		};
		const sending = send("/goal set group the shapes");
		const { done } = await aborted.promise;
		await finishTurn();
		await done;
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([
			{ text: "sort the colors", tag: TAG },
			{ text: "second, stalls", tag: undefined },
		]);
	});

	it("sends no budget-limit notice when the host aborts while extensions load before it is sent", async () => {
		const { session, send, hostAbort, holdExtensionLoad } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		const state = session.getGoalModeState();
		if (!state) throw new Error("the goal was not created");
		session.setGoalModeState({ ...state, goal: { ...state.goal, tokensUsed: 500 } });
		const load = holdExtensionLoad();
		const sending = send("/goal budget 100");
		await load.held;
		const aborting = hostAbort();
		load.release();
		await aborting;
		expect(await sending).toEqual({ handled: "command", output: "Goal budget set to 100." });
		await session.waitForIdle();
		expect(session.getGoalModeState()?.goal).toMatchObject({ tokenBudget: 100, status: "budget-limited" });
		const customTypes = session.messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
		expect(customTypes).not.toContain("goal-budget-limit");
	});

	it("sends no goal context for a new goal when the host aborts while extensions load before it is sent", async () => {
		const { session, send, stallTurn, hostAbort, holdExtensionLoad } = await start();
		const finishTurn = await stallTurn("first, stalls");
		const load = holdExtensionLoad();
		const sending = send("/goal sort the colors");
		await load.held;
		const aborting = hostAbort();
		load.release();
		await finishTurn();
		await aborting;
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([{ text: "first, stalls", tag: undefined }]);
		expect(goalContextsNaming(session.messages, "sort the colors")).toEqual([]);
	});

	it("answers that /goal resume was aborted and sends no goal context when the host aborts while extensions load before it is sent", async () => {
		const { session, send, stallTurn, hostAbort, holdExtensionLoad } = await start();
		expect(await send("/goal sort the colors")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect((await send("/goal pause")).handled).toBe("command");
		const finishTurn = await stallTurn("second, stalls");
		const load = holdExtensionLoad();
		const sending = send("/goal resume");
		await load.held;
		const aborting = hostAbort();
		load.release();
		await finishTurn();
		await aborting;
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(session.getGoalModeState()?.goal.status).toBe("paused");
		const stalledPrompt = session.messages.findIndex(
			message => message.role === "user" && userInputs([message])[0]?.text === "second, stalls",
		);
		expect(stalledPrompt).toBeGreaterThan(0);
		expect(goalContextsNaming(session.messages, "sort the colors", stalledPrompt)).toEqual([]);
	});

	it("answers that goal mode is unavailable in a host without a goal controller", async () => {
		const { session, mock } = await start();
		const result = await sendSessionUserInput(
			session,
			"/goal sort the colors",
			{ tag: TAG },
			headlessSlashCommandHost(session),
		);
		expect(result).toEqual({ handled: "command", output: "Goal mode is not available in this mode." });
		expect(session.getGoalModeState()).toBeUndefined();
		expect(mock.calls).toHaveLength(0);
	});
});

describe("pi.sendUserInput with /guided-goal in a host with a goal controller", () => {
	it("is refused when the host aborts while an extension's input handler holds it", async () => {
		const { session, mock, send, hostAbort, inputHeld, releaseInput } = await start({ holdInput: true });
		const sending = send("/guided-goal tighten the tests");
		await inputHeld;
		await hostAbort();
		releaseInput();
		expect(await sending).toEqual({ handled: "command", output: "The goal command was aborted." });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
	});

	it("sends no kickoff when its input is withdrawn while the goal tool is set up behind a running turn", async () => {
		const { session, send, stallTurn, holdNextToolChange } = await start();
		const finishTurn = await stallTurn("first, stalls");
		const tools = holdNextToolChange();
		const sending = send("/guided-goal tighten the tests");
		await tools.held;
		const withdrawal = session.withdrawQueued([TAG]);
		tools.release();
		await finishTurn();
		expect(withdrawal.withdrawn.map(entry => [entry.tag, entry.state])).toEqual([[TAG, "admitting"]]);
		expect(await sending).toEqual({ handled: "withdrawn" });
		expect(userInputs(session.messages)).toEqual([{ text: "first, stalls", tag: undefined }]);
	});

	it("sends no kickoff and gives back the goal tool when the host aborts while a plugin reload holds it", async () => {
		const { session, mock, send, hostAbort, holdReload, nextPrompt } = await start();
		const toolsBefore = session.getEnabledToolNames();
		expect(toolsBefore).not.toContain("goal");
		const reload = holdReload();
		await reload.held;
		const prompted = nextPrompt();
		const sending = send("/guided-goal tighten the tests");
		await prompted;
		await hostAbort();
		await reload.release();
		expect(await sending).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
	});

	it("keeps a goal tool that was on before when the host aborts while a plugin reload holds the kickoff", async () => {
		const { session, send, hostAbort, holdReload, nextPrompt } = await start();
		await session.setActiveToolsByName([...session.getEnabledToolNames(), "goal"], { modeSwitch: true });
		const toolsBefore = session.getEnabledToolNames();
		expect(toolsBefore).toContain("goal");
		const reload = holdReload();
		await reload.held;
		const prompted = nextPrompt();
		const sending = send("/guided-goal tighten the tests");
		await prompted;
		await hostAbort();
		await reload.release();
		expect(await sending).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([]);
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
	});

	it("gives back the goal tool when the host aborts while the kickoff's turn looks up the model key", async () => {
		const { session, mock, send, hostAbort, holdKeyLookup } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const lookup = holdKeyLookup();
		const sending = send("/guided-goal tighten the tests");
		await lookup.held;
		const aborting = hostAbort();
		lookup.release();
		await aborting;
		expect(await sending).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
	});

	it("gives back the goal tool when its queued kickoff is withdrawn", async () => {
		const { session, controller, send, stallTurn } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		expect(session.getEnabledToolNames()).toContain("goal");
		const withdrawal = session.withdrawQueued([TAG]);
		expect(withdrawal.withdrawn.map(entry => [entry.tag, entry.state])).toEqual([[TAG, "queued"]]);
		await finishTurn();
		await controller.settled();
		expect(userInputs(session.messages)).toEqual([{ text: "first, stalls", tag: undefined }]);
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
	});

	it("keeps the goal tool for a queued kickoff that the agent takes", async () => {
		const { session, controller, send, stallTurn, callTools } = await start();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		await finishTurn();
		await controller.settled();
		expect(userInputs(session.messages).map(input => input.tag)).toEqual([undefined, TAG]);
		expect(callTools.at(-1)).toContain("goal");
		expect(session.getEnabledToolNames()).toContain("goal");
	});

	it("keeps the goal tool for an interview that goes on when another kickoff is withdrawn", async () => {
		const { session, send, holdReload, nextPrompt, callTools } = await start();
		const reload = holdReload();
		await reload.held;
		const firstPrompted = nextPrompt();
		const first = send("/guided-goal tighten the tests", undefined, "first-input");
		await firstPrompted;
		const secondPrompted = nextPrompt();
		const second = send("/guided-goal sort the colors", undefined, "second-input");
		await secondPrompted;
		expect(session.withdrawQueued(["first-input"]).withdrawn.map(entry => entry.state)).toEqual(["admitting"]);
		await reload.release();
		await first;
		expect(await second).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.tag)).toEqual(["second-input"]);
		expect(callTools).toHaveLength(1);
		expect(callTools[0]).toContain("goal");
		expect(session.getEnabledToolNames()).toContain("goal");
	});

	it("keeps the goal tool for a kickoff set up while a dropped kickoff's tool removal waits", async () => {
		const {
			session,
			controller,
			send,
			hostAbort,
			holdKeyLookup,
			holdToolMutations,
			nextToolChange,
			nextPrompt,
			callTools,
		} = await start();
		const lookup = holdKeyLookup();
		const first = send("/guided-goal tighten the tests", undefined, "first-input");
		await lookup.held;
		expect(session.getEnabledToolNames()).toContain("goal");
		const mutations = holdToolMutations();
		await mutations.held;
		const removal = nextToolChange();
		const aborting = hostAbort();
		lookup.release();
		await aborting;
		expect(await removal).not.toContain("goal");
		const secondPrompted = nextPrompt();
		const second = send("/guided-goal sort the colors", undefined, "second-input");
		await Promise.race([secondPrompted, nextMacrotask().then(nextMacrotask)]);
		mutations.release();
		expect(await first).toEqual({ handled: "prompt" });
		expect(await second).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		await controller.settled();
		expect(userInputs(session.messages).map(input => input.tag)).toEqual(["second-input"]);
		expect(callTools).toHaveLength(1);
		expect(callTools[0]).toContain("goal");
		expect(session.getEnabledToolNames()).toContain("goal");
	});

	it("gives back the goal tool when its aside kickoff is withdrawn, before the next turn", async () => {
		const { session, controller, send, stallTurn, callTools } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests", "aside")).toEqual({ handled: "prompt" });
		expect(session.getEnabledToolNames()).toContain("goal");
		const withdrawal = session.withdrawQueued([TAG]);
		expect(withdrawal.withdrawn.map(entry => [entry.queue, entry.state])).toEqual([["aside", "queued"]]);
		await controller.settled();
		const toolsAfterWithdrawal = session.getEnabledToolNames();
		await finishTurn();
		expect(toolsAfterWithdrawal).toEqual(toolsBefore);
		await session.prompt("second, unrelated");
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
	});

	it("gives back the goal tool when its kickoff, held by an abort, is withdrawn while idle", async () => {
		const { session, controller, send, stallTurn, callTools } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		const aborting = session.abort({ reason: USER_INTERRUPT_LABEL, holdQueuedMessages: true });
		await finishTurn();
		await aborting;
		await session.waitForIdle();
		expect(session.getEnabledToolNames()).toContain("goal");
		const withdrawal = session.withdrawQueued([TAG]);
		expect(withdrawal.withdrawn.map(entry => [entry.queue, entry.state])).toEqual([["steering", "queued"]]);
		await controller.settled();
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
		await session.prompt("second, unrelated");
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
	});

	it("gives back the goal tool when its kickoff, held by an abort, is taken back by identity while idle", async () => {
		const { session, controller, send, stallTurn, holdKickoffByAbort, callTools } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		await holdKickoffByAbort(finishTurn);
		expect(session.getEnabledToolNames()).toContain("goal");
		const pending = [...session.agent.peekSteeringQueue(), ...session.heldQueuedMessages];
		const kickoff = pending.find(message => message.role === "user");
		expect(kickoff).toBeDefined();
		expect(session.withdrawQueuedMessage(kickoff!)).toBe(true);
		await controller.settled();
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
		expect(await send("second, unrelated", undefined, "other-input")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
	});

	it("gives back the goal tool when its untagged kickoff, held by an abort, is taken back by text while idle", async () => {
		const { session, controller, send, sendUntagged, stallTurn, holdKickoffByAbort, callTools } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await sendUntagged("/guided-goal cancelled interview")).toEqual({ handled: "prompt" });
		await holdKickoffByAbort(finishTurn);
		expect(session.getEnabledToolNames()).toContain("goal");
		expect(session.takeQueuedMessage("/guided-goal cancelled interview", "steering")).toBeDefined();
		await controller.settled();
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
		expect(await send("second, unrelated", undefined, "other-input")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
	});

	it("gives back the goal tool when its untagged queued kickoff is popped back to the editor", async () => {
		const { session, controller, send, sendUntagged, stallTurn, callTools } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await sendUntagged("/guided-goal cancelled interview")).toEqual({ handled: "prompt" });
		expect(session.getEnabledToolNames()).toContain("goal");
		expect(session.popLastQueuedMessage()).toBeDefined();
		await controller.settled();
		const toolsAfterPop = session.getEnabledToolNames();
		await finishTurn();
		expect(toolsAfterPop).toEqual(toolsBefore);
		expect(await send("second, unrelated", undefined, "other-input")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
	});

	it("gives back the goal tool when the host drops its queued kickoff's messages", async () => {
		const { session, controller, send, stallTurn, callTools } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		expect(session.getEnabledToolNames()).toContain("goal");
		session.dropQueuedMessages(session.agent.peekSteeringQueue());
		await controller.settled();
		const toolsAfterDrop = session.getEnabledToolNames();
		await finishTurn();
		expect(toolsAfterDrop).toEqual(toolsBefore);
		expect(await send("second, unrelated", undefined, "other-input")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
	});

	it("keeps the goal tool for a kickoff the agent already took when the host drops it from the queues", async () => {
		const { session, controller, send, stallTurn, callTools } = await start();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		const kickoff = session.agent.peekSteeringQueue().find(message => message.role === "user");
		expect(kickoff).toBeDefined();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const removeHook = session.agent.addBeforeModelCallHook(async () => {
			if (session.agent.peekSteeringQueue().includes(kickoff!)) return;
			removeHook();
			reached.resolve();
			await release.promise;
		});
		const finishing = finishTurn();
		await reached.promise;
		session.dropQueuedMessages([kickoff!]);
		await controller.settled();
		release.resolve();
		await finishing;
		await controller.settled();
		expect(userInputs(session.messages).map(input => input.tag)).toEqual([undefined, TAG]);
		expect(callTools.at(-1)).toContain("goal");
		expect(session.getEnabledToolNames()).toContain("goal");
	});

	it("keeps the goal tool off after a refused session switch when its held kickoff was taken back during the switch", async () => {
		const { session, controller, send, stallTurn, holdKickoffByAbort, callTools } = await start({ persisted: true });
		const toolsBefore = session.getEnabledToolNames();
		const project = path.join(h.dir.path(), "other-project");
		fs.mkdirSync(project, { recursive: true });
		const target = SessionManager.create(project, project);
		await target.ensureOnDisk();
		const targetFile = target.getSessionFile();
		await target.close();
		expect(targetFile).toBeDefined();
		const finishTurn = await stallTurn("first, stalls");
		expect(await send("/guided-goal tighten the tests")).toEqual({ handled: "prompt" });
		await holdKickoffByAbort(finishTurn);
		expect(session.getEnabledToolNames()).toContain("goal");
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<boolean>();
		const fileBefore = session.sessionFile;
		await controller.beginSessionChange();
		const switching = session.switchSession(targetFile!, {
			onCwdChange: async () => {
				asked.resolve();
				return answer.promise;
			},
		});
		await asked.promise;
		const kickoff = [...session.heldQueuedMessages].find(message => message.role === "user");
		expect(kickoff).toBeDefined();
		expect(session.withdrawQueuedMessage(kickoff!)).toBe(true);
		await controller.settled();
		const toolsDuringSwitch = session.getEnabledToolNames();
		answer.resolve(false);
		expect(await switching).toBe(false);
		await controller.endSessionChange({ detachedRun: session.sessionFile !== fileBefore });
		await controller.settled();
		expect(toolsDuringSwitch).toEqual(toolsBefore);
		expect(session.getEnabledToolNames()).toEqual(toolsBefore);
		expect(await send("second, unrelated", undefined, "other-input")).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages).map(input => input.text)).toEqual(["first, stalls", "second, unrelated"]);
		expect(callTools.at(-1)).not.toContain("goal");
	});

	it("answers a relayed kickoff the host aborts only after the goal tool is given back", async () => {
		const { session, send, hostAbort, holdKeyLookup, holdToolMutations, nextToolChange } = await start();
		const toolsBefore = session.getEnabledToolNames();
		const lookup = holdKeyLookup();
		const answered = send("/guided-goal tighten the tests").then(result => ({
			result,
			tools: session.getEnabledToolNames(),
		}));
		await lookup.held;
		const mutations = holdToolMutations();
		await mutations.held;
		const removal = nextToolChange();
		const aborting = hostAbort();
		lookup.release();
		await aborting;
		expect(await removal).not.toContain("goal");
		await nextMacrotask();
		await nextMacrotask();
		mutations.release();
		expect(await answered).toEqual({ result: { handled: "prompt" }, tools: toolsBefore });
	});

	it("publishes no aside kickoff when the host aborts after the kickoff's last queue wait", async () => {
		const { session, send, stallTurn, hostAbort } = await start();
		const finishTurn = await stallTurn("first, stalls");
		const aborted = Promise.withResolvers<{ done: Promise<void> }>();
		let armed = false;
		Object.defineProperty(session, "activeVoiceCall", {
			configurable: true,
			get: () => {
				if (armed) {
					armed = false;
					aborted.resolve({ done: hostAbort() });
				}
				return undefined;
			},
		});
		const prompt = session.prompt.bind(session);
		session.prompt = (text, promptOptions) => {
			session.prompt = prompt;
			armed = true;
			return prompt(text, promptOptions);
		};
		const sending = send("/guided-goal tighten the tests", "aside");
		const { done } = await aborted.promise;
		await finishTurn();
		await done;
		expect(await sending).toEqual({ handled: "prompt" });
		await session.waitForIdle();
		expect(userInputs(session.messages)).toEqual([{ text: "first, stalls", tag: undefined }]);
	});
});

describe("sendCustomMessage with isCurrent", () => {
	it("queues no aside whose sender stops wanting it after the first check", async () => {
		const { session, stallTurn } = await start();
		const finishTurn = await stallTurn("first, stalls");
		await session.sendCustomMessage(
			{ customType: "probe-aside", content: "probe", display: false, attribution: "agent" },
			{ deliverAs: "aside", isCurrent: turnsFalseAfterFirstCheck() },
		);
		await finishTurn();
		await session.waitForIdle();
		expect(customTypes(session.messages)).not.toContain("probe-aside");
	});

	it("starts no turn for a message whose sender stops wanting it while the turn is prepared", async () => {
		const { session, mock } = await start();
		await session.sendCustomMessage(
			{ customType: "probe-turn", content: "probe", display: false, attribution: "agent" },
			{ triggerTurn: true, isCurrent: turnsFalseAfterFirstCheck() },
		);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		expect(customTypes(session.messages)).not.toContain("probe-turn");
	});

	it("keeps no message whose sender stops wanting it when its turn's preparation fails", async () => {
		const { session, mock } = await start();
		let current = true;
		let loads = 0;
		session.setDeferredExtensionLoader(async () => {});
		session.loadDeferredExtensions = () => {
			loads++;
			if (loads === 1) return Promise.resolve();
			current = false;
			return Promise.reject(new Error("preparation failed"));
		};
		await expect(
			session.sendCustomMessage(
				{ customType: "probe-turn", content: "probe", display: false, attribution: "agent" },
				{ triggerTurn: true, isCurrent: () => current },
			),
		).rejects.toThrow("preparation failed");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		expect(customTypes(session.messages)).not.toContain("probe-turn");
	});

	it("starts no turn for a message whose sender stops wanting it while its turn observer starts", async () => {
		const { session, mock } = await start();
		let current = true;
		session.setIrcWakeTurnObserver(() => {
			current = false;
			return undefined;
		});
		expect(
			await session.sendCustomMessage(
				{ customType: "probe-turn", content: "probe", display: false, attribution: "agent" },
				{ triggerTurn: true, isCurrent: () => current },
			),
		).toBe(false);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		expect(customTypes(session.messages)).not.toContain("probe-turn");
	});
});

describe("PromptOptions.onInputSettled", () => {
	it("reports a tagged prompt refused while the session is disposed as not reached, once", async () => {
		const { session } = await start();
		const settled: boolean[] = [];
		session.beginDispose();
		await expect(
			session.prompt("late input", {
				tag: TAG,
				throwOnDrop: true,
				onInputSettled: reached => settled.push(reached),
			}),
		).rejects.toThrow();
		expect(settled).toEqual([false]);
	});
});
