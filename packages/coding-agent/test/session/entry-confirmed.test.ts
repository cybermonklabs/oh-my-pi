/**
 * `SessionManager.isEntryConfirmed` reads the store's durable frontier. A frontier counts positions in
 * one entry array; a session that replaced the array (a branch copies its entries under the same ids)
 * holds an entry at a position the old frontier counted before the store has it.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "../helpers/memory-session-backend";

let root: TempDir;

beforeEach(() => {
	root = TempDir.createSync("@pi-entry-confirmed-");
	setAgentDir(root.join("agent"));
});

afterEach(() => {
	__resetDirsFromEnvForTests();
	root.removeSync();
});

// A key-indexed store publishes a branch's file only after it confirms the write; until then the
// entries the branch carried are only in memory. The `false` arm is the control: the same entry,
// with no branch, reads confirmed.
it.each([false, true])(
	"reads an entry a branch carried as unconfirmed until the branch's own file has it (branched: %s)",
	async branched => {
		let holdWrite = false;
		const releaseWrite = Promise.withResolvers<void>();
		const backend = new (class extends MemoryBackend {
			override async writeFull(file: string, content: string): Promise<void> {
				if (holdWrite) {
					holdWrite = false;
					await releaseWrite.promise;
				}
				return super.writeFull(file, content);
			}
		})();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create(root.join("work"), root.join("sessions"), storage);
		await manager.ensureOnDisk();
		const first = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
		const second = manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
		await manager.flush();
		expect(manager.isEntryConfirmed(first)).toBe(true);

		let duringWrite: boolean;
		try {
			if (branched) {
				holdWrite = true;
				expect(manager.createBranchedSession(second)).toBeString();
			}
			duringWrite = manager.isEntryConfirmed(first);
		} finally {
			releaseWrite.resolve();
		}
		await manager.flush();

		expect(duringWrite).toBe(!branched);
		expect(manager.isEntryConfirmed(first)).toBe(true);
		await manager.close();
	},
);
