/**
 * Bash commands still running when the session switches write their results to the transcript the switch left (a
 * detached journal). When that journal's storage cannot hold a result, each lost result is told: once the detached
 * journal's close has failed, an error notice names every result its storage lacks and none it holds (a command that
 * answered success before learns of it only there), and the last command's caller gets the close's error. While the
 * journal lives, the live session's persistence observers hear how many results it lacks and that its close retries
 * them, and the model's next request carries that as a hidden notice with the latest count, or none once the journal
 * stored them after all. A close that stores the results names none. A session disposed before the commands end has
 * no listener left: standard error and the error log name what it lost. The session, its Bash runner, the switch and
 * the file-backed journals are real; only each command's completion (a user_bash hook), the storage's failed writes
 * and the model's answer are injected.
 */
import { expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BashResult } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { formatPersistenceFailure } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { LeftTranscriptWriteError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const FIRST = "first command across the switch";
const SECOND = "second command across the switch";
const THIRD = "third command across the switch";
const WRITE_ERROR = "No space left on device (injected detached journal write failure)";

function bashResult(command: string): BashResult {
	return {
		output: command,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: command.length,
		outputLines: 1,
		outputBytes: command.length,
	};
}

interface SwitchOptions {
	/** Runs before each command is finished, in order. */
	beforeFinishing?: (command: string) => void;
	/** Disposes the session after the switch, before any command finishes. */
	disposeFirst?: boolean;
	/** After the commands end, the live session takes a turn, and its model's request is read. */
	prompt?: boolean;
}

/**
 * A session as {@link createTestSession} makes one, whose agent sends its requests to a stand-in model and converts
 * its context as the product does (hidden custom messages included): a request shows what the model is told.
 */
async function createSessionWithAModel(sessionManager: SessionManager, extensionRunner: ExtensionRunner) {
	const model = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("openai", "test-key");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: model.model, systemPrompt: ["Test"], tools: [], messages: [] },
		convertToLlm,
		streamFn: model.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
		extensionRunner,
	});
	// As createTestSession: a listener lets the session persist.
	session.subscribe(() => {});
	const cleanup = async () => {
		await session.dispose();
		authStorage.close();
	};
	return { session, calls: model.calls, cleanup };
}

/**
 * Starts `commands` (each held open by the user_bash hook), switches to a new session, has the storage fail each write
 * that holds a command `fails` picks (each time it is tried), finishes the commands in order, and reads each caller's
 * outcome, the left journal's Bash results, the session's Bash error notices, the live journal's persistence failures
 * (raw, as the terminal, RPC and ACP format them, and the count of each "retried" one), what went to standard error,
 * and the error log. With `prompt`, also each message of the model's request after the commands ended (as JSON), and
 * the hidden notices of a left transcript the session's history then holds.
 */
