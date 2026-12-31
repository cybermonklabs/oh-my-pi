import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

let dir: TempDir | undefined;
afterEach(async () => {
	await dir?.remove();
	dir = undefined;
});

class HeldDrainStorage extends FileSessionStorage {
	readonly reached = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();
	override async drain(): Promise<void> {
		this.reached.resolve();
		await this.release.promise;
		await super.drain();
	}
}

test("a project move is refused while the session's close still writes", async () => {
	dir = TempDir.createSync("@close-holds-move-");
	const cwd = path.join(dir.path(), "project");
	await fs.mkdir(cwd);
	const storage = new HeldDrainStorage();
	const manager = SessionManager.create(cwd, path.join(dir.path(), "sessions"), storage);
	manager.appendMessage({ role: "user", content: "before the close", timestamp: Date.now() });

	const closing = manager.close();
	await storage.reached.promise;
	const moved = await Promise.race([
		manager.freezeProjectJournal().then(
			() => "frozen",
			(error: Error) => error.message,
		),
		Bun.sleep(500).then(() => "let in, waiting for the close"),
	]);
	storage.release.resolve();
	await closing;

	expect(moved).toBe("Cannot move project: a filesystem operation is in progress");
});
