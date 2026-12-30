import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, it, spyOn } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, isSessionLeaseHeld, onSessionWriterRelease } from "../../src/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

for (const rename of [false, true]) {
	it(`A61/A62 delivers settled writer retargets ${rename ? "for a rename" : "for a lazy repoint"}`, async () => {
		using dir = TempDir.createSync("@omp-observer-lease-retarget-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const leaf = manager.appendMessage(user("keep this branch"));
		manager.claimForWriting();
		const id = manager.getSessionId();
		const source = manager.getSessionFile()!;
		if (rename) await manager.ensureOnDisk();
		expect(existsSync(source)).toBe(rename);
		expect(isSessionLeaseHeld(id)).toBe(true);
		const destinationCwd = dir.join("workspace");
		const destinationDir = dir.join("new-sessions");
		const destination = path.join(destinationDir, path.basename(source));
		await fs.mkdir(destinationCwd);
		const moves = spyOn(storage, "rename");
		const seen: unknown[][] = [];
		const stop = onSessionWriterRelease((before, after) => {
			if (after !== destination) return;
			seen.push([
				before,
				after,
				manager.getSessionFile(),
				manager.getCwd(),
				manager.getLeafId(),
				isSessionLeaseHeld(id),
			]);
		});
		try {
			await manager.moveTo(destinationCwd, destinationDir);
			expect(moves.mock.calls.filter(([from]) => from === source)).toHaveLength(rename ? 1 : 0);
			const final = [destination, destination, destinationCwd, leaf, true];
			expect(seen).toEqual(
				rename
					? [
							[source, ...final],
							[destination, ...final],
						]
					: [[source, ...final]],
			);
			expect(existsSync(source)).toBe(false);
			if (!rename) expect(existsSync(destination)).toBe(false);
			await manager.ensureOnDisk();
			await manager.flush();
			expect(await storage.readText(destination)).toContain(leaf);
		} finally {
			stop();
			moves.mockRestore();
			await manager.close();
		}
	});
}

it("A41 publishes the captured header and title before the first reverse-relocation listener", async () => {
	using dir = TempDir.createSync("@omp-observer-lease-rollback-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const leaf = manager.appendMessage(user("kept on rollback"));
	await manager.setSessionName("captured title", "user");
	await manager.ensureOnDisk();
	const source = manager.getSessionFile()!;
	const snapshot = manager.captureState();
	const cwd = dir.join("other");
	await fs.mkdir(cwd);
	await manager.moveTo(cwd, dir.join("moved"));
	await manager.setSessionName("post-move title", "user");
	const currentLeaf = manager.getLeafId();
	expect(currentLeaf).not.toBe(leaf);
	const seen: unknown[][] = [];
	const stop = manager.onSessionFileChanged(() => {
		const storedHeader = readFileSync(source, "utf8")
			.split("\n")
			.map(line => line && JSON.parse(line))
			.find(row => row?.type === "session");
		seen.push([
			manager.getSessionFile(),
			manager.getCwd(),
			manager.getHeader()?.title,
			manager.getSessionName(),
			manager.getLeafId(),
			storedHeader?.title,
		]);
	});
	try {
		await manager.rollbackMove(snapshot);
		expect(seen).toEqual([[source, dir.path(), "captured title", "captured title", currentLeaf, "captured title"]]);
	} finally {
		stop();
		await manager.close();
	}
});

for (const restore of [false, true]) {
	it(`A${restore ? "64" : "66"} ${restore ? "restores routing" : "clears dropped routing"} before a real writer release observer`, async () => {
		using dir = TempDir.createSync("@omp-observer-lease-release-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const leaf = manager.appendMessage(user("original"));
		await manager.setSessionName("original title", "user");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const id = manager.getSessionId();
		expect(isSessionLeaseHeld(id)).toBe(true);
		const next = SessionManager.create(dir.path(), dir.path(), storage);
		next.appendMessage(user("restored"));
		await next.setSessionName("restored title", "user");
		await next.ensureOnDisk();
		const state = next.captureState();
		await next.close();
		const seen: unknown[][] = [];
		const stop = onSessionWriterRelease((before, after) => {
			if (before !== file || after !== undefined) return;
			seen.push([
				manager.getSessionFile(),
				manager.getSessionId(),
				manager.getLeafId(),
				manager.getSessionName(),
				isSessionLeaseHeld(id),
			]);
		});
		try {
			if (restore) {
				manager.restoreState(state);
				expect(seen).toEqual([[state.sessionFile, state.sessionId, state.leafId, "restored title", false]]);
			} else {
				const active = manager.getLeafId();
				expect(active).not.toBe(leaf);
				await manager.dropSession(file);
				expect(seen).toEqual([[undefined, id, active, "original title", false]]);
				expect(existsSync(file)).toBe(false);
			}
		} finally {
			stop();
			await manager.close();
		}
	});
}

it("A28 keeps a hook's nested row on the active branch after off-branch model usage", async () => {
	using dir = TempDir.createSync("@omp-observer-model-usage-branch-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const origin = manager.appendMessage(user("earlier turn"));
	const active = manager.appendMessage(user("the active leaf"));
	await manager.ensureOnDisk();
	const seen: unknown[][] = [];
	let child: string | undefined;
	manager.onEntryAppended = entry => {
		seen.push([entry.id, manager.getLeafId()]);
		if (entry.type === "model_usage") child = manager.appendMessage(user("appended by the hook"));
	};
	try {
		const usage = manager.appendModelUsage(
			{
				purpose: "title",
				provider: "anthropic",
				api: "anthropic-messages",
				model: "fixture",
				stopReason: "stop",
				usage: createAssistantMessage("fixture").usage,
			},
			{
				sessionId: manager.getSessionId(),
				parentId: origin,
			},
		);
		expect(usage).toBeDefined();
		expect(manager.getEntry(usage!)).toMatchObject({ parentId: origin, activeLeafId: active });
		expect(child).toBeDefined();
		expect(manager.getEntry(child!)?.parentId).toBe(active);
		expect(manager.getLeafId()).toBe(child!);
		expect(seen).toEqual([
			[usage, active],
			[child, child],
		]);
		await manager.flush();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path(), storage, {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getBranch().map(row => row.id)).toEqual([origin, active, child!]);
			expect(reopened.getEntries().map(row => row.id)).toEqual([origin, active, usage!, child!]);
		} finally {
			await reopened.close();
		}
	} finally {
		await manager.close();
	}
});
