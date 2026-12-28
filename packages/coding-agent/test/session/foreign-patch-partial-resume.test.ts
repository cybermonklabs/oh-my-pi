/**
 * A session read from its newest compaction's cut on (file storage), whose journal a writer that takes no lease
 * appended to: a plain record is taken in by the bytes past the frontier alone, with no read of the older entries and
 * no whole write after it. So is a patch that also names an entry before the cut, with no whole write either: the
 * request's check then reads the older entries, which applies the patch to the older one (a context build refuses until
 * then), and the request carries the patch of the entry after the cut.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { toEntryPatchData } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as sessionManager from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	REOPEN_IDS,
	deterministic,
	generateEveryKindSession,
	pathSince,
	recordsWithOffsets,
	rewriteCompaction,
	user,
} from "./resume-tail-fixture";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

/** The key the mock provider is given: it reaches no provider. */
function fakeKey(): string {
	return "test-key";
}

/** A session generated with fixed ids and clock, opened from its newest compaction's cut on. */
async function openPartly(
	dir: string,
	from?: number,
): Promise<{ file: string; manager: sessionManager.SessionManager; storage: FileSessionStorage }> {
	const undo = deterministic(from);
	const { file } = await generateEveryKindSession(dir);
	undo();
	const storage = new FileSessionStorage();
	const before = { ...sessionManager.SessionManager.transcriptLoads };
	const manager = await sessionManager.SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
	expect(pathSince(before)).toBe("partial");
	return { file, manager, storage };
}

/** Append `record` to `file` as a writer that takes no lease does, parented to the journal's last entry. */
async function appendByHand(file: string, fields: Record<string, unknown>): Promise<string> {
	const records = await recordsWithOffsets(file);
	const id = `hand${crypto.randomUUID().replaceAll("-", "").slice(0, 4)}`;
	const record = { ...fields, id, parentId: records.at(-1)!.entry.id, timestamp: new Date().toISOString() };
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
	return id;
}

/** Count the whole writes of `storage`'s journal from now on. */
function countWholeWrites(storage: FileSessionStorage): () => number {
	let writes = 0;
	for (const name of ["writeTextSync", "writeLinesSync", "writeTextAtomic", "writeLinesAtomic"] as const) {
		const write = storage[name].bind(storage) as (...args: unknown[]) => unknown;
		spyOn(storage, name).mockImplementation(((...args: unknown[]) => {
			writes++;
			return write(...args);
		}) as never);
	}
	return () => writes;
}

