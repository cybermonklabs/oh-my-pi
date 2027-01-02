/**
 * `/goal` relayed by an extension through `pi.sendUserInput()` in a host with a goal controller (RPC mode):
 * the goal command runs on the controller, its objective is sent once with the input's tag, and the input keeps
 * the withdrawal and abort rules typed input has.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SendUserInputResult, WithdrawQueuedResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	headlessSlashCommandHost,
	sendSessionUserInput,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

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

/**
 * A session with an RPC goal controller, and the host that `sendUserInput` runs built-ins with, as RPC mode wires it.
 * @param options `holdInput`: an extension `input` handler holds each input until {@link releaseInput}
 */
async function start(options: { holdInput?: boolean } = {}) {
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const inputHeld = Promise.withResolvers<void>();
	const inputRelease = Promise.withResolvers<void>();
	const extensionRunner = options.holdInput
		? await h.extensions(pi => {
				pi.on("input", async () => {
					inputHeld.resolve();
					await inputRelease.promise;
				});
			}, sessionManager)
		: undefined;
	let stall: PromiseWithResolvers<void> | undefined;
	let stalled = Promise.withResolvers<void>();
	const created = h.create({
		sessionManager,
		extensionRunner,
		streamFn: async (model, context, streamOptions) => {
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
		send: (text: string): Promise<SendUserInputResult> => sendSessionUserInput(session, text, { tag: TAG }, host),
		/** Start a turn whose model call waits; the returned function lets it finish and waits for idle. */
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
