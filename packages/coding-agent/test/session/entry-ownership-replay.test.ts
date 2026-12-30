import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import { registerMessageCacheInvalidator } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { decodeGuestFrame, isParsedGuestEntry, snapshotGuestMessage } from "../../src/collab/guest-entry";
import { BLOB_PREFIX, type SessionBlobTier } from "../../src/session/blob-store";
import { isColdEntry } from "../../src/session/cold-entries";
import { guardedEntryAdmissions } from "../../src/session/entry-ownership";
import { adoptRuntimeIdentity, currentRuntimeIdentity } from "../../src/session/runtime-identity";
import { CURRENT_SESSION_VERSION } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";

let admittedBefore: number;
beforeEach(() => {
	admittedBefore = guardedEntryAdmissions();
});
afterEach(() => {
	if (Bun.env.PI_TEST_SESSION_ENTRY_GUARD === "1") expect(guardedEntryAdmissions()).toBeGreaterThan(admittedBefore);
});
function appendForeign(manager: SessionManager, id: string, parentId: string, fields: object): void {
	const file = manager.getSessionFile();
	if (!file) throw new Error("missing session file");
	fs.appendFileSync(file, `${JSON.stringify({ id, parentId, timestamp: new Date().toISOString(), ...fields })}\n`);
	manager.appendCustomEntry("adopt-foreign");
}

it("commits a foreign prune before notifying message-cache observers", async () => {
	const dir = TempDir.createSync("@omp-owned-foreign-prune-");
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	try {
		const id = manager.appendMessage({
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: "long result" }],
			isError: false,
			timestamp: 1,
		});
		await manager.ensureOnDisk();
		const entry = manager.getEntry(id);
		if (entry?.type !== "message") throw new Error("missing tool result");
		const start = manager.bodyRevision;
		const seen: unknown[] = [];
		const unsubscribe = registerMessageCacheInvalidator(message => {
			if (message !== entry.message || message.role !== "toolResult") return;
			seen.push([message.prunedAt, message.content, manager.bodyRevision > start]);
		});
		try {
			appendForeign(manager, "foreign-prune", id, {
				type: "custom",
				customType: "tool_result_prune",
				data: { results: [{ entryId: id, notice: "pruned", prunedAt: 10 }] },
			});
			await manager.flush();
		} finally {
			unsubscribe();
		}
		expect(seen).toEqual([[10, [{ type: "text", text: "pruned" }], true]]);
	} finally {
		await manager.close();
		dir.removeSync();
	}
});

it("commits a foreign patch before notifying message-cache observers", async () => {
	using dir = TempDir.createSync("@omp-owned-foreign-patch-");
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	try {
		const id = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		await manager.ensureOnDisk();
		const held = manager.getEntry(id);
		if (held?.type !== "message") throw new Error("Missing user turn");
		const start = manager.bodyRevision;
		const durableBefore = manager.captureState().durable;
		if (!durableBefore) throw new Error("Expected the original durable frontier");
		const seen: unknown[] = [];
		const unsubscribe = registerMessageCacheInvalidator(message => {
			if (message === held.message && message.role === "user") {
				seen.push([message.content, manager.bodyRevision > start, manager.captureState().durable?.count]);
			}
		});
		try {
			appendForeign(manager, "foreign-patch", id, {
				type: "custom",
				customType: "entry_patch",
				data: { patches: [{ entryId: id, message: { content: "patched by foreign writer" } }] },
			});
			await manager.flush();
		} finally {
			unsubscribe();
		}
		expect(seen).toEqual([["patched by foreign writer", true, durableBefore.count + 1]]);
	} finally {
		await manager.close();
	}
});

