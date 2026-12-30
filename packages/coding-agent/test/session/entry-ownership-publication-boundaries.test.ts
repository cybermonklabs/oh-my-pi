import { existsSync } from "node:fs";
import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import {
	messageEstimateVersion,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "../../src/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });

class HeldWriteStorage extends FileSessionStorage {
	lost: string | undefined;
	write: { entered: PromiseWithResolvers<string>; release: PromiseWithResolvers<Error | undefined> } | undefined;

	holdNextRewrite() {
		return (this.write = {
			entered: Promise.withResolvers<string>(),
			release: Promise.withResolvers<Error | undefined>(),
		});
	}

	override async writeTextAtomic(file: string, body: string, options?: WriteTextAtomicOptions): Promise<void> {
		const write = this.write;
		if (write) {
			this.write = undefined;
			write.entered.resolve(file);
			const refusal = await write.release.promise;
			if (refusal) throw refusal;
		}
		return super.writeTextAtomic(file, body, options);
	}

	sessionClaimLost(id: string): boolean {
		return id === this.lost;
	}
}

it("A21 records a held draft edit's rewrite obligation before cache delivery", async () => {
	using dir = TempDir.createSync("@omp-draft-rewrite-observer-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const id = manager.appendMessage(user("before draft edit"));
	await manager.ensureOnDisk();
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error("no held message");
	const revision = manager.bodyRevision;
	const version = messageEstimateVersion(entry.message);
	const seen: unknown[][] = [];
	const stop = registerMessageCacheInvalidator(message => {
		if (message !== entry.message || message.role !== "user") return;
		seen.push([
			message.content,
			manager.captureState().needsRewrite,
			manager.getLeafId(),
			manager.bodyRevision - revision,
			messageEstimateVersion(message) - version,
		]);
	});
	try {
		expect(manager.captureState().needsRewrite).toBe(false);
		manager.updateEntryBody(id, draft => {
			if (draft.type !== "message" || draft.message.role !== "user") throw new Error("no user draft");
			draft.message.content = "after draft edit";
		});
		expect(seen).toEqual([["after draft edit", true, id, 1, 1]]);
		await manager.rewriteEntries();
		expect(await storage.readText(manager.getSessionFile()!)).toContain("after draft edit");
	} finally {
		stop();
		await manager.close();
	}
});

for (const image of [true, false]) {
	it(`A${image ? "22" : "23"} publishes the ${image ? "image" : "thinking"} rewrite before cache delivery`, async () => {
		using dir = TempDir.createSync("@omp-maintenance-rewrite-observer-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const id = image
			? manager.appendMessage({
					role: "user",
					timestamp: 1,
					content: [
						{ type: "text", text: "visible image context" },
						{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
					],
				})
			: manager.appendMessage({
					...createAssistantMessage("visible answer"),
					content: [
						{ type: "thinking", thinking: "remove this private reasoning" },
						{ type: "text", text: "visible answer" },
					],
				});
		await manager.ensureOnDisk();
		const entry = manager.getEntry(id);
		if (entry?.type !== "message") throw new Error("missing maintenance target");
		const auth = createInMemoryAuthStorage();
		const model = createMockModel();
		const agent = new Agent({ initialState: { model, systemPrompt: ["Fixture"] }, convertToLlm });
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const session = new AgentSession({
			agent,
			settings,
			sessionManager: manager,
			modelRegistry: new ModelRegistry(auth),
			toolRegistry: new Map(),
		});
		const version = messageEstimateVersion(entry.message);
		const revision = manager.bodyRevision;
		const seen: unknown[][] = [];
		const stop = registerMessageCacheInvalidator(message => {
			if (message !== entry.message) return;
			const current = manager.getEntry(id);
			if (current?.type !== "message" || (current.message.role !== "user" && current.message.role !== "assistant"))
				return;
			const parts =
				typeof current.message.content === "string" ? [] : current.message.content.map(block => block.type);
			seen.push([
				parts,
				manager.captureState().needsRewrite,
				manager.getLeafId(),
				manager.bodyRevision - revision,
				messageEstimateVersion(message) - version,
			]);
		});
		try {
			expect(manager.captureState().needsRewrite).toBe(false);
			if (image) expect((await session.dropImages()).removed).toBe(1);
			else expect((await session.shake("thinking")).thinkingBlocksDropped).toBe(1);
			expect(seen).toEqual([[["text"], true, id, 1, 1]]);
			const raw = await storage.readText(manager.getSessionFile()!);
			expect(raw).toContain(image ? "visible image context" : "visible answer");
			expect(raw).not.toContain(image ? '"type":"image"' : '"type":"thinking"');
		} finally {
			stop();
			await session.dispose();
			auth.close();
		}
	});
}

it("A27 publishes explicit branch selection version before the append hook", async () => {
	using dir = TempDir.createSync("@omp-selected-branch-hook-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("original branch root"));
	manager.appendMessage(user("original leaf"));
	await manager.ensureOnDisk();
	const version = manager.getBranchSelectionVersion();
	const seen: unknown[][] = [];
	let child: string | undefined;
	manager.onEntryAppended = entry => {
		if (entry.type !== "message" || entry.message.role !== "user" || entry.message.content !== "selected branch")
			return;
		seen.push([manager.getLeafId(), manager.getBranchSelectionVersion()]);
		child = manager.appendCustomEntry("child of selected entry");
	};
	try {
		const chosen = manager.appendMessageToBranch(user("selected branch"), root, { preserveActiveLeaf: false });
		expect(seen).toEqual([[chosen, version + 1]]);
		expect(manager.getEntry(child!)?.parentId).toBe(chosen);
		expect(manager.getLeafId()).toBe(child!);
		await manager.flush();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path(), storage, {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getBranch().map(entry => entry.id)).toEqual([root, chosen, child!]);
		} finally {
			await reopened.close();
		}
	} finally {
		await manager.close();
	}
});

it("A29 holds an incremental patch observer through a provisional batch write", async () => {
	using dir = TempDir.createSync("@omp-batch-patch-observer-");
	const storage = new HeldWriteStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const root = manager.appendMessage(user("before batch patch"));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const target = manager.getEntry(root);
	if (target?.type !== "message") throw new Error("missing batch patch target");
	const seen: unknown[][] = [];
	let staged: string | undefined;
	let patching: Promise<void> | undefined;
	const stop = registerMessageCacheInvalidator(message => {
		if (message !== target.message || message.role !== "user") return;
		seen.push([message.content, manager.getLeafId(), storage.readTextSync(file).includes(staged!)]);
	});
	const hold = storage.holdNextRewrite();
	const batch = manager.appendEntriesAtomically(() => {
		patching = manager.patchEntries([{ entryId: root, message: { content: "edited in provisional batch" } }]);
		void patching.catch(() => undefined);
		staged = manager.appendCustomEntry("staged after patch");
	});
	void batch.catch(() => undefined);
	try {
		expect(await withTimeout(hold.entered.promise, 5_000, "batch rewrite")).toBe(file);
		expect(target.message).toMatchObject({ content: "edited in provisional batch" });
		expect(seen).toEqual([]);
		hold.release.resolve(undefined);
		await batch;
		await patching;
		expect(seen).toEqual([["edited in provisional batch", staged, true]]);
	} finally {
		hold.release.resolve(undefined);
		stop();
		await batch.catch(() => undefined);
		await patching?.catch(() => undefined);
		await manager.close();
	}
});

for (const mode of ["commit", "refuse", "retain"] as const) {
	it(`A58 settles the batch title before notifying session name observers (${mode})`, async () => {
		using dir = TempDir.createSync("@omp-batch-title-observer-");
		const storage = new HeldWriteStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		manager.appendMessage(user("before title"));
		await manager.setSessionName("original title", "user");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const leaf = manager.getLeafId();
		const revision = manager.titleRevision;
		const hold = storage.holdNextRewrite();
		const names: unknown[][] = [];
		const hooks: string[] = [];
		const stop = manager.onSessionNameChanged(() => {
			names.push([
				manager.getSessionName(),
				storage.readTextSync(file).includes('"title":"batch title"'),
				manager.getLeafId(),
			]);
		});
		manager.onEntryAppended = entry => hooks.push(entry.id);
		let naming: Promise<boolean> | undefined;
		const batch = manager.appendEntriesAtomically(() => {
			naming = manager.setSessionName("batch title", "user");
			void naming.catch(() => undefined);
		});
		const outcome = batch.catch(error => error);
		const failure = new Error("refuse staged title");
		try {
			expect(await withTimeout(hold.entered.promise, 5_000, "staged title rewrite")).toBe(file);
			const staged = manager.getLeafId();
			if (!staged) throw new Error("missing staged title row");
			expect(staged).not.toBe(leaf);
			expect(names).toEqual([]);
			expect(hooks).toEqual([]);
			let retained: string | null | undefined;
			if (mode === "retain") {
				await manager.setSessionName("retained title", "user");
				retained = manager.getLeafId();
				expect(names).toEqual([]);
				expect(hooks).toEqual([]);
			}
			hold.release.resolve(mode === "commit" ? undefined : failure);
			expect(await outcome).toBe(mode === "commit" ? undefined : failure);
			await naming;
			expect(manager.titleRevision).toBe(revision + (mode === "retain" ? 2 : 1));
			if (mode !== "commit") {
				expect(hooks).toEqual(mode === "retain" ? [retained!] : []);
				expect(names).toEqual(mode === "retain" ? [["retained title", false, retained]] : []);
				const title = mode === "retain" ? "retained title" : "original title";
				expect(manager.getSessionName()).toBe(title);
				expect(manager.getHeader()?.title).toBe(title);
				expect(manager.getLeafId()).toBe(retained ?? leaf);
				const body = await storage.readText(file);
				expect(body).toContain(`"title":"${title}"`);
				expect(body).not.toContain('"title":"batch title"');
				expect(body).not.toContain(staged);
			} else {
				expect(hooks).toEqual([staged]);
				expect(names).toEqual([["batch title", true, staged]]);
			}
		} finally {
			hold.release.resolve(undefined);
			stop();
			await outcome;
			await naming?.catch(() => undefined);
			await manager.close();
		}
	});
}

for (const route of ["A71", "A72"] as const) {
	it(`${route} withholds a batch writer move until its sibling contains the staged entry`, async () => {
		using dir = TempDir.createSync("@omp-batch-writer-move-");
		const storage = new HeldWriteStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		manager.appendMessage(user("durable source"));
		await manager.ensureOnDisk();
		const source = manager.getSessionFile()!;
		const sourceId = manager.getSessionId();
		const hold = storage.holdNextRewrite();
		const seen: unknown[][] = [];
		let staged: string | undefined;
		const observe = (file: string, from?: string) => {
			const written = existsSync(file) && storage.readTextSync(file).includes(staged!);
			seen.push([file, from, manager.getLeafId(), written]);
		};
		const stop =
			route === "A71"
				? manager.onPersistenceNotice(notice => observe(notice.to, notice.from))
				: manager.onSessionFileChanged(() => observe(manager.getSessionFile()!));
		const batch = manager.appendEntriesAtomically(() => {
			staged = manager.appendCustomEntry("staged before ownership refusal");
			storage.lost = sourceId;
		});
		void batch.catch(() => undefined);
		try {
			const sibling = await withTimeout(
				hold.entered.promise,
				5_000,
				"ownership refusal did not reach a replacement write",
			);
			expect(sibling).not.toBe(source);
			expect(manager.getSessionFile()).toBe(sibling);
			expect(manager.getLeafId()).toBe(staged!);
			expect(seen).toEqual([]);
			hold.release.resolve(undefined);
			await batch;
			expect(seen).toEqual([[sibling, route === "A71" ? source : undefined, staged, true]]);
			expect(storage.readTextSync(source)).not.toContain(staged!);
		} finally {
			hold.release.resolve(undefined);
			stop();
			await batch.catch(() => undefined);
			await manager.close();
		}
	});
}
