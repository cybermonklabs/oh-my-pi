/**
 * A collab guest fetches a session file in replies of at most `TRANSCRIPT_READ_CAP` bytes, each cut after its last
 * line break, so it never reads a line of the cap or more. `SessionManager.patchEntries` appends an `entry_patch`
 * record for an ordinary line, which leaves that line as first written; for a line of the cap or more it rewrites
 * the file instead, so the patched line is written shortened, both in the session that wrote the line and in one
 * that resumed the file.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import {
	COLLAB_PROTO,
	type CollabFrame,
	parseCollabLink,
	TRANSCRIPT_READ_CAP,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { applyEntryPatches, ENTRY_PATCH_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseJsonlLenient, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { makeHostContext } from "../collab/helpers/throttled-host";
import { assistantMsg } from "../utilities";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

/** Text blocks of 450,000 bytes each: a block persists at most 500,000 characters. */
const TEXT_BLOCK = "X".repeat(450_000);

/** A file session holding one tool result of `blocks` text blocks; returns its id, file and session dir. */
async function sessionWithToolResult(blocks: number) {
	const dir = TempDir.createSync("@pi-oversized-patch-");
	tempDirs.push(dir);
	const sessionDir = path.join(dir.path(), "sessions");
	const manager = SessionManager.create(dir.path(), sessionDir);
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file path");
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	await manager.ensureOnDisk();
	const toolResultId = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: Array.from({ length: blocks }, () => ({ type: "text" as const, text: TEXT_BLOCK })),
		isError: false,
		timestamp: 2,
	});
	await manager.flush();
	return { manager, sessionFile, sessionDir, toolResultId };
}

/** The UTF-8 bytes of the line of `sessionFile` that holds entry `id`, and how many patch records the file holds. */
async function storedLine(sessionFile: string, id: string): Promise<{ lineBytes: number; records: number }> {
	const text = await Bun.file(sessionFile).text();
	const line = text.split("\n").find(candidate => candidate.includes(`"id":"${id}"`));
	if (line === undefined) throw new Error(`Expected a line for entry ${id}`);
	const records = parseJsonlLenient<{ type: string; customType?: string }>(text).filter(
		entry => entry.type === "custom" && entry.customType === ENTRY_PATCH_CUSTOM_TYPE,
	).length;
	return { lineBytes: Buffer.byteLength(line, "utf8"), records };
}

/**
 * Fetch the transcript through a real collab host and guest socket, as the guest's Agent Hub does:
 * request each next page from the last reply's byte offset until EOF or a surfaced read error.
 */
async function fetchAsCollabGuest(manager: SessionManager): Promise<{ text: string; error: string | undefined }> {
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	const agentId = `collab-fetch-${crypto.randomUUID()}`;
	const registry = AgentRegistry.global();
	await using cleanup = new AsyncDisposableStack();
	installInMemoryRelay();
	cleanup.defer(() => uninstallInMemoryRelay());
	const ref = registry.register({ id: agentId, displayName: agentId, kind: "sub", session: null, sessionFile });
	cleanup.defer(() => {
		registry.unregister(agentId, ref);
	});
	const header = {
		type: "session" as const,
		id: "collab-fetch",
		timestamp: new Date(0).toISOString(),
		cwd: "/tmp",
	};
	const host = new CollabHost({
		...makeHostContext({ header, entries: [] }, { notices: [], participantCounts: [] }),
		// The host reads transcripts through the session manager's storage, so pass the real manager.
		sessionManager: manager,
	});
	cleanup.defer(() => host.stop("test done"));
	await withTimeout(host.start("ws://localhost:8788"), 10_000, "The collab host never reached the relay");
	const link = parseCollabLink(host.link);
	if ("error" in link) throw new Error(link.error);
	const guest = new CollabSocket({ wsUrl: link.wsUrl, role: "guest", key: await importRoomKey(link.key) });
	cleanup.defer(() => guest.close());
	const queued: CollabFrame[] = [];
	const waiting: ((frame: CollabFrame) => void)[] = [];
	guest.onFrame = frame => {
		// The host's broadcasts and the snapshot after the welcome answer no request.
		if (frame.t !== "welcome" && frame.t !== "transcript" && frame.t !== "error") return;
		const wake = waiting.shift();
		if (wake) wake(frame);
		else queued.push(frame);
	};
	const nextReply = (what: string): Promise<CollabFrame> => {
		const frame = queued.shift();
		if (frame) return Promise.resolve(frame);
		const { promise, resolve } = Promise.withResolvers<CollabFrame>();
		waiting.push(resolve);
		return withTimeout(promise, 10_000, `The collab host sent no ${what}`);
	};
	guest.onOpen = () => guest.send({ t: "hello", proto: COLLAB_PROTO, name: "fetcher" });
	guest.connect();
	const welcome = await nextReply("welcome");
	if (welcome.t !== "welcome") throw new Error(`Expected a welcome, got ${welcome.t}`);
	let text = "";
	for (let reqId = 1, fromByte = 0; ; reqId++) {
		guest.send({ t: "fetch-transcript", reqId, agentId, fromByte });
		const reply = await nextReply(`transcript reply ${reqId}`);
		if (reply.t !== "transcript" || reply.reqId !== reqId) {
			throw new Error(`Expected transcript reply ${reqId}, got ${reply.t}`);
		}
		if (reply.error !== undefined) return { text, error: reply.error };
		if (reply.text === "") return { text, error: undefined };
		text += reply.text;
		fromByte = reply.newSize;
	}
}

