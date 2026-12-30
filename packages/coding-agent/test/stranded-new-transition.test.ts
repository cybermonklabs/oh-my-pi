/**
 * `/new` stopped at the three points where the session and its manager can disagree about the journal: while
 * the manager closes the writer of the journal it leaves, while the store writes the new journal's header, and
 * after the new conversation is published, with the old journal's drain still running. In each, Esc reports the
 * conversation unchanged, and the conversation, the manager's journal and session id, and the stored files are
 * unchanged with it; the paired row without the stop is the control.
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-new-transition" });

// Races the real storage gate and transition against a watchdog. No sleep controls when the store answers.
function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "pending" as const)]);
}

async function fixture() {
	const dir = path.join(rows.dir, Bun.randomUUIDv7());
	fs.mkdirSync(dir, { recursive: true });
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
	const originalFile = manager.getSessionFile();
	if (!originalFile) throw new Error("expected file-backed session");
	await manager.ensureOnDisk();
	await manager.flush();
	return {
		live,
		manager,
		storage,
		originalFile,
		originalId: manager.getSessionId(),
		originalInstance: live.instanceId,
	};
}

for (const cancel of [false, true]) {
	it(`writer close before the manager switches: ${cancel ? "Esc keeps the old transcript after the late answer" : "normal close permits the switch"}`, async () => {
		const { live, manager, storage, originalFile, originalId, originalInstance } = await fixture();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const open = storage.openWriter.bind(storage);
		let insideSwitch = false;
		let observedManager: Promise<string> | undefined;
		const managerNew = manager.newSession.bind(manager);
		const method = vi.spyOn(manager, "newSession").mockImplementation((...args) => {
			insideSwitch = true;
			const run = managerNew(...args);
			observedManager = run.then(value => String(value), String);
			return run;
		});
		const writerSpy = vi.spyOn(storage, "openWriter").mockImplementation((...args) => {
			const writer = open(...args);
			const close = writer.close.bind(writer);
			writer.close = async () => {
				if (insideSwitch && args[0] === originalFile) {
					reached.resolve();
					await release.promise;
				}
				return await close();
			};
			return writer;
		});
		let ending: Promise<string> | undefined;
		try {
			manager.appendMessage({ role: "user", content: "ORIGINAL-CONVERSATION", timestamp: Date.now() });
			await manager.flush();
			ending = live.newSession().then(result => `resolved ${String(result)}`, String);
			expect(await within(reached.promise, 4_000)).toBeUndefined();
			expect(manager.getSessionFile()).toBe(originalFile);
			if (cancel) {
				expect(live.cancelStoreWaits()).toBe(true);
				expect(await within(ending, 2_000)).toContain("The conversation is unchanged");
				expect(manager.getSessionFile()).toBe(originalFile);
				expect(live.instanceId).toBe(originalInstance);
			}
			release.resolve();
			const settled = await within(observedManager!, 4_000);
			const report = JSON.stringify({
				settled,
				cancelled: await ending,
				file: manager.getSessionFile(),
				originalFile,
				id: manager.getSessionId(),
				originalId,
				instance: live.instanceId,
				originalInstance,
			});
			expect(settled, report).not.toBe("pending");
			if (cancel) {
				expect(
					{ file: manager.getSessionFile(), id: manager.getSessionId(), instance: live.instanceId },
					report,
				).toEqual({ file: originalFile, id: originalId, instance: originalInstance });
			} else {
				expect(await ending, report).toBe("resolved true");
				expect(manager.getSessionFile(), report).not.toBe(originalFile);
			}
		} finally {
			release.resolve();
			await ending;
			await observedManager;
			method.mockRestore();
			writerSpy.mockRestore();
		}
	}, 20_000);
}

for (const cancel of [false, true]) {
	it(`publishing the new header: ${cancel ? "Esc prevents the late creation of an abandoned transcript" : "normal publication creates the new transcript"}`, async () => {
		const { live, manager, storage, originalFile, originalInstance } = await fixture();
		const reached = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const write = storage.writeTextAtomic.bind(storage);
		const writeSpy = vi.spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
			if (args[0] !== originalFile) {
				reached.resolve(args[0]);
				await release.promise;
			}
			return await write(...args);
		});
		const managerNew = manager.newSession.bind(manager);
		let observedManager: Promise<string> | undefined;
		const method = vi.spyOn(manager, "newSession").mockImplementation((...args) => {
			const run = managerNew(...args);
			observedManager = run.then(value => String(value), String);
			return run;
		});
		const ending = live.newSession().then(result => `resolved ${String(result)}`, String);
		try {
			const target = await within(reached.promise, 4_000);
			expect(target).not.toBe("pending");
			expect(manager.getSessionFile()).toBe(target);
			expect(fs.existsSync(target)).toBe(false);
			if (cancel) {
				expect(live.cancelStoreWaits()).toBe(true);
				expect(await within(ending, 2_000)).toContain("The conversation is unchanged");
				expect(manager.getSessionFile()).toBe(originalFile);
				expect(live.instanceId).toBe(originalInstance);
			}
			release.resolve();
			const settled = await within(observedManager!, 4_000);
			expect(settled).not.toBe("pending");
			const report = JSON.stringify({
				settled,
				outcome: await ending,
				active: manager.getSessionFile(),
				target,
				originalFile,
			});
			expect(fs.existsSync(target), report).toBe(!cancel);
		} finally {
			release.resolve();
			await ending;
			await observedManager;
			method.mockRestore();
			writeSpy.mockRestore();
		}
	}, 20_000);
}

for (const stall of [false, true]) {
	it(`old journal after publication: ${stall ? "its slow drain does not keep the new conversation in transition" : "a fast drain completes and preserves the event"}`, async () => {
		const { live, manager, storage, originalFile } = await fixture();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const drain = (storage as SessionStorage).drain.bind(storage);
		const drainSpy = vi.spyOn(storage as SessionStorage, "drain").mockImplementation(async file => {
			if (file === originalFile && manager.getSessionFile() !== originalFile) {
				reached.resolve();
				if (stall) await release.promise;
			}
			return await drain(file);
		});
		const text = "EVENT-BETWEEN-FLUSH-AND-PUBLICATION";
		const managerNew = manager.newSession.bind(manager);
		const method = vi.spyOn(manager, "newSession").mockImplementation((...args) => {
			live.agent.emitExternalEvent({
				type: "message_end",
				message: { role: "user", content: text, timestamp: Date.now() },
			});
			return managerNew(...args);
		});
		const ending = live.newSession().then(result => `resolved ${String(result)}`, String);
		let early: string | undefined;
		let transitioning: boolean | undefined;
		try {
			expect(await within(reached.promise, 4_000)).toBeUndefined();
			expect(live.sessionFile).not.toBe(originalFile);
			expect(live.cancelStoreWaits()).toBe(false);
			early = await within(ending, 2_000);
			transitioning = live.isSessionTransitioning;
		} finally {
			release.resolve();
			await ending;
			method.mockRestore();
			drainSpy.mockRestore();
		}
		expect(fs.readFileSync(originalFile, "utf8")).toContain(text);
		const newFile = manager.getSessionFile();
		if (!newFile) throw new Error("expected a new file");
		expect(fs.readFileSync(newFile, "utf8")).not.toContain(text);
		expect({ early, transitioning }).toEqual({ early: "resolved true", transitioning: false });
	}, 20_000);
}
