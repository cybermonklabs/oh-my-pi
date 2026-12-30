/**
 * Design 5 rule 2, the cross-key move, for numbers (design 5.6): base `{pin: V}`, the left journal moves V to another
 * argument, this session removes the argument. A number is a needle when its canonical JSON text (a sign and a decimal
 * point count) has at least 4 characters; booleans and null never are. Strings stay needles when non-empty. The
 * boundary rows pin the minimum, so this file loads at a head that has no number needles.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { canReleaseMergedEntry, mergeValues } from "@oh-my-pi/pi-coding-agent/session/fork-merge";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

const entryFields = { id: "entry", parentId: null, timestamp: "2025-01-01T00:00:00.000Z" };

function assistant(...content: AssistantMessage["content"]): SessionMessageEntry {
	return {
		...entryFields,
		type: "message",
		message: {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		},
	};
}

function call(args: Record<string, unknown>) {
	return { type: "toolCall" as const, id: "call", name: "test-tool", arguments: args };
}

/** Base `{pin: value}`; the left journal sets `left`, this session removes `pin`. */
function moved(value: unknown, left: Record<string, unknown>) {
	const base = assistant(call({ pin: value }));
	return mergeValues(base, assistant(call({ ...left, harmless: "X" })), assistant(call({})));
}

describe("a revoked tool argument moved to another key", () => {
	it("is withheld for a string value moved to another key", () => {
		expect(moved("48213377", { code: "48213377" })).toEqual({ kind: "withheld" });
	});

	it("is withheld for a string value moved into another key's text", () => {
		expect(moved("48213377", { hint: "use 48213377 next time" })).toEqual({ kind: "withheld" });
	});

	it("is withheld for a number value moved to another key", () => {
		expect(moved(48213377, { code: 48213377 })).toEqual({ kind: "withheld" });
	});

	it("is withheld for a number value moved into another key's text", () => {
		// The new text holds the number only, not the removed key's name (a key name is itself a needle).
		expect(moved(48213377, { hint: "use 48213377 next time" })).toEqual({ kind: "withheld" });
	});

	it("control: no move keeps the left journal's other argument", () => {
		expect(moved(48213377, {})).toMatchObject({ kind: "merged" });
	});
});

describe("the number needle's minimum of 4 characters of canonical JSON text", () => {
	for (const value of [0, 1, true]) {
		it(`control: a small shared value (${value}) found under another key is not withheld`, () => {
			const result = moved(value, { other: value });
			expect(result).toMatchObject({ kind: "merged" });
			if (result.kind !== "merged" || result.value.type !== "message" || result.value.message.role !== "assistant")
				throw new Error("UNKNOWN: expected a merged assistant message");
			expect(result.value.message.content).toEqual([call({ other: value, harmless: "X" })]);
		});
	}

	for (const value of [999, -99]) {
		it(`does not withhold ${value}, whose text has 3 characters`, () => {
			expect(moved(value, { other: value })).toMatchObject({ kind: "merged" });
			expect(moved(value, { hint: `see ${value}` })).toMatchObject({ kind: "merged" });
		});
	}

	for (const value of [1000, -999, 12.5]) {
		it(`withholds ${value}, whose text has 4 characters`, () => {
			expect(moved(value, { other: value })).toEqual({ kind: "withheld" });
			expect(moved(value, { hint: `see ${value}` })).toEqual({ kind: "withheld" });
		});
	}
});

describe("release of a withheld entry by a later change", () => {
	// Base `{pin: 48213377}`; both sides replaced it with different numbers, so the entry is withheld.
	const base = assistant(call({ pin: 48213377 }));
	const left = assistant(call({ pin: 11112222 }));
	const right = assistant(call({ pin: 33334444 }));

	it("control: a change that holds none of the disputed values releases", () => {
		expect(mergeValues(base, left, right)).toEqual({ kind: "withheld" });
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: "fresh" })))).toBe(true);
	});

	it("does not release a change that writes a disputed number into text", () => {
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: "was 48213377" })))).toBe(false);
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: "now 11112222" })))).toBe(false);
	});
});