/** Apply the fetched patch records as a collab guest does, then read the target message. */
function fetchedMessage(text: string, id: string) {
	const entries = parseJsonlLenient<FileEntry>(text);
	applyEntryPatches(entries);
	const entry = entries.find(candidate => candidate.type === "message" && candidate.id === id);
	return entry?.type === "message" ? structuredClone(entry.message) : undefined;
}

const PLACEHOLDER = [{ type: "text" as const, text: "[output elided]" }];

describe("SessionManager.patchEntries and the collab fetch cap", () => {
	// If this regresses, a patched tool result whose line holds the cap or more stays whole on disk under a record,
	// and a collab guest can never fetch past that line.
	for (const opened of ["live", "resumed"] as const) {
		it(`rewrites the file when the patched line reaches the cap, in a ${opened} session`, async () => {
			const written = await sessionWithToolResult(10);
			expect((await storedLine(written.sessionFile, written.toolResultId)).lineBytes).toBeGreaterThanOrEqual(
				TRANSCRIPT_READ_CAP,
			);
			let manager = written.manager;
			if (opened === "resumed") {
				await manager.close();
				manager = await SessionManager.open(written.sessionFile, written.sessionDir);
			}
			try {
				await manager.patchEntries([{ entryId: written.toolResultId, message: { content: PLACEHOLDER } }]);
				const after = await storedLine(written.sessionFile, written.toolResultId);
				expect({ records: after.records, lineUnderCap: after.lineBytes < TRANSCRIPT_READ_CAP }).toEqual({
					records: 0,
					lineUnderCap: true,
				});
				const live = manager.getEntry(written.toolResultId);
				if (live?.type !== "message") throw new Error("Expected the live tool result");
				const fetched = await fetchAsCollabGuest(manager);
				expect({
					error: fetched.error,
					toolResult: fetchedMessage(fetched.text, written.toolResultId),
				}).toEqual({ error: undefined, toolResult: structuredClone(live.message) });
			} finally {
				await manager.close();
			}
		}, 60_000);
	}

	// A load takes an older build's resume record off the compaction, and the stored line keeps it. If this regresses,
	// a patch leaves a line that reaches the cap only with its record whole on disk, and a guest never gets past it.
	for (const [how, earlierPrompts, addedLater, spaces] of [
		["read whole", 0, false, 0],
		["streamed", 12, false, 0],
		["added by another writer to the open file", 0, true, 0],
		["added by another writer with spaces that no JSON of it holds", 0, true, 150_000],
	] as const) {
		it(`rewrites the file when an older build's resume record alone takes the line to the cap, ${how}`, async () => {
			const dir = TempDir.createSync("@pi-oversized-patch-");
			tempDirs.push(dir);
			const sessionFile = dir.join("session.jsonl");
			const timestamp = "2026-12-01T00:00:00.000Z";
			const lines: object[] = [
				{ type: "session", version: CURRENT_SESSION_VERSION, id: "old-record", timestamp, cwd: dir.path() },
			];
			let parentId: string | null = null;
			for (let turn = 0; turn < earlierPrompts; turn++) {
				const id = `prompt-${turn}`;
				const message = { role: "user", content: TEXT_BLOCK, timestamp: turn };
				lines.push({ type: "message", id, parentId, timestamp, message });
				parentId = id;
			}
			lines.push({ type: "message", id: "reply", parentId, timestamp, message: assistantMsg("done") });
			const plain = {
				type: "compaction",
				id: "compaction",
				parentId: "reply",
				timestamp,
				summary: "the summary",
				firstKeptEntryId: "reply",
				tokensBefore: 100,
				preserveData: { blocks: Array.from({ length: 9 }, () => TEXT_BLOCK) },
			};
			const stored = { ...plain, resume: { version: 9, states: { a: "Z".repeat(200_000 - spaces) } } };
			const compactionText = `${JSON.stringify(stored).slice(0, -1)}${" ".repeat(spaces)}}`;
			expect(Buffer.byteLength(JSON.stringify(plain))).toBeLessThan(TRANSCRIPT_READ_CAP);
			expect(Buffer.byteLength(compactionText)).toBeGreaterThanOrEqual(TRANSCRIPT_READ_CAP);
			const texts = lines.map(line => JSON.stringify(line));
			if (!addedLater) texts.push(compactionText);
			await Bun.write(sessionFile, texts.map(text => `${text}\n`).join(""));

			const manager = await SessionManager.open(sessionFile, dir.path(), undefined, { suppressBreadcrumb: true });
			try {
				if (addedLater) {
					await fs.appendFile(sessionFile, `${compactionText}\n`);
					manager.appendMessage({ role: "user", content: "next", timestamp: 20 });
					manager.flushSync();
				}
				expect(manager.getEntry("compaction")).not.toHaveProperty("resume");
				await manager.patchEntries([{ entryId: "compaction", entry: { preserveData: {} } }]);
				const after = await storedLine(sessionFile, "compaction");
				expect({ records: after.records, lineUnderCap: after.lineBytes < TRANSCRIPT_READ_CAP }).toEqual({
					records: 0,
					lineUnderCap: true,
				});
				const fetched = await fetchAsCollabGuest(manager);
				expect(fetched.error).toBeUndefined();
				expect(fetched.text === (await Bun.file(sessionFile).text())).toBe(true);
			} finally {
				await manager.close();
			}
		}, 60_000);
	}

	// If this regresses, every patch of a large but fetchable line rewrites the whole session file.
	it("appends a record when the patched line is under the cap", async () => {
		const written = await sessionWithToolResult(9);
		const before = await storedLine(written.sessionFile, written.toolResultId);
		expect(before.lineBytes).toBeGreaterThan(TRANSCRIPT_READ_CAP - 256 * 1024);
		expect(before.lineBytes).toBeLessThan(TRANSCRIPT_READ_CAP);
		try {
			await written.manager.patchEntries([{ entryId: written.toolResultId, message: { content: PLACEHOLDER } }]);
			expect(await storedLine(written.sessionFile, written.toolResultId)).toEqual({
				lineBytes: before.lineBytes,
				records: 1,
			});
			const live = written.manager.getEntry(written.toolResultId);
			if (live?.type !== "message") throw new Error("Expected the live tool result");
			const fetched = await fetchAsCollabGuest(written.manager);
			expect({
				error: fetched.error,
				toolResult: fetchedMessage(fetched.text, written.toolResultId),
			}).toEqual({ error: undefined, toolResult: structuredClone(live.message) });
		} finally {
			await written.manager.close();
		}
	}, 60_000);
});
