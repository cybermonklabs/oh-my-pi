/**
 * A storage module written before `checksAppendSize` states that its appends are checked by claiming sessions
 * (`acquireSessionClaim`), as SQL storage did and still does. Such a module defers its writes, so a refused queued
 * append reaches the session manager's recovery: the manager reads the session again, takes the other writer's
 * record in, and lands its own after it. A module that states neither capability keeps the old path, where the
 * refusal is reported.
 */
import { expect, test } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { TempDir } from "@oh-my-pi/pi-utils";
import { openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

test("a module with the existing claim capability recovers a queued write refused after a peer append", async () => {
	using dir = TempDir.createSync("@module-storage-claims-");
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: dir.path() });
	const settings = Settings.isolated();
	await using db = await openLeaseDb("sqlite", "sqlite");
	const checked = await db.open({ claims: true });
	const peer = await db.open({ claims: false });
	const id = "9f88ab3e-ea6d-444c-8ed3-f6b896ed15ec";
	const file = dir.join(`2026-11-17T00-00-00-000Z_${id}.jsonl`);
	const modulePath = dir.join("provider.mjs");
	const key = `module-claims-${crypto.randomUUID()}`;
	const token = Symbol.for(key);
	// A store of a build that knows nothing of `checksAppendSize`: every other capability is the claiming store's.
	const legacy = new Proxy(checked, {
		get(target, name) {
			if (name === "checksAppendSize") return undefined;
			const value = Reflect.get(target, name, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	Reflect.set(globalThis, token, legacy);
	try {
		await Bun.write(modulePath, `export default () => globalThis[Symbol.for(${JSON.stringify(key)})];\n`);
		const storage = await resolveSessionStorage({
			settings,
			env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
		});
		expect(storage.defersSyncPublish).toBe(true);
		expect(typeof storage.acquireSessionClaim).toBe("function");
		expect(Reflect.get(storage, "checksAppendSize")).toBeUndefined();
		await storage.writeText(file, transcript(id, "seed", dir.path()));
		await storage.drain();
		const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		try {
			await peer.refresh?.({ paths: [file] });
			const writer = peer.openWriter(file);
			await writer.append(
				`${JSON.stringify({
					type: "message",
					id: "peer",
					parentId: "m1",
					timestamp: "2026-11-17T00:00:01.000Z",
					message: userTurn("peer turn"),
				})}\n`,
			);
			await writer.close();
			await peer.drain();
			expect((await db.row(file))?.content).toContain('"id":"peer"');
			const local = manager.appendMessage(userTurn("local turn"));
			const flushed = await manager.flush().then(
				() => "resolved",
				(error: unknown) =>
					error instanceof SessionWriteConflictError ? "SessionWriteConflictError" : String(error),
			);
			const bytes = (await db.row(file))?.content ?? "";
			const observed = {
				flushed,
				adopted: manager.getEntry("peer") !== undefined,
				peerCopies: bytes.split('"id":"peer"').length - 1,
				localCopies: bytes.split(`"id":"${local}"`).length - 1,
			};
			expect(observed, JSON.stringify(observed)).toEqual({
				flushed: "resolved",
				adopted: true,
				peerCopies: 1,
				localCopies: 1,
			});
		} finally {
			// The close is outside the row's subject: a retry there must not stand in for the assertion above.
			await manager.close().catch(() => undefined);
		}
	} finally {
		Reflect.deleteProperty(globalThis, token);
		resetSettingsForTest();
	}
});
