import { afterEach, expect, it, vi } from "bun:test";
import { EntryPatchReplay } from "@oh-my-pi/pi-utils/entry-patches";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { repaintPatchedRows } from "../src/lib/entry-patch-rows";
import { decideTranscriptPoll } from "../src/lib/transcript-poll";
import { assistant, contentOf, contentRecord, guestClient, message, userEntry } from "./helpers/Ucollabweb1";

const ERROR = "transcript entry exceeds transcript fetch cap";

afterEach(() => vi.useRealTimers());

it("discards replies to expired transcript requests and surfaces a subsequent terminal error", async () => {
	vi.useFakeTimers();
	const client = guestClient();
	const first = client.fetchTranscript("agent-1", 128);
	vi.advanceTimersByTime(10_000);
	expect(await first).toBeNull();
	const second = client.fetchTranscript("agent-1", 128);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text: "late", newSize: 132 });
	client.applyFrameForTest({ t: "transcript", reqId: 2, text: "", newSize: 128, error: ERROR });
	const terminal = await second;
	expect(terminal).toEqual({ kind: "error", message: ERROR });
	const patches = new EntryPatchReplay<SessionEntry>();
	expect(decideTranscriptPoll(terminal, "partial-line", patches)).toEqual({ action: "stop", message: ERROR });
});

it("returns null if the host ends the session mid-fetch, so polling can retry from the same cursor", async () => {
	const client = guestClient();
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "bye", reason: "host left" });
	const transient = await pending;
	expect(transient).toBeNull();
	const patches = new EntryPatchReplay<SessionEntry>();
	expect(decideTranscriptPoll(transient, "partial-line", patches)).toEqual({ action: "retry" });
});

it("returns rows and advances the cursor, ignoring headers and carrying split JSONL rows", async () => {
	const client = guestClient();
	const first = userEntry("m1", "hi");
	const second = userEntry("m2", "again");
	const split = JSON.stringify(second);
	const carry = split.slice(0, 12);
	const text = `{"type":"session","id":"s1"}\n${JSON.stringify(first)}\n${carry}`;
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text, newSize: text.length });
	const rows = await pending;
	expect(rows).toEqual({ kind: "rows", text, newSize: text.length });
	const patches = new EntryPatchReplay<SessionEntry>();
	const firstPoll = decideTranscriptPoll(rows, "", patches);
	expect(firstPoll).toEqual({ action: "advance", newSize: text.length, carry, fresh: [first], changed: [] });
	if (firstPoll.action !== "advance") throw new Error("expected cursor to advance");
	const nextText = `${split.slice(carry.length)}\n`;
	const newSize = firstPoll.newSize + nextText.length;
	expect(decideTranscriptPoll({ kind: "rows", text: nextText, newSize }, firstPoll.carry, patches)).toEqual({
		action: "advance",
		newSize,
		carry: "",
		fresh: [second],
		changed: [],
	});
});

/** The decision for a reply that brings `lines`. */
function advance(lines: readonly SessionEntry[], patches: EntryPatchReplay<SessionEntry>) {
	const text = lines.map(line => `${JSON.stringify(line)}\n`).join("");
	const decision = decideTranscriptPoll({ kind: "rows", text, newSize: text.length }, "", patches);
	if (decision.action !== "advance") throw new Error("expected the reply to advance");
	return decision;
}

it("applies a record in a later reply to an entry of an earlier one, and never lists the record", () => {
	const patches = new EntryPatchReplay<SessionEntry>();
	const first = advance([userEntry("m1", "heavy tool output")], patches);
	expect(first.fresh.map(contentOf)).toEqual(["heavy tool output"]);
	// Control: the same field written inline in the entry's own line.
	const control = userEntry("m2", "[elided]");
	const second = advance([contentRecord("p1", "m1", "[elided]"), control], patches);
	expect(second.fresh).toEqual([control]);
	expect(second.changed.map(entry => entry.id)).toEqual(["m1"]);
	const rows = [...repaintPatchedRows(first.fresh, second.changed), ...second.fresh];
	expect(rows.map(entry => entry.id)).toEqual(["m1", "m2"]);
	expect(rows.map(contentOf)).toEqual(["[elided]", "[elided]"]);
	// A new object, so the transcript's memoized row paints it again.
	expect(rows[0]).not.toBe(first.fresh[0]);
});

it("holds a record read before its target and applies it when the target arrives", () => {
	const patches = new EntryPatchReplay<SessionEntry>();
	expect(advance([contentRecord("p1", "m1", "[elided]")], patches)).toMatchObject({ fresh: [], changed: [] });
	const second = advance([userEntry("m1", "heavy tool output")], patches);
	expect(second.fresh.map(contentOf)).toEqual(["[elided]"]);
	expect(second.changed).toEqual([]);
});

it("gives a tool result a record changed a new message, so the call's row pairs with the new output", () => {
	const call = message("a1", assistant([{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.txt" } }]));
	const result = message("t1", {
		role: "toolResult",
		toolCallId: "c1",
		toolName: "read",
		content: [{ type: "text", text: "heavy tool output" }],
		isError: false,
		timestamp: 2,
	});
	const patches = new EntryPatchReplay<SessionEntry>();
	const rows = [call, result];
	patches.add(rows);
	const elided = [{ type: "text", text: "[elided]" }];
	const shown = repaintPatchedRows(rows, patches.add([contentRecord("p1", "t1", elided)]));
	const [shownCall, shownResult] = shown;
	expect(contentOf(shownResult)).toEqual(elided);
	// The call's row is memoized on the result's message: only a new one repaints it.
	if (shownResult?.type !== "message" || result.type !== "message") throw new Error("expected the tool result");
	expect(shownResult.message).not.toBe(result.message);
	expect(shownCall).toBe(call);
});
