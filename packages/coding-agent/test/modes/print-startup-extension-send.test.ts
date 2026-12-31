import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	createMockModel,
	type MockHandler,
	type MockModel,
	type MockResponse,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import type { ExtensionActions, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { type PrintModeOptions, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as telemetryExport from "../../src/telemetry-export";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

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
		sends: new ExtensionSendQueue(),
	};
	return {
		subscribe: () => () => {},
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(path),
		extensionRunner: runner,
		discoverStartupSkillPaths: async () => {},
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

describe("print mode extension startup with a real session", () => {
	const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
	const STOPPED = "--max-time reached before the extension input was sent.";
	const conflictingYield: MockResponse = {
		content: [{ type: "toolCall", name: "yield", arguments: { data: { answer: "1" }, error: "both" } }],
	};
	const heldTurn: MockHandler = () => ({ content: ["working"], delayMs: 120_000 });

	interface RealRun {
		session: AgentSession;
		mock: MockModel;
		stdout: string[];
		stderr: string[];
		/** Settles with the run's exit code, or "still waiting" 30 s after the run began. */
		run: (options: Omit<PrintModeOptions, "mode"> & { mode?: PrintModeOptions["mode"] }) => Promise<number | string>;
	}

	const cleanups: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	}, 60_000);

	async function realRun(
		handler: MockHandler,
		extension: ExtensionFactory,
		options: { agentDeadline?: number; outputSchema?: unknown } = {},
	): Promise<RealRun> {
		registerMockApi();
		const dir = TempDir.createSync("omp-print-startup-real-");
		const auth = await AuthStorage.create(":memory:");
		cleanups.push(() => dir.remove());
		cleanups.push(() => auth.close());
		auth.keys.setRuntime("mock", "test-key");
		vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
		const stdout: string[] = [];
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		vi.spyOn(process.stdout, "write").mockImplementation(((...args: unknown[]) => {
			if (typeof args[0] === "string") stdout.push(args[0]);
			const last = args.at(-1);
			if (typeof last === "function") last();
			return true;
		}) as typeof process.stdout.write);
		const mock = createMockModel({ handler });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
			sessionManager: SessionManager.inMemory(dir.path()),
			settings: Settings.isolated({ "retry.enabled": false, "compaction.enabled": false }),
			model: mock.model,
			toolNames: [],
			extensions: [extension],
			deadline: options.agentDeadline,
			...(options.outputSchema !== undefined && {
				outputSchema: options.outputSchema,
				outputSchemaMode: "strict" as const,
				requireYieldTool: true,
			}),
		});
		cleanups.push(() => session.dispose());
		return {
			session,
			mock,
			stdout,
			stderr,
			run: printOptions =>
				Promise.race([
					runPrintMode(session, { mode: "text", ...printOptions }),
					Bun.sleep(30_000).then(() => "still waiting"),
				]),
		};
	}

	/** An `input` hook that holds every send until the test releases it. */
	function heldInput() {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(() => release.resolve());
		const hold = async (): Promise<undefined> => {
			entered.resolve();
			await release.promise;
			return undefined;
		};
		return { entered: entered.promise, release: () => release.resolve(), hold };
	}

	test("P1: --max-time covers a session_start handler that awaits a send an input hook holds", async () => {
		const held = heldInput();
		const deadline = Date.now() + 300;
		let sent: Promise<unknown> | undefined;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("input", held.hold);
				pi.on("session_start", async () => {
					sent = pi.sendUserInput("held at startup").catch((error: unknown) => error);
					await sent;
				});
			},
			{ agentDeadline: deadline },
		);
		expect(await run({ messages: ["first prompt"], deadline })).toBe(1);
		expect(stderr.join("")).toContain("--max-time reached before the extension sends made at startup ended");
		held.release();
		expect(((await sent) as Error).message).toBe(STOPPED);
		expect(mock.calls).toHaveLength(0);
	}, 60_000);

	test.each(["text", "schema", "json-schema"] as const)(
		"P2: past --max-time a held startup turn does not keep a %s run from teardown",
		async kind => {
			const outputSchema = kind === "text" ? undefined : SCHEMA;
			const { mock, run } = await realRun(
				heldTurn,
				pi => {
					pi.on("session_start", () => {
						void pi.sendUserInput("startup task").catch(() => {});
					});
				},
				{ outputSchema },
			);
			const mode = kind === "json-schema" ? "json" : "text";
			expect(await run({ mode, messages: ["first prompt"], deadline: Date.now() + 300, outputSchema })).toBe(1);
			expect(mock.calls).toHaveLength(1);
		},
		60_000,
	);

	test("P3: a fire-and-forget startup send an input hook releases during teardown never runs", async () => {
		const held = heldInput();
		let sent: Promise<unknown> | undefined;
		const { session, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("input", held.hold);
				pi.on("session_start", () => {
					sent = pi.sendUserInput("/rename renamed at startup").catch((error: unknown) => error);
				});
			},
		);
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args) => {
			held.release();
			await Bun.sleep(10);
			return dispose(...args);
		});
		expect(await run({ messages: ["first prompt"], deadline: Date.now() + 300 })).toBe(1);
		expect(((await sent) as Error).message).toBe(STOPPED);
		expect(session.sessionName).toBeUndefined();
	}, 60_000);

	test("P4: invalid yields a startup turn sends do not stop the command-line prompt's structured result", async () => {
		let calls = 0;
		const { mock, stdout, run } = await realRun(
			() =>
				++calls <= 6
					? conflictingYield
					: { content: [{ type: "toolCall", name: "yield", arguments: { data: { answer: "42" } } }] },
			pi => {
				pi.on("session_start", async () => {
					await pi.sendUserInput("startup task");
				});
			},
			{ outputSchema: SCHEMA },
		);
		expect(await run({ messages: ["first prompt"], outputSchema: SCHEMA, outputSchemaMode: "strict" })).toBe(0);
		expect(stdout.join("")).toContain('{"answer":"42"}');
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain("first prompt");
	}, 60_000);

	test("P5: a session_start handler that holds the event loop past --max-time runs no send and fails the run", async () => {
		let deadline = Number.POSITIVE_INFINITY;
		let sent: Promise<unknown> | undefined;
		const { session, mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", () => {
					// Busy past the deadline: its timer has not fired when the send starts, nor when startup ends.
					while (Date.now() <= deadline + 20) {}
					sent = pi.sendUserInput("/rename renamed at startup").catch((error: unknown) => error);
				});
			},
		);
		deadline = Date.now() + 200;
		expect(await run({ messages: ["first prompt"], deadline })).toBe(1);
		expect(stderr.join("")).toContain("--max-time reached before the extension sends made at startup ended");
		expect(((await sent) as Error).message).toBe(STOPPED);
		expect(session.sessionName).toBeUndefined();
		expect(mock.calls).toHaveLength(0);
	}, 60_000);

	test("P6: a startup send held past --max-time stays stopped when the clock later reads earlier", async () => {
		const held = heldInput();
		let sent: Promise<unknown> | undefined;
		const { session, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("input", held.hold);
				pi.on("session_start", () => {
					sent = pi.sendUserInput("/rename renamed at startup").catch((error: unknown) => error);
				});
			},
		);
		const now = Date.now;
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args) => {
			// The run has reported the timeout: turn the clock back before the held send goes on.
			vi.spyOn(Date, "now").mockImplementation(() => now() - 10_000);
			held.release();
			await sent;
			return dispose(...args);
		});
		expect(await run({ messages: ["first prompt"], deadline: Date.now() + 300 })).toBe(1);
		expect(stderr.join("")).toContain("--max-time reached before the extension sends made at startup ended");
		expect(((await sent) as Error).message).toBe(STOPPED);
		expect(session.sessionName).toBeUndefined();
	}, 60_000);

	test("P7: a deadline already past cuts the startup of a session with extensions, also when no handler sends", async () => {
		let started = false;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", async () => {
					await Promise.resolve();
					started = true;
				});
			},
		);
		const exitCode = await run({ messages: ["first prompt"], deadline: Date.now() - 1 });
		const outcome = { exitCode, timeout: stderr.join("").includes("made at startup"), modelCalls: mock.calls.length };
		expect(outcome).toEqual({ exitCode: 1, timeout: true, modelCalls: 0 });
		// Initialization goes on unobserved past the cut; the handler still ran before teardown.
		expect(started).toBe(true);
	}, 60_000);

	test("P8: a deadline already past stops a startup send and fails the run", async () => {
		let sent: Promise<unknown> | undefined;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", () => {
					sent = pi.sendUserInput("startup task").catch((error: unknown) => error);
				});
			},
		);
		expect(await run({ messages: ["first prompt"], deadline: Date.now() - 1 })).toBe(1);
		expect(stderr.join("")).toContain("--max-time reached before the extension sends made at startup ended");
		expect(((await sent) as Error).message).toBe(STOPPED);
		expect(mock.calls).toHaveLength(0);
	}, 60_000);

	test("P9: --max-time that passes while a busy session_start handler sends nothing fails the run", async () => {
		let deadline = 0;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", () => {
					while (Date.now() <= deadline + 5) {}
				});
			},
		);
		deadline = Date.now() + 100;
		const exitCode = await run({ messages: ["first prompt"], deadline });
		const outcome = { exitCode, timeout: stderr.join("").includes("made at startup"), modelCalls: mock.calls.length };
		expect(outcome).toEqual({ exitCode: 1, timeout: true, modelCalls: 0 });
	}, 60_000);

	test("P10: a startup send stopped at --max-time keeps the command-line prompt out when the clock later reads earlier", async () => {
		let deadline = 0;
		let stoppedWith: unknown;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", async () => {
					while (Date.now() <= deadline + 5) {}
					stoppedWith = await pi.sendUserInput("startup task").catch((error: unknown) => error);
					const now = Date.now;
					vi.spyOn(Date, "now").mockImplementation(() => now() - 20_000);
				});
			},
		);
		deadline = Date.now() + 100;
		const exitCode = await run({ messages: ["first prompt"], deadline });
		expect((stoppedWith as Error).message).toBe(STOPPED);
		const outcome = { exitCode, timeout: stderr.join("").includes("made at startup"), modelCalls: mock.calls.length };
		expect(outcome).toEqual({ exitCode: 1, timeout: true, modelCalls: 0 });
	}, 60_000);

	test("P11: --max-time that fires while an async session_start handler still runs fails the run", async () => {
		let deadline = 0;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", async () => {
					// Real timers on purpose: print mode's own --max-time timer must fire while this handler still waits.
					const release = Bun.sleep(Math.max(1, deadline + 10 - Date.now()));
					while (Date.now() <= deadline + 30) {}
					await release;
				});
			},
		);
		deadline = Date.now() + 100;
		const exitCode = await run({ messages: ["first prompt"], deadline });
		const outcome = { exitCode, timeout: stderr.join("").includes("made at startup"), modelCalls: mock.calls.length };
		expect(outcome).toEqual({ exitCode: 1, timeout: true, modelCalls: 0 });
	}, 60_000);

	test("P12: a deadline already past fails the run when extension initialization rejects", async () => {
		const { session, mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			() => {},
		);
		vi.spyOn(session.extensionRunner!, "initialize").mockImplementationOnce(() => {
			throw new Error("fixture init failure");
		});
		const exitCode = await run({ messages: ["first prompt"], deadline: Date.now() - 1 });
		const outcome = { exitCode, timeout: stderr.join("").includes("made at startup"), modelCalls: mock.calls.length };
		expect(outcome).toEqual({ exitCode: 1, timeout: true, modelCalls: 0 });
	}, 60_000);

	test("P13: a held startup send an input hook releases just after --max-time still stops", async () => {
		let deadline = 0;
		let sent: Promise<unknown> | undefined;
		const { session, mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("input", async () => {
					// Real timers on purpose: print mode's own --max-time timer must fire while this hook still holds the send.
					const release = Bun.sleep(Math.max(1, deadline + 10 - Date.now()));
					while (Date.now() <= deadline + 30) {}
					await release;
					const now = Date.now;
					vi.spyOn(Date, "now").mockImplementation(() => now() - 20_000);
					return undefined;
				});
				pi.on("session_start", () => {
					sent = pi.sendUserInput("/rename renamed just after the deadline").catch((error: unknown) => error);
				});
			},
		);
		deadline = Date.now() + 100;
		const exitCode = await run({ messages: ["first prompt"], deadline });
		const result = await sent;
		expect({
			exitCode,
			timeout: stderr.join("").includes("made at startup"),
			modelCalls: mock.calls.length,
			sendStop: result instanceof Error ? result.message : result,
			name: session.sessionName,
		}).toEqual({ exitCode: 1, timeout: true, modelCalls: 0, sendStop: STOPPED, name: undefined });
	}, 60_000);

	test("P14: a send a session_start handler defers to the next tick stops on a deadline already past", async () => {
		const sent = Promise.withResolvers<unknown>();
		const { session, mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", () => {
					setImmediate(() => {
						pi.sendUserInput("/rename renamed on the next tick").then(sent.resolve, sent.resolve);
					});
				});
			},
		);
		const exitCode = await run({ messages: ["first prompt"], deadline: Date.now() - 1 });
		expect(((await sent.promise) as Error).message).toBe(STOPPED);
		expect({
			exitCode,
			timeout: stderr.join("").includes("made at startup"),
			modelCalls: mock.calls.length,
			name: session.sessionName,
		}).toEqual({ exitCode: 1, timeout: true, modelCalls: 0, name: undefined });
	}, 60_000);

	test("P15: input a command-line turn sends after startup is not a startup send", async () => {
		let sent: Promise<unknown> | undefined;
		const { session, mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("agent_start", async () => {
					sent = pi.sendUserInput(" ").catch((error: unknown) => error);
					await sent;
				});
			},
		);
		const exitCode = await run({ messages: ["first prompt"] });
		expect(await sent).toMatchObject({ handled: "command" });
		expect({
			exitCode,
			timeout: stderr.join("").includes("made at startup"),
			modelCalls: mock.calls.length,
			name: session.sessionName,
		}).toEqual({ exitCode: 0, timeout: false, modelCalls: 1, name: undefined });
	}, 60_000);

	test("P16: no command-line prompt goes in when the agent deadline stops a running startup turn", async () => {
		// The agent takes its deadline when the session is built. Set it far out, then move the clock on so the run
		// starts 600 ms before it however long the build took: the deadline must stop a startup turn that runs.
		const deadline = Date.now() + 60_000;
		const { session, mock, stderr, run } = await realRun(
			heldTurn,
			pi => {
				pi.on("session_start", () => {
					void pi.sendUserInput("startup task").catch(() => {});
				});
			},
			{ agentDeadline: deadline },
		);
		const now = Date.now;
		const offset = deadline - 600 - now();
		vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
		const prompt = vi.spyOn(session, "prompt");
		const exitCode = await run({ messages: ["first prompt"], deadline });
		const prompts = prompt.mock.calls.map(([text]) => text);
		expect({
			exitCode,
			timeout: stderr.join("").includes("made at startup"),
			modelCalls: mock.calls.length,
			prompts,
		}).toEqual({ exitCode: 1, timeout: true, modelCalls: 1, prompts: ["startup task"] });
	}, 60_000);

	test("P17: a stopped startup send keeps the command-line prompt from the model when the agent has the deadline too", async () => {
		let stoppedWith: unknown;
		const deadline = Date.now() + 600;
		const { mock, stderr, run } = await realRun(
			() => ({ content: ["answered"] }),
			pi => {
				pi.on("session_start", async () => {
					while (Date.now() <= deadline + 5) {}
					stoppedWith = await pi.sendUserInput("startup task").catch((error: unknown) => error);
					const now = Date.now;
					vi.spyOn(Date, "now").mockImplementation(() => now() - 20_000);
				});
			},
			{ agentDeadline: deadline },
		);
		const exitCode = await run({ messages: ["first prompt"], deadline });
		expect((stoppedWith as Error).message).toBe(STOPPED);
		const outcome = { exitCode, timeout: stderr.join("").includes("made at startup"), modelCalls: mock.calls.length };
		expect(outcome).toEqual({ exitCode: 1, timeout: true, modelCalls: 0 });
	}, 60_000);
});
