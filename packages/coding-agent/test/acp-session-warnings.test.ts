/**
 * An ACP client is shown every warning and error notice the session gives, whatever its source, as a message chunk of
 * its own: the editor has no other way to learn of it. An info notice stays off the wire.
 * - The mapper: a warning or error notice maps to one `agent_message_chunk` that carries its text after "Warning: " or
 *   "Error: "; an info notice maps to nothing (control: a `todo_auto_clear` event maps to one update).
 * - A real `AcpAgent.prompt` over a session whose every request fails: the run's terminal step that could not check
 *   whether the failed turn is saved (a spent retry budget's close saved it), or that knows it did not save it (the
 *   read of the stored branch's end was refused), tells the client. The control is the same run with nothing refused:
 *   the client gets the provider's error and no warning.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { dirname } from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import * as acpEventMapper from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { useKeptTurnSessions } from "./helpers/kept-turn-session";

const OVERLOAD = "503 service unavailable: overloaded_error";
const SPENT = `Retry budget exhausted after 1 retry: ${OVERLOAD}`;
const DENIED = "storage refused the terminal step's read";
const UNCONFIRMED = `The run ended, but the session could not confirm whether the failed turn (${SPENT}) was saved: ${DENIED}.`;
const UNREAD = `The run ended, but the session could not read the end of its saved conversation (${DENIED}). So it did not save the failed turn (${OVERLOAD}).`;

type Notice = Extract<AgentSessionEvent, { type: "notice" }>;

/** Each failed assistant turn's error in the branch of the session file `file`. */
async function failedTurnsOnDisk(file: string): Promise<(string | undefined)[]> {
	const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
	try {
		return reopened
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
					? [entry.message.errorMessage]
					: [],
			);
	} finally {
		await reopened.close();
	}
}

describe("ACP session warnings: the mapper", () => {
	it.each([
		{ level: "warning", source: "retry", prefix: "Warning: " },
		{ level: "warning", source: "compaction", prefix: "Warning: " },
		{ level: "warning", source: undefined, prefix: "Warning: " },
		{ level: "error", source: "bash", prefix: "Error: " },
		{ level: "error", source: undefined, prefix: "Error: " },
	] as const)(
		"sends a $level notice (source: $source) to the client as a message of its own",
		({ level, source, prefix }) => {
			const notice: Notice = { type: "notice", level, source, message: "The session could not save x: y." };
			const updates = acpEventMapper.mapAgentSessionEventToAcpSessionUpdates(notice, "acp-warnings");
			expect(updates).toEqual([
				{
					sessionId: "acp-warnings",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `${prefix}The session could not save x: y.` },
						messageId: expect.any(String),
					},
				},
			]);
			expect(acpEventMapper.noticeMessageText(notice)).toBe(`${prefix}The session could not save x: y.`);
		},
	);

	it("keeps an info notice off the wire (control: a todo_auto_clear event maps to one update)", () => {
		const notice: Notice = { type: "notice", level: "info", source: "prewalk", message: "Prewalk: injected nudge." };
		expect(acpEventMapper.mapAgentSessionEventToAcpSessionUpdates(notice, "acp-warnings")).toEqual([]);
		expect(
			acpEventMapper.mapAgentSessionEventToAcpSessionUpdates({ type: "todo_auto_clear" }, "acp-warnings"),
		).toHaveLength(1);
	});

	it("gives no client text for an info notice, to every path that sends notices", () => {
		const notice: Notice = { type: "notice", level: "info", source: "prewalk", message: "Prewalk: injected nudge." };
		expect(acpEventMapper.noticeMessageText(notice)).toBeUndefined();
	});

	it("gives each notice a message id of its own, so a client does not join it to the reply", () => {
		const notice: Notice = { type: "notice", level: "warning", source: "retry", message: "twice" };
		const ids = [1, 2].map(() => {
			const [notification] = acpEventMapper.mapAgentSessionEventToAcpSessionUpdates(notice, "acp-warnings");
			const update = notification?.update;
			return update?.sessionUpdate === "agent_message_chunk" ? update.messageId : undefined;
		});
		expect(ids[0]).toEqual(expect.any(String));
		expect(ids[1]).toEqual(expect.any(String));
		expect(ids[0]).not.toBe(ids[1]);
	});
});

