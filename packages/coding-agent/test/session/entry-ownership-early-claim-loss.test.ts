import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, type SessionAcquireOptions } from "../../src/session/session-storage";

class EarlyLossStorage extends FileSessionStorage {
	readonly loss = Promise.withResolvers<void>();
	readonly resumeAcquire = Promise.withResolvers<void>();
	releases = 0;

	async acquireSessionClaim(_id: string, _file: string, options?: SessionAcquireOptions): Promise<() => void> {
		try {
			await Promise.resolve();
			options?.onLost?.();
		} finally {
			this.loss.resolve();
		}
		await this.resumeAcquire.promise;
		return () => this.releases++;
	}
}

it.each(["open", "switch"] as const)("%s treats a lease lost before acquire resolves as unowned", async route => {
	using dir = TempDir.createSync("@early-lease-loss-");
	const original = SessionManager.create(dir.path(), dir.path());
	const leaf = original.appendMessage({ role: "user", content: "original row", timestamp: 1 });
	await original.ensureOnDisk();
	await original.flush();
	const file = original.getSessionFile()!;
	const id = original.getSessionId();
	await original.close();
	const raw = await Bun.file(file).text();
	const storage = new EarlyLossStorage();
	const manager =
		route === "open"
			? await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true })
			: SessionManager.create(dir.path(), dir.path(), storage);
	const notices: string[] = [];
	const unsubscribe = manager.onPersistenceNotice(notice => notices.push(notice.from));
	const acquiring = route === "open" ? manager.claimOpenedSession() : manager.setSessionFile(file, { claim: {} });
	void acquiring.catch(() => undefined);
	try {
		await storage.loss.promise;
		expect(notices).toEqual([]);
		storage.resumeAcquire.resolve();
		await acquiring;
		expect(storage.releases).toBe(1);
		expect(manager.getSessionId()).not.toBe(id);
		expect(manager.getSessionFile()).not.toBe(file);
		expect(manager.getEntry(leaf)).toBeDefined();
		expect(await Bun.file(file).text()).toBe(raw);
	} finally {
		storage.resumeAcquire.resolve();
		await acquiring.catch(() => undefined);
		unsubscribe();
		await manager.close();
	}
});
