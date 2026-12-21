/**
 * A session appends a turn through the descriptor its file writer holds. When another process deletes the session
 * file once that line is written, before the writer checks that the path still names the file, the line is in no
 * file: the writer refuses the append, and the session publishes the whole file again instead of counting the turn
 * as saved.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a session file deleted once an append's line is written", () => {
	it("republishes the whole session instead of counting the turn as saved", async () => {
		using dir = TempDir.createSync("@omp-append-file-deleted-");
		const creator = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		await creator.ensureOnDisk();
		creator.appendMessage(userTurn("first"));
		const file = creator.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await creator.close();
		const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		// This append opens the writer whose held descriptor the next append writes through.
		manager.appendMessage(userTurn("appended through the writer"));
		await manager.flush();
		const { ino } = fs.statSync(file);
		const writeSync = fs.writeSync;
		let deleted = false;
		vi.spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof fs.writeSync>) => {
			const count = writeSync(...args);
			if (!deleted && fs.fstatSync(args[0]).ino === ino) {
				deleted = true;
				fs.unlinkSync(file);
			}
			return count;
		}) as typeof fs.writeSync);
		try {
			manager.appendMessage(userTurn("appended as the file is deleted"));
			await manager.flush();
		} finally {
			vi.restoreAllMocks();
		}
		const failure = manager.getPersistenceFailure();
		const held = manager.getEntries().map(entry => entry.id);
		await manager.close();
		const stored = fs.existsSync(file)
			? parseSessionContent(fs.readFileSync(file, "utf8")).entries.map(entry => entry.id)
			: "no file";

		// The first record is the header.
		expect({ deleted, failure, stored: Array.isArray(stored) ? stored.slice(1) : stored }).toEqual({
			deleted: true,
			failure: undefined,
			stored: held,
		});
	});
});
