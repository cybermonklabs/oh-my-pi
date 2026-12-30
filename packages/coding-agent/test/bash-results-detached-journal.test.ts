/**
 * Bash commands still running when the session switches write their results to the transcript the switch left (a
 * detached journal). When that journal's storage cannot hold a result, each lost result is told: once the detached
 * journal's close has failed, an error notice names every result its storage lacks (a command that answered success
 * before learns of it only there), the last command's caller gets the close's error, and while the journal lives the
 * live session's persistence observers hear of each failed write. A close that stores the results names none. The
 * session, its Bash runner, the switch and the file-backed journals are real; only each command's completion (a
 * user_bash hook) and the storage's failed writes are injected.
 */
import { expect, it, vi } from "bun:test";
import type { BashResult } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const FIRST = "first command across the switch";
const SECOND = "second command across the switch";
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

/**
 * Starts both commands (each held open by the user_bash hook), switches to a new session, has the storage fail each
 * write that holds a command `fails` picks (each time it is tried), finishes the commands in order (`beforeSecond`
 * runs between them), and reads each caller's outcome, the left journal's Bash results, the session's Bash error
 * notices and the live journal's persistence failures.
 */
async function runAcrossASwitch(fails: (command: string) => boolean, beforeSecond?: () => void) {
	const dir = TempDir.createSync("@pi-bash-detached-journal-");
	const storage = new FileSessionStorage();
	const sessionManager = SessionManager.create(dir.path(), dir.path(), storage);
	const completions = new Map(
		[FIRST, SECOND].map(command => [command, Promise.withResolvers<{ result: BashResult }>()]),
	);
	const extensionRunner = {
		hasHandlers: (kind: string) => kind === "user_bash",
		emitUserBash: vi.fn((event: { command: string }) => completions.get(event.command)!.promise),
		emit: vi.fn().mockResolvedValue(undefined),
		emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
	} as unknown as ExtensionRunner;
	const fixture = await createTestSession({ sessionManager, extensionRunner });
	const { session } = fixture;
	const tried = new Set<string>();
	const write = (text: string) => {
		const commands = [FIRST, SECOND].filter(command => text.includes(command));
		for (const command of commands) tried.add(command);
		if (commands.some(fails)) throw Object.assign(new Error(WRITE_ERROR), { code: "ENOSPC" });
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
		const persistence: string[] = [];
		sessionManager.onPersistenceError(error => persistence.push(error.message));
		const leftSessionId = session.sessionId;
		const running = [FIRST, SECOND].map(command =>
			session.executeBash(command).then(
				() => "resolved",
				(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
		expect(
			extensionRunner.emitUserBash,
			"UNKNOWN: both commands did not start before the switch",
		).toHaveBeenCalledTimes(2);
		await session.newSession();
		expect(session.sessionId, "UNKNOWN: the switch did not leave the session").not.toBe(leftSessionId);
		completions.get(FIRST)!.resolve({ result: bashResult(FIRST) });
		const first = await running[0]!;
		beforeSecond?.();
		completions.get(SECOND)!.resolve({ result: bashResult(SECOND) });
		const second = await running[1]!;
		expect([...tried].sort(), "UNKNOWN: the storage was not asked to write both commands").toEqual(
			[FIRST, SECOND].sort(),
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
		return { outcomes: { [FIRST]: first, [SECOND]: second }, saved, named, persistence, leftFile };
	} finally {
		vi.restoreAllMocks();
		await fixture.cleanup().catch(() => {});
		dir.removeSync();
	}
}

/** The commands a row's notices name. */
function namedCommands(named: string[]): string[] {
	return [FIRST, SECOND].filter(command => named.some(message => message.includes(`\`${command}\``)));
}

it("control: a left journal whose storage holds both results saves them, and nobody is told of a loss", async () => {
	const row = await runAcrossASwitch(() => false);
	expect(row).toMatchObject({
		outcomes: { [FIRST]: "resolved", [SECOND]: "resolved" },
		saved: [FIRST, SECOND],
		named: [],
		persistence: [],
	});
});

it("names each result the left journal could not store, also to a caller that was answered success", async () => {
	const row = await runAcrossASwitch(() => true);
	expect(row.saved).toEqual([]);
	expect(row.outcomes[FIRST]).toBe("resolved");
	expect(row.outcomes[SECOND]).toStartWith("rejected");
	expect(row.outcomes[SECOND]).toContain(WRITE_ERROR);
	expect(namedCommands(row.named)).toEqual([FIRST, SECOND]);
	for (const message of row.named) expect(message).toContain(WRITE_ERROR);
	expect(
		row.persistence.some(message => message.includes(row.leftFile) && message.includes(WRITE_ERROR)),
		JSON.stringify(row.persistence),
	).toBe(true);
});

it("names only the result the left journal could not store, and its storage error, not the one it stored", async () => {
	const row = await runAcrossASwitch(command => command === FIRST);
	expect(row.saved).not.toContain(FIRST);
	expect(namedCommands(row.named)).toEqual([FIRST, SECOND].filter(command => !row.saved.includes(command)));
	expect(row.named[0]).toContain(WRITE_ERROR);
	expect(row.outcomes[SECOND]).toContain(WRITE_ERROR);
});

it("names nothing when the left journal's storage recovers before its close stores both results", async () => {
	let fail = true;
	let refused = 0;
	const row = await runAcrossASwitch(
		() => {
			if (fail) refused++;
			return fail;
		},
		() => {
			fail = false;
		},
	);
	expect(refused, "UNKNOWN: the storage failed no write before the recovery").toBeGreaterThan(0);
	expect(row).toMatchObject({
		outcomes: { [FIRST]: "resolved", [SECOND]: "resolved" },
		saved: [FIRST, SECOND],
		named: [],
	});
});
