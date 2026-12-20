import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "../../../src/session/session-entries";
import { assistantMessage } from "../../hindsight-retain-harness";
import { ReplayPositionOracle } from "./position-oracle";

const codes = (text: string): number[] => text.split("").map(unit => unit.charCodeAt(0));
const message = (id: string, role: "user" | "assistant", text: string): SessionEntry => ({
	type: "message",
	id,
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	message:
		role === "user" ? { role, content: text, timestamp: 0 } : assistantMessage([{ type: "text", text }], "stop"),
});
const record = (id: string, named: string, scope = "scope", pending = false): SessionEntry => ({
	type: "custom",
	id,
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	customType: pending ? "hindsight_append_pending" : "hindsight_append",
	data: pending
		? {
				version: 1,
				scopeCodes: codes(scope),
				lastEntryCodes: codes(named),
				documentCodes: codes("document"),
				operationCodes: codes(id),
				replace: false,
				parts: [],
				sourceTime: 0,
				sessionIdCodes: [],
				metadata: {},
				entities: [],
			}
		: {
				version: 1,
				scopeCodes: codes(scope),
				lastEntryCodes: codes(named),
				documentCodes: codes("document"),
				lastOperationCodes: codes(id),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
			},
});
function oracle(...entries: SessionEntry[]): ReplayPositionOracle {
	const result = new ReplayPositionOracle();
	entries.forEach((entry, index) =>
		result.step(entry, { id: entry.id, index, start: index * 100, bytes: 100, digest: "0".repeat(64) }),
	);
	return result;
}

