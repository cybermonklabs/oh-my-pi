/**
 * A rollback of a completed /move keeps every entry the journal accepted after the move's snapshot.
 *
 * The move flow captures a snapshot, moves the journal, and rolls the move back when a later step (the
 * workspace cwd change, the headless rescope) fails. The agent loop or another writer can append and flush an
 * entry at the destination in between. The inverse move carries that entry back to the source file; the
 * rollback must not then rewrite the source from the snapshot's older entry list, which drops the entry from
 * disk while flush and close still succeed.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { FileEntry, SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const userTexts = (entries: FileEntry[]) =>
	entries.flatMap(e => (e.type === "message" && e.message.role === "user" ? [String(e.message.content)] : []));

describe("SessionManager.rollbackMove keeps entries accepted after the snapshot", () => {
	let testAgentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-rollback-"));
		setAgentDir(testAgentDir);
		cwdA = path.join(testAgentDir, "cwd-a");
		cwdB = path.join(testAgentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
	});

	afterEach(async () => {
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(testAgentDir, { recursive: true, force: true });
	});

	it("keeps an entry flushed at the destination on disk, in memory and after a fresh open", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "before the move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sourceFile = session.getSessionFile()!;
		const snapshot = session.captureState();

		await session.moveTo(cwdB);
		const movedFile = session.getSessionFile()!;
		expect(movedFile).not.toBe(sourceFile);
		session.appendMessage({ role: "user", content: "landed at the destination", timestamp: 2 });
		await session.flush();
		expect(userTexts(await loadEntriesFromFile(movedFile))).toContain("landed at the destination");

		await session.rollbackMove(snapshot);
		await session.flush();

		const onDisk = await loadEntriesFromFile(sourceFile);
		expect(userTexts(onDisk)).toEqual(["before the move", "landed at the destination"]);
		// The rollback still puts the pre-move metadata back.
		expect(onDisk.find((e): e is SessionHeader => e.type === "session")?.cwd).toBe(path.resolve(cwdA));
		expect(session.getCwd()).toBe(path.resolve(cwdA));
		expect(session.getSessionFile()).toBe(sourceFile);
		expect(fs.existsSync(movedFile)).toBe(false);
		expect(userTexts(session.getEntries() as FileEntry[])).toContain("landed at the destination");

		// The next entry chains onto the kept one, so the conversation stays one branch.
		const kept = session.getEntries().at(-1)!;
		session.appendMessage({ role: "user", content: "after the rollback", timestamp: 3 });
		expect(session.getEntries().at(-1)?.parentId).toBe(kept.id);
		await session.close();

		const reopened = await SessionManager.open(sourceFile);
		try {
			expect(userTexts(reopened.getEntries() as FileEntry[])).toEqual([
				"before the move",
				"landed at the destination",
				"after the rollback",
			]);
		} finally {
			await reopened.close();
		}
	});
});
