/**
 * The collab guest's main view gets entries one live `entry` frame at a time. When a row arrives with the id of a row
 * already on screen that a record changed, the record names the new row (of the entries that share an id, a record
 * names the last), and the earlier row gets back its own values: the guest paints that earlier row again before it
 * adds the new one, for a `tool_result_prune` and for an `entry_patch` alike.
 */
import { describe, expect, it } from "bun:test";
import type { HostFrame, SessionEntry } from "@oh-my-pi/pi-wire";
import { GuestClient } from "../src/lib/client";
import { COLLAB_PROTO, encodeBase64Url } from "../src/lib/link";

const LINK = `roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`;
const HEADER = { type: "session", id: "s1", timestamp: "2026-06-12T00:00:00Z", cwd: "/work" } as const;

function result(id: string, callId: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-06-12T00:00:01Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 2,
		},
	} as SessionEntry;
}

const records = {
	prune: (entryId: string) =>
		({
			type: "custom",
			customType: "tool_result_prune",
			id: "record",
			parentId: null,
			timestamp: "2026-06-12T00:00:02Z",
			data: { results: [{ entryId, notice: "prune notice", prunedAt: 10 }] },
		}) as unknown as SessionEntry,
	entry_patch: (entryId: string) =>
		({
			type: "custom",
			customType: "entry_patch",
			id: "record",
			parentId: entryId,
			timestamp: "2026-06-12T00:00:03Z",
			data: { patches: [{ entryId, message: { content: [{ type: "text", text: "patched output" }] } }] },
		}) as unknown as SessionEntry,
};
const recordText = { prune: "prune notice", entry_patch: "patched output" };

function shownText(row: SessionEntry): unknown {
	if (row.type !== "message" || row.message.role !== "toolResult") return undefined;
	const first = row.message.content[0];
	return first && first.type === "text" ? first.text : undefined;
}

function liveClient(entries: SessionEntry[]): GuestClient {
	const client = new GuestClient(LINK, "tester");
	client.applyFrameForTest({
		t: "welcome",
		proto: COLLAB_PROTO,
		header: HEADER,
		state: { isStreaming: false, queuedMessageCount: 0, cwd: "/work", participants: [] },
		agents: [],
		entryCount: entries.length,
	} as unknown as HostFrame);
	client.applyFrameForTest({ t: "snapshot-chunk", entries, final: true } as HostFrame);
	return client;
}

describe("GuestClient live entry frames with a repeated id", () => {
	for (const kind of ["prune", "entry_patch"] as const) {
		for (const ids of ["one id", "distinct ids"] as const) {
			it(`a row, a live ${kind}, then a live row (${ids})`, () => {
				const client = liveClient([result("x", "call-1", "first output")]);
				client.applyFrameForTest({ t: "entry", entry: records[kind]("x") } as HostFrame);
				expect(client.getSnapshot().entries.map(shownText)).toEqual([recordText[kind]]);
				const painted = client.getSnapshot().entries[0];
				client.applyFrameForTest({
					t: "entry",
					entry: result(ids === "one id" ? "x" : "y", "call-2", "second output"),
				} as HostFrame);
				const shown = client.getSnapshot().entries;
				if (ids === "one id") {
					// The record names the later row; the earlier row shows its own output again, as a new object.
					expect(shown.map(shownText)).toEqual(["first output", recordText[kind]]);
					expect(shown[0]).not.toBe(painted);
				} else {
					expect(shown.map(shownText)).toEqual([recordText[kind], "second output"]);
					expect(shown[0]).toBe(painted);
				}
			});
		}
	}

	it("control: two rows with one id in the snapshot, then a live prune, which names the later row", () => {
		const client = liveClient([result("x", "call-1", "first output"), result("x", "call-2", "second output")]);
		client.applyFrameForTest({ t: "entry", entry: records.prune("x") } as HostFrame);
		expect(client.getSnapshot().entries.map(shownText)).toEqual(["first output", "prune notice"]);
	});
});