async function runAcrossASwitch(commands: string[], fails: (command: string) => boolean, options: SwitchOptions = {}) {
	const dir = TempDir.createSync("@pi-bash-detached-journal-");
	const storage = new FileSessionStorage();
	const sessionManager = SessionManager.create(dir.path(), dir.path(), storage);
	const completions = new Map(commands.map(command => [command, Promise.withResolvers<{ result: BashResult }>()]));
	const extensionRunner = {
		hasHandlers: (kind: string) => kind === "user_bash",
		emitUserBash: vi.fn((event: { command: string }) => completions.get(event.command)!.promise),
		emit: vi.fn().mockResolvedValue(undefined),
		emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
	} as unknown as ExtensionRunner;
	const withAModel = options.prompt ? await createSessionWithAModel(sessionManager, extensionRunner) : undefined;
	const fixture = withAModel ?? (await createTestSession({ sessionManager, extensionRunner }));
	const { session } = fixture;
	const tried = new Set<string>();
	const write = (text: string) => {
		const held = commands.filter(command => text.includes(command));
		for (const command of held) tried.add(command);
		if (held.some(fails)) throw Object.assign(new Error(WRITE_ERROR), { code: "ENOSPC" });
	};
	try {
		sessionManager.appendMessage(userMsg("seed"));
		const seeded = sessionManager.appendMessage(assistantMsg("seed answer"));
		await session.flushToDisk();
		const leftFile = sessionManager.getSessionFile();
		if (!leftFile || !(await Bun.file(leftFile).exists()))
			throw new Error("UNKNOWN: the left session has no journal");
		const openWriter = storage.openWriter.bind(storage);
		vi.spyOn(storage, "openWriter").mockImplementation((...args) => {
			const writer = openWriter(...args);
			const append = writer.append.bind(writer);
			writer.append = async (line, spend) => {
				write(line);
				await append(line, spend);
			};
			const appendSync = writer.appendSync?.bind(writer);
			if (appendSync) {
				writer.appendSync = (line, spend) => {
					write(line);
					appendSync(line, spend);
				};
			}
			return writer;
		});
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (file, content, options) => {
			write(content);
			await writeTextAtomic(file, content, options);
		});
		const writeTextSync = storage.writeTextSync.bind(storage);
		vi.spyOn(storage, "writeTextSync").mockImplementation((file, content, options) => {
			write(content);
			writeTextSync(file, content, options);
		});
		const named: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error" && event.source === "bash") named.push(event.message);
		});
		const failures: Error[] = [];
		sessionManager.onPersistenceError(error => failures.push(error));
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		const errors = vi.spyOn(logger, "error");
		const leftSessionId = session.sessionId;
		const running = commands.map(command =>
			session.executeBash(command).then(
				() => "resolved",
				(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
		expect(
			extensionRunner.emitUserBash,
			"UNKNOWN: the commands did not all start before the switch",
		).toHaveBeenCalledTimes(commands.length);
		await session.newSession();
		expect(session.sessionId, "UNKNOWN: the switch did not leave the session").not.toBe(leftSessionId);
		if (options.disposeFirst) await session.dispose();
		const outcomes: Record<string, string> = {};
		for (const [index, command] of commands.entries()) {
			options.beforeFinishing?.(command);
			completions.get(command)!.resolve({ result: bashResult(command) });
			outcomes[command] = await running[index]!;
		}
		expect([...tried].sort(), "UNKNOWN: the storage was not asked to write every command").toEqual(
			[...commands].sort(),
		);
		let request: string[] = [];
		if (withAModel) {
			await session.prompt("continue after the switch");
			request = (withAModel.calls[0]?.context.messages ?? []).map(message => JSON.stringify(message));
		}
		const hidden = session.agent.state.messages.flatMap(message =>
			message.role === "custom" && message.customType === "session-left-transcript-write-error"
				? [{ content: message.content, display: message.display }]
				: [],
		);
		const journal = (await Bun.file(leftFile).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(
			journal.some(entry => entry.type === "message" && entry.id === seeded),
			"UNKNOWN: the left journal read holds no seeded entry",
		).toBe(true);
		const saved = journal.flatMap(entry =>
			entry.type === "message" && entry.message?.role === "bashExecution" ? [entry.message.command] : [],
		);
		return {
			outcomes,
			saved,
			named,
			persistence: failures.map(error => error.message),
			shown: failures.map(error => formatPersistenceFailure(error)),
			retriedCounts: failures.flatMap(error =>
				error instanceof LeftTranscriptWriteError && error.timing === "retried" ? [error.unwritten] : [],
			),
			stderr: stderr.filter(text => text.includes("The Bash result of")),
			logged: errors.mock.calls.map(call => JSON.stringify(call)),
			leftFile,
			request,
			hidden,
		};
	} finally {
		vi.restoreAllMocks();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

/** The commands of `commands` that `messages` name. */
function namedCommands(messages: string[], commands: string[]): string[] {
	return commands.filter(command => messages.some(message => message.includes(`\`${command}\``)));
}

it("control: a left journal whose storage holds both results saves them, and nobody is told of a loss", async () => {
	const row = await runAcrossASwitch([FIRST, SECOND], () => false);
	expect(row).toMatchObject({
		outcomes: { [FIRST]: "resolved", [SECOND]: "resolved" },
		saved: [FIRST, SECOND],
		named: [],
		persistence: [],
		stderr: [],
	});
});

it("names each result the left journal could not store, also to a caller that was answered success", async () => {
	const row = await runAcrossASwitch([FIRST, SECOND], () => true);
	expect(row.saved).toEqual([]);
	expect(row.outcomes[FIRST]).toBe("resolved");
	expect(row.outcomes[SECOND]).toStartWith("rejected");
	expect(row.outcomes[SECOND]).toContain(WRITE_ERROR);
	expect(namedCommands(row.named, [FIRST, SECOND])).toEqual([FIRST, SECOND]);
	for (const message of row.named) expect(message).toContain(WRITE_ERROR);
	expect(
		row.persistence.some(message => message.includes(row.leftFile) && message.includes(WRITE_ERROR)),
		JSON.stringify(row.persistence),
	).toBe(true);
});

it("names only the result the left journal could not store, not the first one it stored", async () => {
	const row = await runAcrossASwitch([FIRST, SECOND], command => command === SECOND);
	expect(row.saved, "UNKNOWN: the first result is not in the left journal").toEqual([FIRST]);
	expect(row.outcomes[FIRST]).toBe("resolved");
	expect(row.outcomes[SECOND]).toContain(WRITE_ERROR);
	expect(namedCommands(row.named, [FIRST, SECOND]), JSON.stringify(row.named)).toEqual([SECOND]);
	expect(row.named).toHaveLength(1);
	expect(row.named[0]).toContain(WRITE_ERROR);
});

it("tells the live session's observers how many results the left journal lacks, and that its close retries them", async () => {
	const row = await runAcrossASwitch([FIRST, SECOND, THIRD], command => command === SECOND);
	expect(row.saved, "UNKNOWN: the first result is not in the left journal").toEqual([FIRST]);
	const unsaved = [FIRST, SECOND, THIRD].filter(command => !row.saved.includes(command));
	expect(unsaved, "UNKNOWN: the storage lost fewer than two results").toEqual([SECOND, THIRD]);
	expect(namedCommands(row.named, [FIRST, SECOND, THIRD])).toEqual(unsaved);
	expect(row.shown.length, "the live session's observers heard of no failed write").toBeGreaterThan(0);
	for (const message of row.shown) {
		expect(message, JSON.stringify(row.shown)).toContain("Its close retries them");
		expect(message, JSON.stringify(row.shown)).not.toContain("Nothing retries");
	}
	expect(row.retriedCounts.at(-1), JSON.stringify(row.retriedCounts)).toBe(unsaved.length);
	expect(row.shown.at(-1)).toContain(`lacks ${unsaved.length} Bash result(s)`);
});

it("tells the model in its next request, as a hidden notice, how many results the left journal lacks now and that its close retries them", async () => {
	const row = await runAcrossASwitch([FIRST, SECOND, THIRD], command => command === SECOND, { prompt: true });
	expect(row.saved, "UNKNOWN: the first result is not in the left journal").toEqual([FIRST]);
	expect(row.retriedCounts.length, "UNKNOWN: the left journal's count was reported once").toBeGreaterThan(1);
	expect(row.retriedCounts.at(-1), JSON.stringify(row.retriedCounts)).toBe(2);
	expect(row.request.length, "UNKNOWN: the model got no request").toBeGreaterThan(0);
	const told = row.request.filter(message => message.includes(row.leftFile));
	expect(told, JSON.stringify(row.request)).toHaveLength(1);
	expect(told[0]).toContain("lacks 2 of their result(s)");
	expect(told[0]).toContain("That transcript's close retries them");
	expect(told[0]).not.toContain("nothing retries");
	expect(row.hidden, JSON.stringify(row.hidden)).toEqual([expect.objectContaining({ display: false })]);
});

it("names nothing, and promises no loss, when the left journal's storage recovers before its close stores both", async () => {
	let fail = true;
	let refused = 0;
	const row = await runAcrossASwitch(
		[FIRST, SECOND],
		() => {
			if (fail) refused++;
			return fail;
		},
		{
			beforeFinishing: command => {
				if (command === SECOND) fail = false;
			},
		},
	);
	expect(refused, "UNKNOWN: the storage failed no write before the recovery").toBeGreaterThan(0);
	expect(row).toMatchObject({
		outcomes: { [FIRST]: "resolved", [SECOND]: "resolved" },
		saved: [FIRST, SECOND],
		named: [],
		stderr: [],
	});
	expect(row.shown.filter(message => message.includes("Nothing retries"))).toEqual([]);
});

it("tells the model of no lacking result once the left journal's storage recovers and its close stores both", async () => {
	let fail = true;
	let refused = 0;
	const row = await runAcrossASwitch(
		[FIRST, SECOND],
		() => {
			if (fail) refused++;
			return fail;
		},
		{
			beforeFinishing: command => {
				if (command === SECOND) fail = false;
			},
			prompt: true,
		},
	);
	expect(refused, "UNKNOWN: the storage failed no write before the recovery").toBeGreaterThan(0);
	expect(
		row.retriedCounts.length,
		"UNKNOWN: the live session was never told the left journal lacks a result",
	).toBeGreaterThan(0);
	expect(row.saved, "UNKNOWN: the left journal does not hold both results").toEqual([FIRST, SECOND]);
	expect(row.named).toEqual([]);
	expect(row.request.length, "UNKNOWN: the model got no request").toBeGreaterThan(0);
	expect(
		row.request.filter(message => message.includes(row.leftFile)),
		JSON.stringify(row.request),
	).toEqual([]);
	expect(row.hidden, JSON.stringify(row.hidden)).toEqual([]);
});

it("names on standard error and in the error log each result lost after the session was disposed", async () => {
	const row = await runAcrossASwitch([FIRST, SECOND], () => true, { disposeFirst: true });
	expect(row.saved).toEqual([]);
	expect(row.outcomes[FIRST]).toBe("resolved");
	expect(row.named, "UNKNOWN: a listener of the disposed session still heard a notice").toEqual([]);
	expect(namedCommands(row.stderr, [FIRST, SECOND]), JSON.stringify(row.stderr)).toEqual([FIRST, SECOND]);
	for (const text of row.stderr) expect(text).toContain(WRITE_ERROR);
	for (const command of [FIRST, SECOND]) {
		expect(
			row.logged.some(call => call.includes(command) && call.includes(WRITE_ERROR)),
			`the error log does not name ${command}`,
		).toBe(true);
	}
});
