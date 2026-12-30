import { it, expect } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

for (const refuse of [false, true]) {
	it(`awaits Vibe tombstones and the mode row through a ${refuse ? "refused" : "successful"} persisted exit`, async () => {
		using dir = TempDir.createSync("@omp-vibe-exit-live-tap-");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const operationError = new Error("refused Vibe exit fixture");
		let pause = false;
		const storage = new (class extends FileSessionStorage {
			override async writeTextAtomic(
				file: string,
				content: string,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (pause) {
					pause = false;
					entered.resolve();
					await release.promise;
					if (refuse) throw operationError;
				}
				await super.writeTextAtomic(file, content, options);
			}
		})();
		const parent = SessionManager.create(dir.path(), dir.path(), storage);
		const registry = new VibeSessionRegistry();
		const ownerId = `owner-${parent.getSessionId()}`;
		const workerId = `worker-${parent.getSessionId()}`;
		const parentHandle = {
			getAgentId: () => ownerId,
			getSessionId: () => parent.getSessionId(),
			getSessionFile: () => parent.getSessionFile() ?? null,
			sessionManager: parent,
			settings: Settings.isolated(),
		};
		let exiting: Promise<unknown> | undefined;
		try {
			parent.appendModeChange("vibe");
			await parent.ensureOnDisk();
			const file = parent.getSessionFile()!;
			const childName = `${workerId}.jsonl`;
			const child = await SessionManager.open(path.join(file.slice(0, -6), childName), undefined, storage, {
				initialCwd: dir.path(),
				parentSession: parent.getSessionId(),
				suppressBreadcrumb: true,
			});
			try {
				child.appendSessionInit({ systemPrompt: ["worker"], task: "test", tools: [] });
				await child.ensureOnDisk();
			} finally {
				await child.close();
			}
			const worker = {
				version: VIBE_LIFECYCLE_VERSION,
				id: workerId,
				ownerId,
				parentSessionId: parent.getSessionId(),
			};
			parent.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
				...worker,
				action: "spawn",
				agent: "sonic",
				cli: "fast",
				childSessionFile: childName,
				createdAt: Date.now(),
			});
			parent.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...worker, action: "turn-settled", turn: 1 });
			await parent.flush();
			expect(await registry.rehydrate(parentHandle)).toBe(1);
			const before = storage.readTextSync(file);
			const received: string[] = [];
			parent.onEntryAppended = entry => {
				if (entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE) received.push("tombstone");
				if (entry.type === "mode_change") received.push(entry.mode);
			};
			pause = true;
			let settled = false;
			exiting = registry
				.killAll(parentHandle)
				.catch(error => error)
				.finally(() => {
					settled = true;
				});
			await withTimeout(entered.promise, 5_000, "Vibe exit did not hand off the atomic write");
			expect(settled).toBe(false);
			expect(received).toEqual([]);
			expect(storage.readTextSync(file)).toBe(before);
			release.resolve();
			if (refuse) {
				expect(await exiting).toBe(operationError);
				expect(received).toEqual([]);
				expect(storage.readTextSync(file)).not.toContain('"action":"tombstone"');
				expect(await registry.killAll(parentHandle)).toBe(1);
			} else expect(await exiting).toBe(1);
			expect(received).toEqual(["tombstone", "none"]);
			const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			try {
				const [tombstone, mode] = reopened.getEntries().slice(-2);
				expect(tombstone).toMatchObject({
					type: "custom",
					customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
					data: { id: workerId, action: "tombstone", reason: "mode-exit" },
				});
				expect(mode).toMatchObject({ type: "mode_change", mode: "none", parentId: tombstone?.id });
			} finally {
				await reopened.close();
			}
			expect(await registry.killAll(parentHandle)).toBe(0);
		} finally {
			release.resolve();
			await exiting;
			await parent.close();
		}
	});
}