describe("ACP session warnings: a run's terminal step over a real AcpAgent", () => {
	const sessions = useKeptTurnSessions();

	/**
	 * One ACP prompt on a session whose every request fails with {@link OVERLOAD}. `spent`: one retry, whose close
	 * saves the failed turn; with `refuse`, every read of the session inside the run's terminal step is refused (its
	 * check of whether the turn is saved reads the session's index of written turns), so it cannot check whether that
	 * turn is saved. `unread`: retry is off, and with `refuse` every reducer read inside the terminal step sees the
	 * history unloaded and is refused: the index answers from memory that the turn is not saved, then the read of the
	 * stored branch's end is refused, so the step does not save the turn.
	 */
	async function acpRun(kind: "spent" | "unread", refuse: boolean) {
		const agentDir = path.join(sessions.tempDir.path(), "acp-agent");
		await fs.promises.mkdir(agentDir, { recursive: true });
		setAgentDir(agentDir);
		await Settings.init({ agentDir, inMemory: true });
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings:
				kind === "spent" ? { "retry.modelFallback": false, "retry.maxRetries": 1 } : { "retry.enabled": false },
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "retry") notices.push(event.message);
		});
		let armed = false;
		let refused = 0;
		const terminalWrite = TurnRecovery.prototype.persistRunTerminalTurn;
		vi.spyOn(TurnRecovery.prototype, "persistRunTerminalTurn").mockImplementation(async function (
			this: TurnRecovery,
			message: AssistantMessage,
		) {
			armed = refuse;
			try {
				return await terminalWrite.call(this, message);
			} finally {
				armed = false;
			}
		});
		// The faults of `agent-session-retry-end-save-failures.test.ts`: `printSpentThenTerminal` for `spent`,
		// `runTailRun("all", false)` for `unread`.
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (armed && kind === "unread" ? false : isLoaded()));
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (!armed) return read(...args);
			refused++;
			throw new Error(DENIED);
		});
		const fromCut = manager.getBranchFromCut.bind(manager);
		vi.spyOn(manager, "getBranchFromCut").mockImplementation(((...args: unknown[]) => {
			if (!armed || kind !== "spent") return (fromCut as (...a: unknown[]) => unknown)(...args);
			refused++;
			throw new Error(DENIED);
		}) as never);
		const chunks: string[] = [];
		const traffic: string[] = [];
		const connection = {
			sessionUpdate: async (notification: { update: { sessionUpdate: string; content?: { text?: string } } }) => {
				traffic.push(notification.update.sessionUpdate);
				const text = notification.update.content?.text;
				if (notification.update.sessionUpdate === "agent_message_chunk" && text !== undefined) chunks.push(text);
			},
			extNotification: async (method: string) => {
				traffic.push(method);
			},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async () => session);
		const created = await agent.newSession({ cwd: sessions.tempDir.path(), mcpServers: [] });
		const response = await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Answer while the server is down" }],
		});
		await session.waitForIdle();
		await manager.flush();
		return {
			stopReason: response.stopReason,
			refused,
			notices,
			chunks,
			traffic,
			warnings: session.unsavedRecordWarnings,
			onDisk: await failedTurnsOnDisk(file),
		};
	}

	it("gives the client the provider's error and no warning when nothing is refused (control)", async () => {
		const run = await acpRun("spent", false);
		expect(run.refused).toBe(0);
		expect(run.onDisk).toEqual([OVERLOAD, SPENT]);
		expect(run.notices).toEqual([]);
		expect(run.chunks.some(text => text.includes(OVERLOAD))).toBe(true);
		expect(run.chunks.filter(text => text.startsWith("Warning: "))).toEqual([]);
	}, 30_000);

	it("tells the client the terminal step could not confirm the saved failed turn", async () => {
		const run = await acpRun("spent", true);
		expect(run.refused).toBeGreaterThan(0);
		// The close saved the failed turn; the terminal step could not see that it did.
		expect(run.onDisk).toEqual([OVERLOAD, SPENT]);
		expect(run.notices).toEqual([UNCONFIRMED]);
		expect(run.warnings).toBe(1);
		// The instrument sees the client's traffic: the provider's error reached it.
		expect(run.chunks.some(text => text.includes(OVERLOAD))).toBe(true);
		expect(run.chunks.filter(text => text.startsWith("Warning: "))).toEqual([`Warning: ${UNCONFIRMED}`]);
	}, 30_000);

	it("tells the client the terminal step did not save the failed turn", async () => {
		const run = await acpRun("unread", true);
		expect(run.refused).toBeGreaterThan(0);
		expect(run.onDisk).toEqual([]);
		expect(run.notices).toEqual([UNREAD]);
		expect(run.warnings).toBe(1);
		expect(run.chunks.some(text => text.includes(OVERLOAD))).toBe(true);
		expect(run.chunks.filter(text => text.startsWith("Warning: "))).toEqual([`Warning: ${UNREAD}`]);
	}, 30_000);

	it("saves the failed turn with retry off and gives the client no warning when nothing is refused (control)", async () => {
		const run = await acpRun("unread", false);
		expect(run.refused).toBe(0);
		expect(run.onDisk).toEqual([OVERLOAD]);
		expect(run.notices).toEqual([]);
		expect(run.chunks.some(text => text.includes(OVERLOAD))).toBe(true);
		expect(run.chunks.filter(text => text.startsWith("Warning: "))).toEqual([]);
	}, 30_000);
});
