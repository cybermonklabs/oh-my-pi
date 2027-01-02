/**
 * A live session's whole rewrite on a store whose spool file cannot be used: the store measures one pass of the lines
 * and streams a second, and fails the write, replacing nothing, when the two differ. When the body it measured is the
 * one the store already holds, a read-back after that failure finds it, but that proves nothing of this write: the
 * session records the size of the lines as they stand after the change, and counting the write as stored left the
 * session expecting bytes the store never took. Every later write then failed its size check, no later entry was
 * stored, and the close rejected as indeterminate. The control's spool works, so its store reads the lines once.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionLine } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { assistant, RefusingSqlClient, storedSqlContent } from "../helpers/refusing-session-stores";
import { pathUnderRegularFile } from "../helpers/spool-unusable";

const FIRST = "first answer";
const SECOND = "second answer";

const clients: RefusingSqlClient[] = [];
const tempDirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(clients.splice(0).map(client => client.end()));
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/** The texts of the assistant answers a stored transcript holds, in order. */
function answerTexts(content: string): string[] {
	return content
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(
			line => JSON.parse(line) as { type: string; message?: { role?: string; content?: Array<{ text?: string }> } },
		)
		.filter(record => record.type === "message" && record.message?.role === "assistant")
		.map(record => record.message?.content?.[0]?.text ?? "");
}

/** Mark the session's first answer continued, as a later turn that continues it does: an in-place patch. */
function continueFirstAnswer(manager: SessionManager): Promise<void> {
	const entry = manager.getEntries().find(item => item.type === "message" && item.message.role === "assistant");
	if (!entry) throw new Error("Expected the first answer");
	return manager.patchEntries([{ entryId: entry.id, message: { continued: true } }]);
}

describe("a live session's whole rewrite whose lines change while the store reads them", () => {
	for (const spool of [
		{ name: "cannot be used", usable: false },
		{ name: "works (the control)", usable: true },
	]) {
		it(`stores what the session writes after it, and closes, when the spool ${spool.name}`, async () => {
			spyOn(logger, "warn").mockImplementation(() => {});
			spyOn(logger, "error").mockImplementation(() => {});
			const tmp = TempDir.createSync("@pi-streamed-rewrite-");
			tempDirs.push(tmp);
			const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
			clients.push(client);
			const storage = await SqlSessionStorage.create({ client });
			const manager = SessionManager.create("/cwd", path.resolve(`/sessions/live-${spool.usable}`), storage, {
				suppressBreadcrumb: true,
			});
			manager.appendMessage(assistant(FIRST));
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile() as string;
			if (!spool.usable) spyOn(os, "tmpdir").mockReturnValue(pathUnderRegularFile(tmp));

			// The rewrite carries the body the store already holds. As the store's first pass over its lines ends, a
			// later turn marks the first answer continued, which changes that line in place.
			let patch: Promise<void> | undefined;
			const writeLines = storage.writeLinesAtomic.bind(storage);
			spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
				if (target !== file || patch) return writeLines(target, lines, options);
				const changing: Iterable<SessionLine> = {
					*[Symbol.iterator]() {
						yield* lines;
						patch ??= continueFirstAnswer(manager);
					},
				};
				return writeLines(target, changing, options);
			});
			await manager.rewriteEntries().catch(() => undefined);
			expect(patch).toBeDefined();
			await patch?.catch(() => undefined);

			manager.appendMessage(assistant(SECOND));
			await manager.flush().catch(() => undefined);
			await expect(manager.close()).resolves.toBeUndefined();
			expect(answerTexts(await storedSqlContent(client, file))).toEqual([FIRST, SECOND]);
			// The patch is stored too: in place where a rewrite carrying it landed, otherwise as its own record, which
			// the session read back from the store applies.
			const reopened = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const replies = reopened
				.getEntries()
				.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []))
				.map(message => {
					const reply = message as unknown as { continued?: unknown; content: Array<{ text?: string }> };
					return { text: reply.content[0]?.text, continued: reply.continued };
				});
			expect(replies).toEqual([
				{ text: FIRST, continued: true },
				{ text: SECOND, continued: undefined },
			]);
			await reopened.close();
		});
	}
});