describe("another writer's append to a session read from its newest compaction on", () => {
	it("takes a plain record in by its bytes alone, with no read of the older entries and no whole write", async () => {
		using dir = TempDir.createSync("@omp-foreign-partial-append-");
		const { file, manager, storage } = await openPartly(dir.path());
		try {
			const probe = await appendByHand(file, { type: "custom", customType: "probe", data: {} });
			const wholeWrites = countWholeWrites(storage);

			const tookIn = await manager.takeInForeignWrites();
			manager.appendMessage(user("a request after the other writer's append"));
			await manager.flush();

			expect({
				tookIn,
				historyLoaded: manager.isHistoryLoaded(),
				kept: manager.getEntry(probe)?.type,
				wholeWrites: wholeWrites(),
				stored: (await Bun.file(file).text()).includes(`"id":"${probe}"`),
			}).toEqual({ tookIn: true, historyLoaded: false, kept: "custom", wholeWrites: 0, stored: true });
		} finally {
			await manager.close();
		}
	}, 120_000);

	it("reads the unloaded prefix when a conflict withholds an input to a legacy compaction", async () => {
		using dir = TempDir.createSync("@omp-foreign-partial-conflict-");
		const undo = deterministic();
		const { file, newest, olderRequest } = await generateEveryKindSession(dir.path()).finally(undo);
		await rewriteCompaction(file, newest, entry => {
			delete entry.provenance;
		});
		const before = { ...sessionManager.SessionManager.transcriptLoads };
		const manager = await sessionManager.SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(pathSince(before)).toBe("partial");
			expect(JSON.stringify(manager.buildSessionContext().messages)).toContain("summary two");
			expect(manager.getLoadedBranch().some(entry => entry.id === olderRequest)).toBe(false);
			await appendByHand(file, {
				type: "custom",
				customType: "fork_conflict",
				data: {
					conflictId: "partial-prefix-conflict",
					entryId: olderRequest,
					journal: { path: file, sessionId: manager.getSessionId() },
					linePosition: 0,
				},
			});
			expect(await manager.takeInForeignWrites()).toBe(true);
			expect(manager.isHistoryLoaded()).toBe(true);
			expect(manager.getEntry(olderRequest)).toMatchObject({ customType: "withheld_entry" });
			const rebuilt = JSON.stringify(manager.buildSessionContext().messages);
			expect(rebuilt).toContain("the last request");
			expect(rebuilt).not.toContain("summary two");
		} finally {
			await manager.close();
		}
	}, 120_000);

	it("takes in a patch that also names an entry before the cut by its bytes alone, then reads the older entries for the request", async () => {
		using dir = TempDir.createSync("@omp-foreign-partial-patch-");
		const { file, manager } = await openPartly(dir.path());
		const auth = await AuthStorage.create(":memory:");
		auth.keys.setRuntime(model.provider, fakeKey());
		let session: AgentSession | undefined;
		try {
			const records = await recordsWithOffsets(file);
			const newest = records.findLastIndex(record => record.entry.type === "compaction");
			const isNote = (entry: (typeof records)[number]["entry"]): boolean =>
				entry.type === "custom_message" && typeof entry.content === "string" && entry.content.startsWith("note ");
			// A covered note before the cut and a note kept after the compaction.
			const older = records.find((record, at) => at < newest && isNote(record.entry))?.entry;
			const recent = records.findLast((record, at) => at > newest && isNote(record.entry))?.entry;
			if (older?.type !== "custom_message" || recent?.type !== "custom_message") {
				throw new Error("Expected a note before the fixture's newest compaction and one after it");
			}
			const recentText = recent.content as string;
			const patchedOlder = "older note patched by a writer without the lease";
			const patchedRecent = "RECENT NOTE PATCHED BY A WRITER WITHOUT THE LEASE";
			const mock = createMockModel({ handler: { content: ["ok"] } });
			const agent = new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: mock.stream,
			});
			session = new AgentSession({
				agent,
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: new ModelRegistry(auth),
			});
			// One record naming both: taken in by its bytes; the one before the cut is patched once the older entries are read.
			await appendByHand(file, {
				type: "custom",
				customType: "entry_patch",
				data: toEntryPatchData([
					{ entryId: older.id, entry: { content: patchedOlder } },
					{ entryId: recent.id, entry: { content: patchedRecent } },
				]),
			});
			const named: string[] = [];
			manager.onForeignEntryPatches(ids => named.push(...ids));
			const takeIn = manager.takeInForeignWrites.bind(manager);
			let historyLoadedAtTakeIn: boolean | undefined;
			spyOn(manager, "takeInForeignWrites").mockImplementation(async () => {
				const adopted = await takeIn();
				if (adopted) historyLoadedAtTakeIn = manager.isHistoryLoaded();
				return adopted;
			});

			await session.prompt("a request after the other writer's patch");

			const sent = JSON.stringify(mock.calls[0]?.context.messages ?? []);
			const taken = {
				requests: mock.calls.length,
				failure: session.getLastAssistantMessage()?.errorMessage,
				historyLoadedAtTakeIn,
				historyLoaded: manager.isHistoryLoaded(),
				named: [older.id, recent.id].map(id => named.includes(id)),
				recentSent: sent.includes(patchedRecent),
				recentOldSent: new RegExp(`${recentText}(?![0-9])`).test(sent),
				olderSent: sent.includes(patchedOlder),
				staleSummarySent: sent.includes("summary two"),
			};
			await manager.loadHistory();
			const loaded = manager.getEntry(older.id);
			expect({ ...taken, olderContent: loaded?.type === "custom_message" ? loaded.content : undefined }).toEqual({
				requests: 1,
				failure: undefined,
				historyLoadedAtTakeIn: true,
				historyLoaded: true,
				named: [false, true],
				recentSent: true,
				recentOldSent: false,
				olderSent: true,
				staleSummarySent: false,
				olderContent: patchedOlder,
			});
		} finally {
			await session?.dispose();
			await manager.close();
			auth.close();
		}
	}, 120_000);

	it("keeps the new session's older entries unread after switching away from a pending pre-cut patch", async () => {
		using first = TempDir.createSync("@omp-foreign-patch-switch-from-");
		using second = TempDir.createSync("@omp-foreign-patch-switch-to-");
		const { file, manager } = await openPartly(first.path());
		const destination = await openPartly(second.path(), REOPEN_IDS);
		await destination.manager.close();
		try {
			expect(manager.getSessionId()).not.toBe(destination.manager.getSessionId());
			const records = await recordsWithOffsets(file);
			const older = records.find(record => record.entry.type === "custom_message")?.entry;
			if (older?.type !== "custom_message") throw new Error("Expected an older note");
			expect(manager.getLoadedBranch().some(entry => entry.id === older.id)).toBe(false);
			const patchId = await appendByHand(file, {
				type: "custom",
				customType: "entry_patch",
				data: toEntryPatchData([{ entryId: older.id, entry: { content: "OLDER NOTE AFTER PATCH" } }]),
			});

			manager.appendCustomEntry("probe", {});
			await manager.flush();
			expect(manager.getEntry(patchId)?.type).toBe("custom");
			expect(manager.isHistoryLoaded()).toBe(false);

			await manager.setSessionFile(destination.file);
			expect(manager.getSessionFile()).toBe(destination.file);
			expect(manager.isHistoryLoaded()).toBe(false);
			expect(await manager.takeInForeignWrites()).toBe(false);
			expect(manager.isHistoryLoaded()).toBe(false);
		} finally {
			await manager.close();
		}
	}, 120_000);

	it("reports an unreadable prefix after adopting a patch and applies it when the history read recovers", async () => {
		using dir = TempDir.createSync("@omp-foreign-patch-unread-prefix-");
		const { file, manager } = await openPartly(dir.path());
		try {
			const records = await recordsWithOffsets(file);
			const older = records.find(record => record.entry.type === "custom_message")?.entry;
			if (older?.type !== "custom_message") throw new Error("Expected an older note");
			const patchId = await appendByHand(file, {
				type: "custom",
				customType: "entry_patch",
				data: toEntryPatchData([{ entryId: older.id, entry: { content: "PATCHED AFTER READ RECOVERY" } }]),
			});
			const unread = new Error("Prefix read failed");
			spyOn(manager, "loadHistory").mockRejectedValueOnce(unread).mockRejectedValueOnce(unread);

			const failure = { message: expect.stringContaining("Cannot read the older entries"), cause: unread };
			const error = await manager.takeInForeignWrites().catch((error: unknown) => error);
			expect(typeof sessionManager.SessionForeignPatchHistoryUnreadError).toBe("function");
			expect(error).toBeInstanceOf(sessionManager.SessionForeignPatchHistoryUnreadError);
			expect(error).toMatchObject(failure);
			expect(manager.getEntry(patchId)?.type).toBe("custom");
			expect(manager.isHistoryLoaded()).toBe(false);
			await expect(manager.takeInForeignWrites()).rejects.toMatchObject(failure);
			expect(manager.isHistoryLoaded()).toBe(false);

			expect(await manager.takeInForeignWrites()).toBe(false);
			expect(manager.getEntry(older.id)).toMatchObject({ content: "PATCHED AFTER READ RECOVERY" });
		} finally {
			await manager.close();
		}
	}, 120_000);
});
