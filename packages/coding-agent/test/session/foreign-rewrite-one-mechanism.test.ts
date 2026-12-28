/**
 * An entry another writer rewrote in place is taken in by one mechanism per adoption, the one the read that found
 * it decides. A whole read of the journal this session writes rebuilds the entry from its stored line; the reconcile
 * of a journal this session left copies the file's fields onto the entry instead (`#takeRewrittenEntries`, whose
 * take-in it logs). A take-in that ran both would copy the fields and then rebuild the same entry: this row counts
 * the copy on a take-in of this session's own journal, which must be none while the rewrite still lands.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

/** What `#takeRewrittenEntries` logs when it takes in at least one entry: the fork reconcile's mechanism ran. */
const FIELD_COPY = "Took in the session journal's own copy of entries another writer rewrote";

describe("an entry another writer rewrote in place, taken in from this session's own journal", () => {
	it("is rebuilt from its stored line and never also field-copied", async () => {
		using dir = TempDir.createSync("@omp-one-rewrite-mechanism-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const id = manager.appendMessage({ role: "user", content: "the original turn", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			manager.appendMessage({ role: "user", content: "a later turn", timestamp: Date.now() });
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");

			// Another writer rewrites the first turn in place, at another length, so the take-in reads the whole journal.
			const rewritten = "the original turn, rewritten in place by another writer";
			const before = fs.readFileSync(file, "utf8");
			const after = before
				.split("\n")
				.map(line => {
					if (line.trim().length === 0) return line;
					const record = JSON.parse(line) as { id?: string; message?: Record<string, unknown> };
					return record.id === id && record.message
						? JSON.stringify({ ...record, message: { ...record.message, content: rewritten } })
						: line;
				})
				.join("\n");
			expect(after).not.toBe(before);
			fs.writeFileSync(file, after);

			const warn = spyOn(logger, "warn");
			let tookIn: boolean;
			let fieldCopies: number;
			try {
				tookIn = await manager.takeInForeignWrites();
				fieldCopies = warn.mock.calls.filter(([message]) => message === FIELD_COPY).length;
			} finally {
				warn.mockRestore();
			}
			const entry = manager.getEntry(id);

			expect({
				tookIn,
				content: entry?.type === "message" && entry.message.role === "user" ? entry.message.content : undefined,
				fieldCopies,
			}).toEqual({ tookIn: true, content: rewritten, fieldCopies: 0 });
		} finally {
			await manager.close();
		}
	});
});
