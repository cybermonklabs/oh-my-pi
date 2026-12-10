/**
 * A collab guest fetches a session file in replies of at most `TRANSCRIPT_READ_CAP` bytes, each cut after its last
 * line break, so it never reads a line of the cap or more. `SessionManager.patchEntries` appends an `entry_patch`
 * record for an ordinary line, which leaves that line as first written; for a line of the cap or more it rewrites
 * the file instead, so the patched line is written shortened, both in the session that wrote the line and in one
 * that resumed the file.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { ENTRY_PATCH_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/** Text blocks of 450,000 bytes each: a block persists at most 500,000 characters. */
const TEXT_BLOCK = "X".repeat(450_000);

/** A file session holding one tool result of `blocks` text blocks; returns its id, file and session dir. */
async function sessionWithToolResult(blocks: number) {
	const dir = TempDir.createSync("@pi-oversized-patch-");
	tempDirs.push(dir);
	const sessionDir = path.join(dir.path(), "sessions");
	const manager = SessionManager.create(dir.path(), sessionDir);
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file path");
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	await manager.ensureOnDisk();
	const toolResultId = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: Array.from({ length: blocks }, () => ({ type: "text" as const, text: TEXT_BLOCK })),
		isError: false,
		timestamp: 2,
	});
	await manager.flush();
	return { manager, sessionFile, sessionDir, toolResultId };
}

/** The UTF-8 bytes of the line of `sessionFile` that holds entry `id`, and how many patch records the file holds. */
async function storedLine(sessionFile: string, id: string): Promise<{ lineBytes: number; records: number }> {
	const text = await Bun.file(sessionFile).text();
	const line = text.split("\n").find(candidate => candidate.includes(`"id":"${id}"`));
	if (line === undefined) throw new Error(`Expected a line for entry ${id}`);
	const records = parseJsonlLenient<{ type: string; customType?: string }>(text).filter(
		entry => entry.type === "custom" && entry.customType === ENTRY_PATCH_CUSTOM_TYPE,
	).length;
	return { lineBytes: Buffer.byteLength(line, "utf8"), records };
}

const PLACEHOLDER = [{ type: "text" as const, text: "[output elided]" }];

describe("SessionManager.patchEntries and the collab fetch cap", () => {
	// If this regresses, a patched tool result whose line holds the cap or more stays whole on disk under a record,
	// and a collab guest can never fetch past that line.
	for (const opened of ["live", "resumed"] as const) {
		it(`rewrites the file when the patched line reaches the cap, in a ${opened} session`, async () => {
			const written = await sessionWithToolResult(10);
			expect((await storedLine(written.sessionFile, written.toolResultId)).lineBytes).toBeGreaterThanOrEqual(
				TRANSCRIPT_READ_CAP,
			);
			let manager = written.manager;
			if (opened === "resumed") {
				await manager.close();
				manager = await SessionManager.open(written.sessionFile, written.sessionDir);
			}
			try {
				await manager.patchEntries([{ entryId: written.toolResultId, message: { content: PLACEHOLDER } }]);
				const after = await storedLine(written.sessionFile, written.toolResultId);
				expect({ records: after.records, lineUnderCap: after.lineBytes < TRANSCRIPT_READ_CAP }).toEqual({
					records: 0,
					lineUnderCap: true,
				});
			} finally {
				await manager.close();
			}
		}, 60_000);
	}

	// If this regresses, every patch of a large but fetchable line rewrites the whole session file.
	it("appends a record when the patched line is under the cap", async () => {
		const written = await sessionWithToolResult(9);
		const before = await storedLine(written.sessionFile, written.toolResultId);
		expect(before.lineBytes).toBeGreaterThan(TRANSCRIPT_READ_CAP - 256 * 1024);
		expect(before.lineBytes).toBeLessThan(TRANSCRIPT_READ_CAP);
		try {
			await written.manager.patchEntries([{ entryId: written.toolResultId, message: { content: PLACEHOLDER } }]);
			expect(await storedLine(written.sessionFile, written.toolResultId)).toEqual({
				lineBytes: before.lineBytes,
				records: 1,
			});
		} finally {
			await written.manager.close();
		}
	}, 60_000);
});
