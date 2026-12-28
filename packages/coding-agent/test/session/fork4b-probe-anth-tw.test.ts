import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	storedSessionHeaderRecord,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`foreign-chain review probe (${adapter})`, () => {
		let dir: TempDir;
		let db: LeaseDb | undefined;
		let storage: SessionStorage;
		const managers: SessionManager[] = [];

		beforeEach(async () => {
			dir = TempDir.createSync("@omp-fc-probe-");
			db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
		});

		afterEach(async () => {
			try {
				for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
				await storage?.drain();
			} finally {
				try {
					await db?.[Symbol.asyncDispose]();
				} finally {
					dir.removeSync();
				}
			}
		});

		async function readStoredSession(file: string) {
			if (db) {
				const row = await db.row(file);
				if (!row?.content) throw new Error(`UNKNOWN: missing journal ${file}`);
				// A fresh reader resolves the title from durable state, including SQL title metadata.
				const reader = await db.open({ claims: false });
				const reopened = await SessionManager.open(file, dir.path(), reader, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				try {
					return { content: row.content, title: reopened.getSessionName() };
				} finally {
					await reopened.close();
				}
			}
			const content = await new FileSessionStorage().readText(file);
			if (!content) throw new Error(`UNKNOWN: missing journal ${file}`);
			const stored = storedSessionHeaderRecord(content);
			return { content, title: stored?.slot?.title ?? stored?.header?.title };
		}

		it("Q3 a title set while entries are unsaved is durable with the entries' write, before any flush", async () => {
			const manager = SessionManager.create(dir.path(), dir.join("sessions", "--probe--"), storage, {
				suppressBreadcrumb: true,
			});
			managers.push(manager);
			manager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			await manager.setSessionName("PROBE TITLE WINDOW", "user");
			manager.appendMessage({ role: "user", content: "after the title", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			await Bun.sleep(500);
			await storage.drain();
			const file = manager.getSessionFile();
			if (!file) throw new Error("UNKNOWN: the title fixture has no stored journal");
			const before = await readStoredSession(file);
			expect({
				afterStored: before.content.includes("after the title"),
				record: before.content.includes("title_change"),
				title: before.title,
			}).toEqual({ afterStored: true, record: true, title: "PROBE TITLE WINDOW" });

			await manager.flush();
			await storage.drain();
			const after = await readStoredSession(file);
			expect(after.title).toBe("PROBE TITLE WINDOW");
		});
	});
}
