import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { type AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import {
	assistantMessage,
	inlineExtensionRunner,
	messageTexts,
	stubTool,
	toolCallResponse,
	useSessionHarness,
} from "../helpers/agent-session-8";

/** The user texts that `manager` holds, each as often as it holds it. */
const userTexts = (manager: SessionManager): string[] =>
	manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? messageTexts([entry.message]) : [],
		);

const isAnswer = (message: AgentMessage): boolean => message.role === "assistant";

/** Stops the next flush of `manager` until `release` is called. */
function stallFlush(manager: SessionManager) {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const flush = manager.flush.bind(manager);
	vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
		reached.resolve();
		await released.promise;
		return flush();
	});
	return { reached: reached.promise, release: () => released.resolve() };
}

/** Another stored session of `manager`'s directory, with one turn, "other"; returns its file. */
async function storeOther(manager: SessionManager, answer: AgentMessage): Promise<string> {
	const other = SessionManager.create(manager.getCwd(), manager.getSessionDir());
	other.appendMessage({ role: "user", content: "other", timestamp: 1 });
	other.appendMessage(answer as Parameters<SessionManager["appendMessage"]>[0]);
	await other.flush();
	await other.close();
	return other.getSessionFile()!;
}

/** The contents of the custom messages that `manager` holds, each as often as it holds it. */
const notes = (manager: SessionManager): unknown[] =>
	manager.getEntries().flatMap(entry => (entry.type === "custom_message" ? [entry.content] : []));

/** The texts of the live context, as a request would carry them. */
const liveTexts = (session: AgentSession): string[] => messageTexts(convertToLlm([...session.agent.state.messages]));

/** What the session file at `file` holds, by `read`. */
async function stored<T>(file: string, manager: SessionManager, read: (from: SessionManager) => T): Promise<T> {
	const reopened = await SessionManager.open(file, manager.getSessionDir());
	try {
		return read(reopened);
	} finally {
		await reopened.close();
	}
}

const occurrences = (text: string, marker: string): number => text.split(marker).length - 1;

/** How often the requests made after `from` carry `marker`, one count per request. */
const asked = (mock: MockModel, from: number, marker: string): number[] =>
	mock.calls.slice(from).map(call => occurrences(JSON.stringify(call.context.messages), marker));

type Leaving = "new" | "switch" | "failed switch" | "reload";

