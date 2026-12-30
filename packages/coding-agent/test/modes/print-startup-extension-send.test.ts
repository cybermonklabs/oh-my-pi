import { afterEach, describe, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

/** A print-mode session stub whose extension sends from `session_start` and does not await it, as one that fires and forgets. */
function startupSendSession(
	path: string,
	session: {
		sendUserMessage: (content: string) => Promise<void>;
		prompt: (text: string) => Promise<void>;
		subscribe?: (listener: (event: AgentSessionEvent) => void) => () => void;
	},
): AgentSession {
	let actions: ExtensionActions | undefined;
	const runner = {
		initialize: (initialActions: ExtensionActions) => {
			actions = initialActions;
		},
		onError: () => {},
		emit: async (event: { type: string }) => {
			if (event.type === "session_start") actions!.sendUserMessage("from session_start");
		},
	};
	return {
		subscribe: () => () => {},
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(path),
		extensionRunner: runner,
		disableStopTimeTodoReminders: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		getLastAssistantMessage: () => undefined,
		dispose: async () => {},
		...session,
	} as unknown as AgentSession;
}

describe("print mode extension startup sends", () => {
	test("awaits a send made during session_start before the first prompt", async () => {
		using dir = TempDir.createSync("omp-print-startup-send-");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const events: string[] = [];
		const extensionSend = Promise.withResolvers<void>();
		const session = startupSendSession(dir.path(), {
			sendUserMessage: async content => {
				events.push(`send start: ${content}`);
				await extensionSend.promise;
				events.push(`send end: ${content}`);
			},
			prompt: async text => {
				events.push(`prompt: ${text}`);
			},
		});
		const run = runPrintMode(session, { mode: "text", messages: ["first prompt"] });
		await Bun.sleep(20);
		extensionSend.resolve();
		expect(await run).toBe(0);
		expect(events).toEqual([
			"send start: from session_start",
			"send end: from session_start",
			"prompt: first prompt",
		]);
	});

	test("stops waiting for a send an input handler holds at --max-time and runs no prompt", async () => {
		using dir = TempDir.createSync("omp-print-startup-deadline-");
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		const held = Promise.withResolvers<void>();
		const prompts: string[] = [];
		const session = startupSendSession(dir.path(), {
			sendUserMessage: () => held.promise,
			prompt: async text => {
				prompts.push(text);
			},
		});
		try {
			const run = runPrintMode(session, { mode: "text", messages: ["first prompt"], deadline: Date.now() + 50 });
			expect(await Promise.race([run, Bun.sleep(2000).then(() => "still waiting")])).toBe(1);
		} finally {
			held.resolve();
		}
		expect(prompts).toEqual([]);
		expect(stderr.join("")).toContain("--max-time reached before the extension sends made at startup ended");
	});

	test("JSON mode reports the events of a turn a session_start send ran", async () => {
		using dir = TempDir.createSync("omp-print-startup-json-");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const written: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string, callback?: (error?: Error) => void) => {
			written.push(String(chunk));
			callback?.();
			return true;
		}) as typeof process.stdout.write);
		const listeners: ((event: AgentSessionEvent) => void)[] = [];
		const runTurn = async (text: string, tag?: string): Promise<void> => {
			const message = { role: "user", content: text, timestamp: Date.now(), ...(tag !== undefined && { tag }) };
			for (const listener of listeners) {
				listener({ type: "message_start", message } as AgentSessionEvent);
				listener({ type: "agent_end", messages: [message] } as AgentSessionEvent);
			}
		};
		const session = startupSendSession(dir.path(), {
			subscribe: listener => {
				listeners.push(listener);
				return () => {};
			},
			sendUserMessage: content => runTurn(content, "startup"),
			prompt: text => runTurn(text),
		});
		expect(await runPrintMode(session, { mode: "json", messages: ["first prompt"] })).toBe(0);
		const records = written
			.join("")
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as { type?: string; message?: { content?: unknown; tag?: string } });
		expect(
			records
				.filter(record => record.type === "message_start")
				.map(record => [record.message?.content, record.message?.tag]),
		).toEqual([
			["from session_start", "startup"],
			["first prompt", undefined],
		]);
		expect(records.filter(record => record.type === "agent_end")).toHaveLength(2);
	});
});