it("commits a deferred foreign image before notifying message-cache observers", async () => {
	const bytes = Buffer.from("foreign deferred image");
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const ref = BLOB_PREFIX + hash;
	const readStarted = Promise.withResolvers<void>();
	const allowRead = Promise.withResolvers<void>();
	const tier: SessionBlobTier = {
		store() {},
		async sizes() {
			return new Map([[hash, bytes.length]]);
		},
		async read(hashes, visit) {
			if (!hashes.includes(hash)) return;
			readStarted.resolve();
			await allowRead.promise;
			await visit(hash, bytes);
		},
		async repair() {
			return 0;
		},
		async reference() {},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
	class StorageWithTier extends FileSessionStorage {
		readonly blobTier = tier;
	}
	const dir = TempDir.createSync("@omp-owned-deferred-blob-");
	const manager = SessionManager.create(dir.path(), dir.path(), new StorageWithTier(), { suppressBreadcrumb: true });
	try {
		const parentId = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		await manager.ensureOnDisk();
		const id = "foreign-deferred-image";
		appendForeign(manager, id, parentId, {
			type: "message",
			message: { role: "user", timestamp: 2, content: [{ type: "image", mimeType: "image/png", data: ref }] },
		});
		await manager.flush();
		await withTimeout(readStarted.promise, 3000, "foreign image never reached the blob tier");
		const entry = manager.getEntry(id);
		if (entry?.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
			throw new Error("missing foreign image message");
		}
		const image = entry.message.content[0];
		if (image?.type !== "image") throw new Error("missing foreign image block");
		expect(image.data).toBe(ref);
		const before = manager.bodyRevision;
		const committed = Promise.withResolvers<unknown>();
		const unsubscribe = registerMessageCacheInvalidator(message => {
			if (message !== entry.message || message.role !== "user" || typeof message.content === "string") return;
			const block = message.content[0];
			if (block?.type === "image") committed.resolve([block.data, manager.bodyRevision > before]);
		});
		try {
			allowRead.resolve();
			expect(await withTimeout(committed.promise, 3000, "restored image did not notify")).toEqual([
				bytes.toString("base64"),
				true,
			]);
		} finally {
			unsubscribe();
		}
	} finally {
		allowRead.resolve();
		await manager.close();
		dir.removeSync();
	}
});

it("keeps inner edits to the same entry when an outer body callback returns", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
	manager.updateEntryBody(id, outer => {
		if (outer.type !== "message" || outer.message.role !== "user") throw new Error("Missing outer draft");
		manager.updateEntryBody(id, inner => {
			if (inner.type !== "message" || inner.message.role !== "user") throw new Error("Missing inner draft");
			inner.message.content = "inner content";
		});
		outer.message.timestamp = 2;
	});
	expect(entry.message.content).toBe("inner content");
	expect(entry.message.timestamp).toBe(2);
});

it("commits a cold tier completion and leaves a replaced image alone", async () => {
	using dir = TempDir.createSync("@omp-owned-cold-blob-");
	const bytes = Buffer.from(`cold deferred image ${dir.path()}`);
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const ref = BLOB_PREFIX + hash;
	const readStarted = Promise.withResolvers<void>();
	const allowRead = Promise.withResolvers<void>();
	let available = false;
	const tier: SessionBlobTier = {
		store() {},
		async sizes() {
			return available ? new Map([[hash, bytes.length]]) : new Map();
		},
		async read(hashes, visit) {
			if (!available || !hashes.includes(hash)) return;
			readStarted.resolve();
			await allowRead.promise;
			await visit(hash, bytes);
		},
		async repair() {
			return 0;
		},
		async reference() {},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
	class ColdTierStorage extends FileSessionStorage {
		readonly blobTier = tier;
	}
	const time = new Date(0).toISOString();
	const file = dir.join("cold-tier.jsonl");
	const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });
	await Bun.write(
		file,
		[
			{ type: "session", version: CURRENT_SESSION_VERSION, id: "cold-tier", cwd: dir.path(), timestamp: time },
			{
				type: "message",
				id: "tool",
				parentId: null,
				timestamp: time,
				message: {
					role: "toolResult",
					toolCallId: "call",
					toolName: "read",
					timestamp: 1,
					isError: false,
					content: [image(ref)],
					details: { images: [image(ref)] },
				},
			},
			{
				type: "message",
				id: "user",
				parentId: "tool",
				timestamp: time,
				message: {
					role: "user",
					content: "kept",
					timestamp: 2,
				},
			},
			{
				type: "compaction",
				id: "cut",
				parentId: "user",
				timestamp: time,
				firstKeptEntryId: "user",
				summary: "Earlier turn",
				tokensBefore: 1000,
			},
		]
			.map(row => `${JSON.stringify(row)}\n`)
			.join(""),
	);
	const manager = await SessionManager.open(file, dir.path(), new ColdTierStorage(), {
		coldStore: true,
		suppressBreadcrumb: true,
	});
	try {
		const entry = manager.getEntry("tool");
		if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Missing cold result");
		expect(isColdEntry(entry)).toBe(true);
		available = true;
		expect(entry.message.content[0]).toEqual(image(ref));
		await withTimeout(readStarted.promise, 3000, "cold record did not reach the tier");
		manager.updateEntryBody(entry.id, draft => {
			if (draft.type !== "message" || draft.message.role !== "toolResult") throw new Error("Missing result draft");
			draft.message.content = [image("replacement")];
		});
		const before = manager.bodyRevision;
		const committed = Promise.withResolvers<unknown>();
		const unsubscribe = registerMessageCacheInvalidator(message => {
			if (message !== entry.message || message.role !== "toolResult") return;
			committed.resolve([message.content, message.details, manager.bodyRevision > before]);
		});
		try {
			allowRead.resolve();
			expect(await withTimeout(committed.promise, 3000, "cold restoration did not notify")).toEqual([
				[image("replacement")],
				{ images: [image(bytes.toString("base64"))] },
				true,
			]);
		} finally {
			unsubscribe();
		}
	} finally {
		allowRead.resolve();
		await manager.close();
	}
});