// If this regresses, what is sent while the store saves the outgoing session is answered from the old conversation and
// then stands in neither session, or is lost without a word to its sender.
describe("input and messages sent while the session is being left", () => {
	const harness = useSessionHarness();

	/** A stored session with one turn, "first", and another one to switch to. */
	async function answeredSession(name: string, extension?: (pi: ExtensionAPI) => void) {
		const manager = SessionManager.create(
			harness.cwd,
			path.join(harness.cwd, `sessions-${name.replaceAll(" ", "-")}`),
		);
		const extensionRunner = extension && (await inlineExtensionRunner(harness, manager, extension));
		const { session, mock } = harness.create({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: { handler: { content: ["answer"] } },
			config: extensionRunner ? { extensionRunner } : {},
		});
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		await session.prompt("first");
		await session.waitForIdle();
		await manager.flush();
		const own = manager.getSessionFile()!;
		const target = await storeOther(manager, session.agent.state.messages.find(isAnswer)!);
		return { manager, session, mock, dropped, own, target, calls: mock.calls.length };
	}

	// The mock model is in no registry, so a switch that does not keep the current model cannot restore it.
	const leave = (session: AgentSession, target: string, action: Leaving): Promise<unknown> =>
		({
			new: () => session.newSession(),
			switch: () => session.switchSession(target, { keepModel: true }),
			"failed switch": () => session.switchSession(target).catch(() => false),
			reload: () => session.reload(),
		})[action]();

	it.each(["new", "switch", "failed switch", "reload"] as const)(
		"refuses a prompt, a steer and a follow-up, and their text goes back: %s",
		async action => {
			const { manager, session, mock, dropped, target, calls } = await answeredSession(`refused ${action}`);
			const { reached, release } = stallFlush(manager);
			const left = leave(session, target, action);
			await reached;
			const answers = await Promise.all([
				session.prompt("second", { throwOnDrop: true }).catch((error: unknown) => error),
				session.sendUserMessage("sent", { deliverAs: "followUp" }).catch((error: unknown) => error),
				session.steer("steered").catch((error: unknown) => error),
				session.followUp("followed").catch((error: unknown) => error),
			]);
			release();
			await left;
			await session.waitForIdle();
			await manager.flush();

			expect(answers).toEqual([
				expect.any(PromptDroppedError),
				expect.any(PromptDroppedError),
				undefined,
				undefined,
			]);
			expect(dropped).toEqual(["second", "steered", "followed"]);
			const before = { new: [], switch: ["other"], "failed switch": ["first"], reload: ["first"] }[action];
			expect({ stored: userTexts(manager), calls: mock.calls.length - calls }).toEqual({ stored: before, calls: 0 });

			await session.prompt("again");
			await session.waitForIdle();
			expect(userTexts(manager)).toEqual([...before, "again"]);
			expect(mock.calls.length - calls).toBe(1);
		},
		30_000,
	);

	const refusal = (sent: Promise<unknown>): Promise<string> =>
		sent.then(
			() => "sent",
			(error: Error) => error.name,
		);

	it.each(["new", "switch", "failed switch", "reload"] as const)(
		"rejects a steer and a follow-up whose sender asks for it, once their text went back: %s",
		async action => {
			const { manager, session, dropped, target } = await answeredSession(`rejected ${action}`);
			const { reached, release } = stallFlush(manager);
			const left = leave(session, target, action);
			await reached;
			const order: string[] = [];
			session.setPromptDropped(prompt => {
				dropped.push(prompt.text);
				order.push(`back ${prompt.text}`);
			});
			const sends = [
				["steer", session.steer("steer", undefined, { throwOnDrop: true })],
				["follow-up", session.followUp("follow-up", undefined, { throwOnDrop: true })],
				// A mode's hidden kickoff belongs to nobody's editor.
				["kickoff", session.followUp("kickoff", undefined, { synthetic: true, throwOnDrop: true })],
			] as const;
			const answers = await Promise.all(
				sends.map(async ([name, sent]) => {
					const answer = await refusal(sent);
					order.push(`rejected ${name}`);
					return answer;
				}),
			);
			release();
			await left;
			await session.waitForIdle();
			expect(answers).toEqual(["PromptDroppedError", "PromptDroppedError", "PromptDroppedError"]);
			expect(dropped).toEqual(["steer", "follow-up"]);
			for (const name of ["steer", "follow-up"]) {
				expect(order.indexOf(`back ${name}`)).toBeLessThan(order.indexOf(`rejected ${name}`));
			}
			expect(liveTexts(session).join()).not.toContain("kickoff");
			expect(session.queuedMessageCount).toBe(0);
		},
	);

	/** An ACP client of `session` that only listens; `ask` resolves to the stop reason, the error or "no answer". */
	async function acpClient(session: AgentSession) {
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(connection, async () => session);
		const { sessionId } = await acp.newSession({ cwd: harness.cwd, mcpServers: [] });
		const ask = (text: string): Promise<string> =>
			Promise.race([
				acp.prompt({ sessionId, prompt: [{ type: "text", text }] }).then(
					answer => String(answer.stopReason),
					(error: Error) => error.message,
				),
				Bun.sleep(3_000).then(() => "no answer"),
			]);
		return { ask, [Symbol.asyncDispose]: () => acp.dispose() };
	}

	it("fails each ACP prompt once the session is being closed", async () => {
		const { session } = await answeredSession("acp closing");
		await using client = await acpClient(session);
		session.beginDispose();
		expect(await client.ask("refused")).toBe("Prompt dropped before provider dispatch.");
		expect(await client.ask("next")).toBe("Prompt dropped before provider dispatch.");
	});

	// If this regresses, the editor waits for an answer that never comes, and every later prompt waits behind it.
	it.each(["new", "switch", "failed switch", "reload"] as const)(
		"fails an ACP prompt and answers the next one: %s",
		async action => {
			const { manager, session, target } = await answeredSession(`acp ${action}`);
			await using client = await acpClient(session);
			const { reached, release } = stallFlush(manager);
			const left = leave(session, target, action);
			await reached;
			// Refused at once, not at the end of the change.
			expect(await client.ask("refused")).toBe("Prompt dropped before provider dispatch.");
			release();
			await left;
			expect(await client.ask("next")).toBe("end_turn");
			expect(userTexts(manager).filter(text => text === "refused" || text === "next")).toEqual(["next"]);
		},
	);

	// If this regresses, a bridge that relays a person's text reads `prompt` and tells them that it was sent.
	it.each(["new", "switch", "failed switch", "reload"] as const)(
		"rejects text that an extension relays as typed input: %s",
		async action => {
			const { manager, session, target } = await answeredSession(`relayed ${action}`);
			const { reached, release } = stallFlush(manager);
			const left = leave(session, target, action);
			await reached;
			const answer = await sendSessionUserInput(session, "relayed", { origin: "outside" }).catch(
				(error: Error) => error.message,
			);
			release();
			await left;
			expect(answer).toBe("The session changed while processing extension input.");
			expect(userTexts(manager)).not.toContain("relayed");
		},
	);

	it.each([
		["new", 1],
		["switch", 1],
		["failed switch", 0],
		["reload", 0],
	] as const)("tells the sender of a message that asks for a turn when it is dropped: %s", async (action, drops) => {
		const { manager, session, mock, target, calls } = await answeredSession(`told ${action}`);
		const { reached, release } = stallFlush(manager);
		const left = leave(session, target, action);
		await reached;
		const onDropped = vi.fn();
		const message = { customType: "note", content: "ASKS", display: true, attribution: "agent" } as const;
		await session.sendCustomMessage(message, { triggerTurn: true, onDropped });
		expect(onDropped).not.toHaveBeenCalled();
		release();
		await left;
		await session.waitForIdle();
		expect(onDropped).toHaveBeenCalledTimes(drops);
		expect(asked(mock, calls, "ASKS")).toEqual(drops ? [] : [1]);
	});

	// If this regresses, a `/schedule` prompt that comes due while the session is left runs in the session that is
	// opened and again later in its own, or runs twice in a session that is reloaded.
	it.each(["new", "switch", "reload"] as const)(
		"leaves a scheduled prompt that comes due to its own session: %s",
		async action => {
			const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, `sessions-scheduled-${action}`));
			const { session, mock } = harness.create({
				sessionManager: manager,
				mock: { handler: { content: ["answer"] } },
			});
			await session.prompt("first");
			await session.waitForIdle();
			session.scheduledPrompts.add("scheduled", Date.now() - 1);
			await manager.flush();
			const own = manager.getSessionFile()!;
			const target = await storeOther(manager, session.agent.state.messages.find(isAnswer)!);

			const { reached, release } = stallFlush(manager);
			const calls = mock.calls.length;
			const left = {
				new: () => session.newSession(),
				switch: () => session.switchSession(target, { keepModel: true }),
				reload: () => session.reload(),
			}[action]();
			await reached;
			session.scheduledPrompts.start();
			await Bun.sleep(20);
			const early = mock.calls.length - calls;
			release();
			await left;
			let opened: string[] | undefined;
			if (action !== "reload") {
				await Bun.sleep(20);
				await session.waitForIdle();
				opened = userTexts(manager);
				await session.switchSession(own, { keepModel: true });
			}
			while (session.scheduledPrompts.prompts.length > 0) await Bun.sleep(5);
			await session.waitForIdle();
			expect({ early, opened, own: userTexts(manager), calls: mock.calls.length - calls }).toEqual({
				early: 0,
				opened: { new: [], switch: ["other"], reload: undefined }[action],
				own: ["first", "scheduled"],
				calls: 1,
			});
		},
	);

	// If this regresses, the result of a `/tan` or of a job that ends while the session is left stands in the session
	// that is opened, or a turn on the outgoing conversation is asked for and recorded nowhere.
	it.each(["new", "switch", "failed switch", "reload"] as const)(
		"stores a message without a turn at once and gives one that asks for a turn no other session's: %s",
		async action => {
			const { manager, session, mock, own, target, calls } = await answeredSession(`own ${action}`);
			const { reached, release } = stallFlush(manager);
			const left = leave(session, target, action);
			await reached;
			const note = (content: string) => ({ customType: "note", content, display: false });
			const started: boolean[] = await Promise.all([
				session.sendCustomMessage(note("plain")),
				session.sendCustomMessage(note("plain steer"), { deliverAs: "steer" }),
				session.sendCustomMessage(note("plain next turn"), { deliverAs: "nextTurn" }),
			]);
			const atOnce = notes(manager);
			started.push(
				...(await Promise.all([
					session.sendCustomMessage(note("asks for a turn"), { triggerTurn: true }),
					session.sendCustomMessage(note("aside"), { deliverAs: "aside" }),
					session.sendCustomMessage(note("next turn"), { deliverAs: "nextTurn", triggerTurn: true }),
				])),
			);
			release();
			await left;
			await session.waitForIdle();
			await manager.flush();

			const plain = ["plain", "plain steer", "plain next turn"];
			const asking = ["asks for a turn", "aside", "next turn"];
			const goesOn = action === "reload" || action === "failed switch";
			expect({ started, atOnce }).toEqual({ started: [false, false, false, false, false, false], atOnce: plain });
			expect(notes(manager)).toEqual(goesOn ? [...plain, ...asking] : []);
			expect(await stored(own, manager, notes)).toEqual(goesOn ? [...plain, ...asking] : plain);
			const requests = mock.calls.slice(calls).map(call => JSON.stringify(call.context.messages));
			expect(requests.length > 0).toBe(goesOn);
			for (const content of asking) {
				expect(occurrences(requests.at(-1) ?? "", `"${content}"`)).toBe(goesOn ? 1 : 0);
			}
		},
		30_000,
	);

	// The extension sends its message again at each heartbeat while the session is idle and has nothing pending, until it
	// sees the message's `message_end`. If this regresses, a reload stores it once per heartbeat.
	it.each(["new", "switch", "reload"] as const)(
		"takes a message that an extension offers at every heartbeat at most once: %s",
		async action => {
			const { manager, session, mock, own, target, calls } = await answeredSession(`heartbeat ${action}`);
			let seen = false;
			session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "custom") seen = true;
			});
			const answers: boolean[] = [];
			const heartbeat = async (): Promise<void> => {
				if (seen || session.isStreaming || session.queuedMessageCount > 0) return;
				answers.push(
					await session.sendCustomMessage(
						{ customType: "envoy", content: "DELIVERY", display: true, attribution: "agent" },
						{ deliverAs: "aside", triggerTurn: true },
					),
				);
			};
			const { reached, release } = stallFlush(manager);
			const left = leave(session, target, action);
			await reached;
			for (let beat = 0; beat < 3; beat++) await heartbeat();
			expect(answers).toEqual([false]);
			release();
			await left;
			if (action === "reload") for (let beat = 0; beat < 3; beat++) await heartbeat();
			await session.waitForIdle();
			await manager.flush();

			const expected = action === "reload" ? ["DELIVERY"] : [];
			expect(answers).toEqual([false]);
			expect(notes(manager)).toEqual(expected);
			expect(await stored(own, manager, notes)).toEqual(expected);
			expect(asked(mock, calls, "DELIVERY")).toEqual(action === "reload" ? [1] : []);
		},
		30_000,
	);

	// If this regresses, a hook of the opened session hangs the switch, gets an exception, or its turn runs before the
	// switch is final.
	it.each(["switch", "failed switch"] as const)(
		"keeps what a hook of the opened session sends for its end: %s",
		async action => {
			let early: number | undefined;
			const answers: unknown[] = [];
			const { manager, session, mock, dropped, own, target, calls } = await answeredSession(`hook ${action}`, pi => {
				pi.on("session_switch", async () => {
					answers.push(
						await session.sendCustomMessage(
							{ customType: "hook", content: "HOOK_ASIDE", display: false },
							{ deliverAs: "aside" },
						),
						await session.sendCustomMessage(
							{ customType: "hook", content: "HOOK_TURN", display: false },
							{ triggerTurn: true },
						),
						await session.prompt("hook prompt", { streamingBehavior: "followUp", throwOnDrop: true }),
						await session.sendUserMessage("hook follow-up", { deliverAs: "followUp" }),
					);
				});
			});
			session.setSessionSwitchReconciler(async () => {
				await Bun.sleep(5);
				early ??= mock.calls.length - calls;
			});
			if (action === "failed switch") {
				// The last step that can still undo the switch.
				vi.spyOn(manager, "commitSessionClaim").mockImplementationOnce(() => {
					throw new Error("claim lost");
				});
			}
			const switched = await session.switchSession(target, { keepModel: true }).catch(() => "undone");
			await session.waitForIdle();
			await manager.flush();

			// The hooks of a switch run once it has committed (INFRA-10348): a switch undone at its last step runs none.
			expect(answers).toEqual(action === "switch" ? [false, false, true, undefined] : []);
			expect(early).toBe(0);
			const sent = ["HOOK_ASIDE", "HOOK_TURN", "hook prompt", "hook follow-up"];
			const last = JSON.stringify(mock.calls.slice(calls).at(-1)?.context.messages ?? []);
			if (action === "switch") {
				expect(switched).toBe(true);
				for (const text of sent) expect(occurrences(last, text)).toBe(1);
				expect(userTexts(manager).sort()).toEqual(["hook follow-up", "hook prompt", "other"]);
				expect(await stored(own, manager, userTexts)).toEqual(["first"]);
				expect(dropped).toEqual([]);
			} else {
				expect(switched).toBe("undone");
				expect(mock.calls).toHaveLength(calls);
				expect(userTexts(manager)).toEqual(["first"]);
				expect(notes(manager)).toEqual([]);
				expect(dropped).toEqual([]);
			}
		},
		30_000,
	);

	// If this regresses, a prompt runs in the session a switch opens and gets its answer after the switch was undone.
	it("refuses a prompt until the switch can no longer be undone", async () => {
		const { manager, session, mock, dropped, target, calls } = await answeredSession("final");
		let refused: unknown;
		session.setSessionSwitchReconciler(async () => {
			// The agent is connected again here. Its sender is no hook of the switch.
			sendFromOutside.resolve();
			await sentFromOutside.promise;
		});
		const sendFromOutside = Promise.withResolvers<void>();
		const sentFromOutside = Promise.withResolvers<void>();
		const outside = sendFromOutside.promise.then(async () => {
			refused = await session.prompt("second", { throwOnDrop: true }).catch((error: unknown) => error);
			sentFromOutside.resolve();
		});
		vi.spyOn(manager, "commitSessionClaim").mockImplementationOnce(() => {
			throw new Error("claim lost");
		});
		await expect(session.switchSession(target, { keepModel: true })).rejects.toThrow("claim lost");
		await outside;
		await session.waitForIdle();
		expect(refused).toBeInstanceOf(PromptDroppedError);
		expect(dropped).toEqual(["second"]);
		expect(mock.calls).toHaveLength(calls);
		expect(userTexts(manager)).toEqual(["first"]);
	}, 30_000);

	// If this regresses, a command that finishes while a switch is under way loses its output when the switch is undone.
	it("records the output of a `!` command that ends during a switch that is undone", async () => {
		const { manager, session, target, own } = await answeredSession("command");
		const finish = Promise.withResolvers<void>();
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
			await finish.promise;
			return {
				output: "COMMAND_OUTPUT",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 14,
				outputLines: 1,
				outputBytes: 14,
			};
		});
		const command = session.executeBash("slow");
		session.setSessionSwitchReconciler(async () => {
			finish.resolve();
			await Bun.sleep(5);
		});
		vi.spyOn(manager, "commitSessionClaim").mockImplementationOnce(() => {
			throw new Error("claim lost");
		});
		await expect(session.switchSession(target, { keepModel: true })).rejects.toThrow("claim lost");
		await command;
		await session.waitForIdle();
		await manager.flush();
		const outputs = (from: SessionManager) =>
			from.getEntries().filter(entry => JSON.stringify(entry).includes("COMMAND_OUTPUT")).length;
		expect(outputs(manager)).toBe(1);
		expect(await stored(own, manager, outputs)).toBe(1);
		expect(
			session.agent.state.messages.filter(message => JSON.stringify(message).includes("COMMAND_OUTPUT")),
		).toHaveLength(1);
	}, 30_000);

	it("keeps a record the window held under the generation that an undone switch gave up", async () => {
		const { manager, session, target } = await answeredSession("held record");
		const inTarget = Promise.withResolvers<void>();
		const recorded = Promise.withResolvers<void>();
		session.setSessionSwitchReconciler(async () => {
			inTarget.resolve();
			await recorded.promise;
		});
		const outside = inTarget.promise.then(() => {
			session.recordIdle({
				make: () => session.agent.appendMessage({ role: "user", content: "HELD_RECORD", timestamp: 2 }),
				save: () => manager.appendMessage({ role: "user", content: "HELD_RECORD", timestamp: 2 }),
			});
			recorded.resolve();
		});
		vi.spyOn(manager, "commitSessionClaim").mockImplementationOnce(() => {
			throw new Error("claim lost");
		});
		await expect(session.switchSession(target, { keepModel: true })).rejects.toThrow("claim lost");
		await outside;
		expect(userTexts(manager)).toEqual(["first", "HELD_RECORD"]);
		expect(liveTexts(session)).toContain("HELD_RECORD");
	}, 30_000);

	// If this regresses, a job's result that comes while the target loads stands in the file but not in the live context
	// of a session whose switch was undone.
	it("keeps a message stored while the target loads in the live context when the switch is undone", async () => {
		const { manager, session, target } = await answeredSession("while loading");
		const load = manager.setSessionFile.bind(manager);
		vi.spyOn(manager, "setSessionFile").mockImplementationOnce(async (file, options) => {
			await session.sendCustomMessage({ customType: "note", content: "WHILE_LOADING", display: false });
			return load(file, options);
		});
		await expect(session.switchSession(target)).rejects.toThrow("Could not restore model");
		expect(notes(manager)).toEqual(["WHILE_LOADING"]);
		expect(liveTexts(session).filter(text => text === "WHILE_LOADING")).toHaveLength(1);
	}, 30_000);

	// If this regresses, a reload discards a peer's message, which only its own session can answer.
	it("delivers the messages of a peer that come before and during a reload once, in order, in one turn", async () => {
		const { manager, session, mock, calls } = await answeredSession("peer");
		const deliver = (body: string) =>
			session.deliverIrcMessage({ id: `irc-${body}`, from: "Peer", to: "Main", body, ts: Date.now() });
		await deliver("PEER_ONE");
		const { reached, release } = stallFlush(manager);
		const reloaded = session.reload();
		await reached;
		await deliver("PEER_TWO");
		const load = manager.setSessionFile.bind(manager);
		vi.spyOn(manager, "setSessionFile").mockImplementationOnce(async (file, options) => {
			await deliver("PEER_THREE");
			return load(file, options);
		});
		release();
		await reloaded;
		await session.waitForIdle();
		await manager.flush();
		const peers = manager.getEntries().flatMap(entry => {
			const found = /PEER_(ONE|TWO|THREE)/.exec(JSON.stringify(entry));
			return found ? [found[0]] : [];
		});
		expect(peers).toEqual(["PEER_ONE", "PEER_TWO", "PEER_THREE"]);
		expect(mock.calls.length - calls).toBe(1);
	}, 30_000);

	/** A `session_switch` hook that reloads the session it opens, once, and waits for that. */
	const reloadsOnce = (reload: () => Promise<unknown>) => {
		let left = 1;
		return (pi: ExtensionAPI): void => {
			pi.on("session_switch", async () => {
				if (left-- > 0) await reload();
			});
		};
	};

	// If this regresses, the model of the session that was opened reads and stores a message of the one that was left.
	it("gives a message of the session that was left no turn when a hook reloads the next one", async () => {
		let reload = async (): Promise<unknown> => undefined;
		const { manager, session, mock, own, target, calls } = await answeredSession(
			"nested reload",
			reloadsOnce(() => reload()),
		);
		reload = () => session.reload();
		const { reached, release } = stallFlush(manager);
		const left = session.switchSession(target, { keepModel: true });
		await reached;
		const onDropped = vi.fn();
		const message = { customType: "note", content: "ASKS", display: true, attribution: "agent" } as const;
		await session.sendCustomMessage(message, { deliverAs: "aside", triggerTurn: true, onDropped });
		release();
		expect(await left).toBe(true);
		await session.waitForIdle();
		await manager.flush();
		expect(onDropped).toHaveBeenCalledTimes(1);
		expect(asked(mock, calls, "ASKS")).toEqual([]);
		expect(notes(manager)).toEqual([]);
		expect(await stored(own, manager, notes)).toEqual([]);
	});

	it("keeps what waits for a turn when a hook reloads a session that is being reloaded", async () => {
		let reload = async (): Promise<unknown> => undefined;
		const { manager, session, mock, calls } = await answeredSession(
			"reload in a reload",
			reloadsOnce(() => reload()),
		);
		reload = () => session.reload();
		await session.deliverIrcMessage({ id: "irc-1", from: "Peer", to: "Main", body: "PEER_BEFORE", ts: Date.now() });
		const { reached, release } = stallFlush(manager);
		const left = session.reload();
		await reached;
		const message = { customType: "note", content: "ASKS", display: true, attribution: "agent" } as const;
		await session.sendCustomMessage(message, { triggerTurn: true });
		release();
		await left;
		await session.waitForIdle();
		await manager.flush();
		expect(notes(manager).filter(note => note === "ASKS")).toHaveLength(1);
		const peers = manager.getEntries().filter(entry => JSON.stringify(entry).includes("PEER_BEFORE"));
		expect(peers).toHaveLength(1);
		expect(JSON.stringify(mock.calls.slice(calls).at(-1)?.context.messages)).toContain("PEER_BEFORE");
	}, 30_000);

	// If this regresses, whoever waits for the end of the run stops before the turn that it still owes.
	it("ends a reloaded run only after the turn that a message sent meanwhile asks for", async () => {
		const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions-run-end"));
		const streaming = Promise.withResolvers<void>();
		const { session, mock } = harness.create({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: {
				handler: async (_context, options) => {
					if (mock.calls.length > 1) return { content: ["answer"] };
					const stopped = Promise.withResolvers<void>();
					options?.signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
					streaming.resolve();
					await stopped.promise;
					return { content: ["cut"] };
				},
			},
		});
		const callsAtEnd: number[] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") callsAtEnd.push(mock.calls.length);
		});
		const running = session.prompt("work").catch(() => undefined);
		await streaming.promise;
		const { reached, release } = stallFlush(manager);
		const left = session.reload();
		await reached;
		const message = { customType: "note", content: "ASKS", display: true, attribution: "agent" } as const;
		await session.sendCustomMessage(message, { triggerTurn: true });
		const runEnd = session.waitForRunEnd().then(() => mock.calls.length);
		release();
		await left;
		await running;
		expect(await runEnd).toBe(2);
		await session.waitForIdle();
		expect(callsAtEnd).toEqual([2]);
	});

	// If this regresses, a goal that goes over its budget while its session is left hangs the switch and the budget
	// command for good: the command holds the accounting that the switch waits for.
	it("does not hang on a goal's budget notice", async () => {
		const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions-goal"));
		const target = await storeOther(manager, assistantMessage("other answer"));
		const entered = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		const extensionRunner = await inlineExtensionRunner(harness, manager, pi => {
			pi.on("goal_updated", async event => {
				if (event.goal?.status !== "budget-limited") return;
				entered.resolve();
				await go.promise;
			});
		});
		const { session } = harness.create({ sessionManager: manager, config: { extensionRunner } });
		const goal = { id: "1", objective: "finish", status: "active", tokenBudget: 100, tokensUsed: 30 } as const;
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: { ...goal, timeUsedSeconds: 1, createdAt: 1, updatedAt: 1 },
		});
		await manager.ensureOnDisk();
		const accounting = Promise.withResolvers<void>();
		const abort = session.goalRuntime.onTaskAborted.bind(session.goalRuntime);
		vi.spyOn(session.goalRuntime, "onTaskAborted").mockImplementationOnce(options => {
			const waits = abort(options);
			accounting.resolve();
			return waits;
		});
		const budget = session.goalRuntime.onBudgetMutated(20);
		await entered.promise;
		const switched = session.switchSession(target, { keepModel: true });
		await accounting.promise;
		go.resolve();
		const outcome = Promise.all([budget, switched]).then(() => "both ended");
		expect(await Promise.race([outcome, Bun.sleep(5_000).then(() => "still waiting")])).toBe("both ended");
	});

	it("does not make /new wait for a tool that waits to submit input", async () => {
		const started = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		let refused: unknown;
		const submits: AgentTool = {
			...stubTool("submits"),
			execute: async (_id, _args, signal) => {
				signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
				started.resolve();
				await stopped.promise;
				refused = await session
					.sendUserMessage("from the tool", { deliverAs: "followUp" })
					.catch((error: unknown) => error);
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions-tool"));
		const { session } = harness.create({
			sessionManager: manager,
			tools: [submits],
			mock: { responses: [toolCallResponse("submits"), { content: ["answer"] }] },
		});
		const running = session.prompt("call the tool").catch(() => undefined);
		await started.promise;
		const outcome = await Promise.race([session.newSession(), Bun.sleep(5_000).then(() => "still waiting")]);
		expect(outcome).toBe(true);
		await running;
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});
});
