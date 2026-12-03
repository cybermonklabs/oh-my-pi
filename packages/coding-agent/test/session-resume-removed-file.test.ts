/**
 * `--resume <id>` and `--session-id <stored-id>` when the session file is removed between lookup
 * and `SessionManager.open`: the open must fail with `SessionResolutionError` instead of minting a
 * fresh random-id session into the old `<timestamp>_<id>.jsonl` path.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const stubSettings = { get: () => undefined } as unknown as Settings;

let temp: TempDir;
let cwd: string;
let sessionDir: string;
const opened: SessionManager[] = [];

beforeEach(() => {
	temp = TempDir.createSync("@omp-resume-removed-file-");
	cwd = temp.path();
	sessionDir = path.join(cwd, "sessions");
});

afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
	temp.removeSync();
});

async function storeSession(sessionCwd: string, dir: string, id: string): Promise<string> {
	const manager = SessionManager.create(sessionCwd, dir, undefined, { sessionId: id });
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	await manager.close();
	return manager.getSessionFile()!;
}

function makeArgs(overrides: Partial<Args>): Args {
	return {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
		invalidFlagValues: [],
		sessionDir,
		...overrides,
	};
}

describe("resume of a session file removed just before open", () => {
	it.each<{ label: string; overrides: (id: string) => Partial<Args> }>([
		{ label: "--resume <id>", overrides: id => ({ resume: id }) },
		{ label: "--session-id <stored-id>", overrides: id => ({ sessionId: id }) },
	])("$label fails with SessionResolutionError and does not recreate the removed path", async ({ overrides }) => {
		const id = crypto.randomUUID();
		const storedFile = await storeSession(cwd, sessionDir, id);

		const open = SessionManager.open.bind(SessionManager);
		const removed: string[] = [];
		const spy = spyOn(SessionManager, "open").mockImplementation(async (filePath, ...rest) => {
			if (removed.length === 0 && path.resolve(filePath) === path.resolve(storedFile)) {
				await fsp.unlink(filePath);
				removed.push(path.basename(filePath));
			}
			return open(filePath, ...rest);
		});
		let outcome: unknown;
		try {
			outcome = await createSessionManager(makeArgs(overrides(id)), cwd, stubSettings);
		} catch (error) {
			outcome = error;
		} finally {
			spy.mockRestore();
		}
		if (outcome instanceof SessionManager) opened.push(outcome);
		expect(removed).toEqual([path.basename(storedFile)]);
		expect(outcome).toBeInstanceOf(SessionResolutionError);
		expect(outcome).toMatchObject({ message: `Session "${id}" not found.` });
		expect(await Bun.file(storedFile).exists()).toBe(false);
		expect((await fsp.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"))).toEqual([]);
	});

	it("fails with SessionResolutionError when a relocated session's file is removed before open", async () => {
		const id = crypto.randomUUID();
		const goneCwd = path.join(cwd, "gone-project");
		await fsp.mkdir(goneCwd);
		const storedFile = await storeSession(goneCwd, sessionDir, id);
		await fsp.rm(goneCwd, { recursive: true, force: true });

		const open = SessionManager.open.bind(SessionManager);
		const removed: string[] = [];
		const spy = spyOn(SessionManager, "open").mockImplementation(async (filePath, ...rest) => {
			if (removed.length === 0 && path.resolve(filePath) === path.resolve(storedFile)) {
				await fsp.unlink(filePath);
				removed.push(path.basename(filePath));
			}
			return open(filePath, ...rest);
		});
		let outcome: unknown;
		try {
			outcome = await createSessionManager(makeArgs({ resume: id }), cwd, stubSettings, async () => "accepted");
		} catch (error) {
			outcome = error;
		} finally {
			spy.mockRestore();
		}
		if (outcome instanceof SessionManager) opened.push(outcome);
		expect(removed).toEqual([path.basename(storedFile)]);
		expect(outcome).toBeInstanceOf(SessionResolutionError);
		expect(outcome).toMatchObject({ message: `Session "${id}" not found.` });
		expect(await Bun.file(storedFile).exists()).toBe(false);
		expect((await fsp.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"))).toEqual([]);
	});
});
