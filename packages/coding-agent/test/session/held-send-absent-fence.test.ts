/**
 * A held transcript whose journal the close found absent is sent with the fence an absent path takes (`null`: the
 * publish must find no file), not at the size this manager last confirmed of the file that is gone. Another writer
 * installs a same-session journal at the path between the send's read and its publish, at exactly that size and
 * under this session's id, so it passes a size fence and the header check both. The send must leave it in place.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { installFullDisk } from "../helpers/refusing-session-stores";
import { makeAssistantMessage } from "../session-manager/helpers";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a held send over a journal the close found absent", () => {
	it("keeps a same-session journal of the last confirmed size installed before its publish", async () => {
		using dir = TempDir.createSync("@omp-held-absent-fence-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		try {
			manager.appendMessage({ role: "user", content: "first turn", timestamp: 1 });
			manager.appendMessage(makeAssistantMessage());
			manager.appendMessage({ role: "user", content: "second turn", timestamp: 2 });
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const confirmed = fs.readFileSync(file, "utf8");
			// Another writer's same-session journal of exactly the confirmed size: one turn rewritten at its own length.
			const foreign = confirmed.replace("first turn", "FIRST TURN");
			expect({ changed: foreign !== confirmed, size: Buffer.byteLength(foreign) }).toEqual({
				changed: true,
				size: Buffer.byteLength(confirmed),
			});

			// The journal goes, and the close cannot write: the transcript is held over an absent path.
			fs.unlinkSync(file);
			let armed = false;
			const target = path.resolve(file);
			const disk = installFullDisk(fpath => {
				if (path.resolve(fpath) !== target) return false;
				// The other writer installs its journal after the send has read the path absent, before its publish.
				if (armed && !disk.full) {
					armed = false;
					fs.writeFileSync(file, foreign);
				}
				return true;
			});
			manager.appendMessage({ role: "user", content: "held turn", timestamp: 3 });
			manager.seal();
			await expect(manager.close()).rejects.toThrow("ENOSPC");
			expect({ holds: manager.holdsTranscript(), exists: fs.existsSync(file) }).toEqual({
				holds: true,
				exists: false,
			});

			disk.full = false;
			armed = true;
			// Another session's write lands on the same store, which sends the held transcript.
			const trigger = SessionManager.create(dir.path(), dir.join("trigger"), storage, { suppressBreadcrumb: true });
			try {
				trigger.appendMessage({ role: "user", content: "a write on the same store", timestamp: 4 });
			} finally {
				await trigger.close();
			}

			expect({ installed: !armed, stored: fs.readFileSync(file, "utf8") }).toEqual({
				installed: true,
				stored: foreign,
			});
		} finally {
			manager.releaseRetainedEntries();
		}
	});
});