describe("ReplayPositionOracle event-time ownership", () => {
	test.each([
		["newest user or assistant", [message("old", "user", "!"), message("latest", "assistant", "...")], "latest"],
		["newest substantive user", [message("user", "user", "漢"), message("later", "user", "...")], "user"],
		[
			"newest substantive assistant",
			[message("assistant", "assistant", "2"), message("later", "assistant", "...")],
			"assistant",
		],
	] as const)("holds the %s role", (_name, entries, named) => {
		const result = oracle(...entries, record("marker", named));
		expect(result.snapshot("scope").position).toMatchObject({ kind: "entry", id: named });
	});

	test("thinking, tools and custom messages do not replace substantive or newest UA roles", () => {
		const toolOnly = message("tool-only", "assistant", "");
		if (toolOnly.type === "message" && toolOnly.message.role === "assistant") {
			toolOnly.message.content = [
				{ type: "thinking", thinking: "letters" },
				{ type: "toolCall", id: "call", name: "read", arguments: {} },
			];
		}
		const custom: SessionEntry = {
			type: "custom_message",
			id: "custom",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			customType: "card",
			content: "letters",
			display: true,
		};
		const toolResult: SessionEntry = {
			type: "message",
			id: "result",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "read",
				content: [{ type: "text", text: "letters" }],
				isError: false,
				timestamp: 0,
			},
		};
		const result = oracle(
			message("text", "assistant", "word"),
			toolOnly,
			custom,
			toolResult,
			record("marker", "text"),
			record("newest", "tool-only", "other"),
		);
		expect(result.snapshot("scope").position).toMatchObject({ kind: "entry", id: "text" });
		expect(result.snapshot("other").position).toMatchObject({ kind: "entry", id: "tool-only" });
	});

	test("superseding a same-scope position releases an otherwise unheld endpoint", () => {
		const result = oracle(
			message("old", "user", "old"),
			record("first", "old"),
			message("new", "user", "new"),
			record("second", "new"),
			record("third", "old"),
		);
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "unknown", recordId: "third", namedId: "old", role: "marker" },
			rawPosition: { kind: "entry", id: "old" },
		});
	});

	test("another scope and the independent pending role keep old endpoints alive", () => {
		const result = oracle(
			message("old", "user", "old"),
			record("pending", "old", "scope", true),
			record("other", "old", "other"),
			message("new", "user", "new"),
			record("marker", "new"),
			record("back", "old"),
		);
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "entry", id: "old" },
			pendingId: "pending",
			unfinishedId: null,
		});
	});

	test("an unknown pending endpoint survives a later valid marker", () => {
		const result = oracle(
			message("old", "user", "old"),
			message("new", "user", "new"),
			record("pending", "old", "scope", true),
			record("marker", "new"),
		);
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "unknown", recordId: "pending", namedId: "old", role: "pending" },
			markerId: "marker",
			pendingId: "pending",
			unfinishedId: null,
		});
	});

	test("a later physical entry cannot repair an event-time missing name", () => {
		const result = oracle(record("missing", "future"), message("future", "user", "now present"));
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "unknown", namedId: "future" },
			rawPosition: { kind: "entry", id: "future" },
		});
	});

	test("raw position skips a missing newest marker while held position refuses it", () => {
		const result = oracle(message("user", "user", "word"), record("valid", "user"), record("missing", "absent"));
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "unknown", recordId: "missing" },
			rawPosition: { kind: "entry", id: "user" },
		});
	});

	test("start markers are held but an empty pending name is not", () => {
		expect(oracle(record("start", "")).snapshot("scope").position).toEqual({ kind: "start" });
		expect(oracle(record("pending", "", "scope", true)).snapshot("scope").position).toMatchObject({
			kind: "unknown",
			role: "pending",
		});
		expect(oracle().snapshot("scope").position).toEqual({ kind: "none" });
	});

	test("retain code units override legacy strings and preserve surrogate pairs", () => {
		const marker: SessionEntry = {
			type: "custom",
			id: "marker",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			customType: "hindsight_retain",
			data: {
				version: 1,
				scope: "wrong",
				lastEntryId: "wrong",
				scopeCodes: codes("scope😀"),
				lastEntryCodes: codes("user😀"),
			},
		};
		expect(oracle(message("user😀", "user", "text"), marker).snapshot("scope😀").position).toMatchObject({
			kind: "entry",
			id: "user😀",
		});
	});

	test("scope markers end unfinished records without deleting pending ownership", () => {
		const result = oracle(message("user", "user", "text"), record("pending", "user", "scope", true));
		expect(result.snapshot("scope").unfinishedId).toBe("pending");
		result.step(record("marker", "user"), { id: "marker", index: 2, start: 200, bytes: 100, digest: "0".repeat(64) });
		expect(result.snapshot("scope")).toMatchObject({ pendingId: "pending", unfinishedId: null });
	});

	test("pending supersession releases its former endpoint unless another scope holds it", () => {
		const result = oracle(
			message("old", "user", "old"),
			record("first", "old", "scope", true),
			message("new", "user", "new"),
			record("second", "new", "scope", true),
			record("third", "old", "scope", true),
		);
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "unknown", role: "pending", recordId: "third" },
			latestRecord: { id: "third", held: false },
			newestCountedPendingId: "third",
			unfinishedId: "third",
		});
	});

	test("a cross-scope marker holds an endpoint without a same-scope pending role", () => {
		const result = oracle(
			message("old", "assistant", "old"),
			record("other", "old", "other"),
			message("new", "assistant", "new"),
			record("own", "old"),
		);
		expect(result.snapshot("scope").position).toMatchObject({ kind: "entry", id: "old" });
	});

	test("an unknown marker is not healed by a held newer pending record", () => {
		const result = oracle(
			message("old", "user", "old"),
			message("new", "user", "new"),
			record("marker", "old"),
			record("pending", "new", "scope", true),
		);
		expect(result.snapshot("scope")).toMatchObject({
			position: { kind: "unknown", role: "marker" },
			latestRecord: { id: "pending", role: "pending", held: true },
			markerUnknown: true,
			pendingUnknown: false,
		});
	});

	test("retain pending records count independently of append pending records", () => {
		const pending: SessionEntry = {
			type: "custom",
			customType: "hindsight_retain_pending",
			id: "retain-pending",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			data: {
				version: 1,
				scopeCodes: codes("scope"),
				firstEntryCodes: codes("user"),
				lastEntryCodes: codes("user"),
				transcriptParts: [],
				sourceTime: 0,
				documentTime: 0,
				sessionIdCodes: [],
			},
		};
		const result = oracle(message("user", "user", "text"), pending);
		expect(result.snapshot("scope")).toMatchObject({
			pendingId: "retain-pending",
			unfinishedId: "retain-pending",
			latestRecord: { held: true, role: "pending" },
		});
	});
});