it("copies a cold retained row without materializing it and holds its record after the source closes", async () => {
	using dir = TempDir.createSync("@omp-copy-cold-retained-");
	const file = dir.join("retained.jsonl");
	const timestamp = "2025-01-01T00:00:00.000Z";
	const content = "retained cold content ".repeat(64);
	await Bun.write(
		file,
		[
			{ type: "session", id: "retained", version: CURRENT_SESSION_VERSION, cwd: dir.path(), timestamp },
			{
				type: "message",
				id: "cold",
				parentId: null,
				timestamp,
				message: { role: "user", content, timestamp: 1 },
			},
			{
				type: "message",
				id: "kept",
				parentId: "cold",
				timestamp,
				message: { role: "user", content: "kept", timestamp: 2 },
			},
			{
				type: "compaction",
				id: "cut",
				parentId: "kept",
				timestamp,
				firstKeptEntryId: "kept",
				summary: "summary",
				tokensBefore: 100,
			},
		]
			.map(row => `${JSON.stringify(row)}\n`)
			.join(""),
	);
	const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	const target = SessionManager.inMemory(dir.path());
	const originalRuntime = currentRuntimeIdentity();
	let clone: SessionManager | undefined;
	try {
		if (!manager.isHistoryLoaded()) await manager.loadHistory();
		const original = manager.getEntry("cold");
		if (original?.type !== "message") throw new Error("Missing cold user row");
		expect(isColdEntry(original)).toBe(true);
		const before = manager.coldStoreStats().materializations;
		const runtime = { version: "retained stamp" };
		adoptRuntimeIdentity(runtime);
		target.appendEntryCopies([original]);
		const copied = target.getEntries().at(-1);
		if (copied?.type !== "message" || copied.message.role !== "user") throw new Error("Missing retained copy");
		runtime.version = "changed by caller";
		expect(copied.runtime?.version).toBe("retained stamp");
		expect(copied.copyOf).toBe("cold");
		expect(manager.coldStoreStats().materializations - before).toBe(0);
		expect(isColdEntry(copied)).toBe(true);
		clone = target.cloneCurrentSession({ persist: false });
	} finally {
		adoptRuntimeIdentity(originalRuntime);
		await target.close();
		await manager.close();
	}
	if (!clone) throw new Error("Missing retained clone");
	try {
		expect(clone.getEntries().at(-1)).toMatchObject({ message: { content } });
	} finally {
		await clone.close();
	}
});

it("adopts each decoded guest entry once and keeps the live projection detached", () => {
	const manager = SessionManager.inMemory();
	const frame = decodeGuestFrame(
		JSON.stringify({
			t: "entry",
			entry: {
				type: "message",
				id: "guest-user",
				parentId: null,
				timestamp: "2025-01-01T00:00:00.000Z",
				message: { role: "user", content: [{ type: "text", text: "admitted" }], timestamp: 1 },
			},
		}),
	);
	if (!isParsedGuestEntry(frame)) throw new Error("Expected a privately decoded frame");
	const live = snapshotGuestMessage(frame);
	if (live?.role !== "user" || typeof live.content === "string" || live.content[0]?.type !== "text")
		throw new Error("Expected the live user message projection");
	manager.replayGuestEntry(frame);
	live.content[0].text = "changed by the agent";
	const stored = manager.getEntry("guest-user");
	if (stored?.type !== "message" || stored.message.role !== "user" || typeof stored.message.content === "string")
		throw new Error("Expected the stored user message");
	const block = stored.message.content[0];
	expect(block?.type === "text" && block.text).toBe("admitted");
	expect(() => manager.replayGuestEntry(frame)).toThrow("Expected an unconsumed guest journal entry");
	expect(manager.getEntries()).toHaveLength(1);
});
