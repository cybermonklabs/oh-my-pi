/**
 * A collab guest fetches a session file in replies of at most `TRANSCRIPT_READ_CAP` bytes, each cut after its last
 * line break, so it never reads a line of the cap or more. `SessionManager.patchEntries` appends an `entry_patch`
 * record for an ordinary line, which leaves that line as first written; for a line of the cap or more it rewrites
 * the file instead, so the patched line is written shortened, both in the session that wrote the line and in one
 * that resumed the file.
 */
import { afterEach, describe, expect, it } from "bun:test";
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
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseJsonlLenient, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { makeHostContext } from "../collab/helpers/throttled-host";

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
