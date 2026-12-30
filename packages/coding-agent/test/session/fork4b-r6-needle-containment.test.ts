/**
 * One containment rule for revoked values (design 6, rule 5 "Contains" and section 5.6): a string needle of 4 or more
 * characters matches inside strings, keys and the decimal text of numbers; a number needle (decimal text of 4 or more
 * characters) matches inside strings, keys and the text of longer numbers. The cross check (rule 2), the retirement
 * check (rule 5) and the release check (5.4) use it alike, so a revoked value that changes type, or rides inside a
 * longer number, is withheld and never releases a withheld entry. Values of 1 to 3 characters as numbers, booleans and
 * `null` are not needles: the stated limit.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { canReleaseMergedEntry, mergeValues } from "@oh-my-pi/pi-coding-agent/session/fork-merge";
import type { CustomEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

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

function retired(data: unknown): CustomEntry {
	return { ...entryFields, type: "custom", customType: "retired", data } as CustomEntry;
}

describe("a revoked value the other side moves to another key, as another type (rule 2)", () => {
	it("control: a revoked string moved as a string is withheld", () => {
		const base = assistant(call({ pin: "48213377" }));
		expect(mergeValues(base, assistant(call({ code: "48213377", harmless: "X" })), assistant(call({})))).toEqual({
			kind: "withheld",
		});
	});

	it("control: a revoked number moved inside a string is withheld", () => {
		const base = assistant(call({ pin: 48213377 }));
		expect(mergeValues(base, assistant(call({ hint: "use 48213377", harmless: "X" })), assistant(call({})))).toEqual({
			kind: "withheld",
		});
	});

	it("control: no move keeps the other side's unrelated argument", () => {
		const base = assistant(call({ pin: "48213377" }));
		expect(mergeValues(base, assistant(call({ harmless: "X" })), assistant(call({})))).toMatchObject({
			kind: "merged",
		});
	});

	it("a revoked digit string moved as a number is withheld", () => {
		const base = assistant(call({ pin: "48213377" }));
		expect(mergeValues(base, assistant(call({ code: 48213377, harmless: "X" })), assistant(call({})))).toEqual({
			kind: "withheld",
		});
	});

	it("a revoked number moved inside a longer number is withheld", () => {
		const base = assistant(call({ pin: 4821 }));
		expect(mergeValues(base, assistant(call({ incident: 948215, harmless: "X" })), assistant(call({})))).toEqual({
			kind: "withheld",
		});
	});

	for (const value of [0, 1, true]) {
		it(`control: a revoked ${JSON.stringify(value)} moved to another key is not withheld (not a needle)`, () => {
			const base = assistant(call({ flag: value }));
			expect(mergeValues(base, assistant(call({ other: value, harmless: "X" })), assistant(call({})))).toMatchObject(
				{ kind: "merged" },
			);
		});
	}

	it("limit: a revoked 3-digit number moved to another key comes back", () => {
		const base = assistant(call({ cvv: 731 }));
		expect(mergeValues(base, assistant(call({ code: 731, harmless: "X" })), assistant(call({})))).toMatchObject({
			kind: "merged",
		});
	});

	it("limit control: the same 3 digits as a string are withheld", () => {
		const base = assistant(call({ cvv: "731" }));
		expect(mergeValues(base, assistant(call({ code: "731", harmless: "X" })), assistant(call({})))).toEqual({
			kind: "withheld",
		});
	});
});

describe("release of a withheld entry by a later change (5.4)", () => {
	describe("disputed digit strings", () => {
		const base = assistant(call({ pin: "48213377" }));
		const left = assistant(call({ pin: "11112222" }));
		const right = assistant(call({ pin: "33334444" }));

		it("control: the entry is withheld, a fresh value releases it, and the disputed text does not", () => {
			expect(mergeValues(base, left, right)).toEqual({ kind: "withheld" });
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: "fresh" })))).toBe(true);
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: "was 48213377" })))).toBe(false);
		});

		it("a later change that writes the disputed digit string as a number does not release", () => {
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: 48213377 })))).toBe(false);
		});

		it("a later change that writes a side's digit string as a number does not release", () => {
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: 11112222 })))).toBe(false);
		});

		it("control: a later change holding 0, 1 and true releases", () => {
			expect(
				canReleaseMergedEntry(base, left, right, assistant(call({ note: "fresh", count: 1, ok: true, n: 0 }))),
			).toBe(true);
		});
	});

	describe("disputed numbers", () => {
		const base = assistant(call({ pin: 4821 }));
		const left = assistant(call({ pin: 1112 }));
		const right = assistant(call({ pin: 3334 }));

		it("control: the entry is withheld", () => {
			expect(mergeValues(base, left, right)).toEqual({ kind: "withheld" });
		});

		it("a later number that holds the revoked digits does not release", () => {
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ incident: 948215 })))).toBe(false);
		});

		it("a later string that holds the revoked digits does not release", () => {
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ incident: "ticket 948215" })))).toBe(false);
		});

		it("control: a later number without the disputed digits releases", () => {
			expect(canReleaseMergedEntry(base, left, right, assistant(call({ incident: 948315 })))).toBe(true);
		});
	});
});

describe("a retirement that carries a value the other side revoked (rule 5)", () => {
	it("control: a retirement carrying a revoked string under another key is withheld", () => {
		const base = assistant(call({ pin: "48213377" }));
		expect(mergeValues(base, retired({ code: "48213377" }), assistant(call({})))).toEqual({ kind: "withheld" });
	});

	it("control: a retirement carrying a number the other side kept is the retired entry", () => {
		const base = assistant(call({ pin: 48213377 }));
		expect(
			mergeValues(base, retired({ code: 48213377 }), assistant(call({ pin: 48213377, note: "kept" }))),
		).toMatchObject({ kind: "merged", value: { type: "custom" } });
	});

	it("control: a retirement that holds none of the revoked value is the retired entry", () => {
		const base = assistant(call({ pin: 48213377 }));
		expect(mergeValues(base, retired({ code: 11112222 }), assistant(call({})))).toMatchObject({
			kind: "merged",
			value: { type: "custom" },
		});
	});

	it("a retirement carrying a revoked number under another key is withheld", () => {
		const base = assistant(call({ pin: 48213377 }));
		expect(mergeValues(base, retired({ code: 48213377 }), assistant(call({})))).toEqual({ kind: "withheld" });
	});

	it("a retirement carrying a revoked number inside its text is withheld", () => {
		const base = assistant(call({ pin: 48213377 }));
		expect(mergeValues(base, retired({ note: "was 48213377" }), assistant(call({})))).toEqual({ kind: "withheld" });
	});

	it("a retirement carrying a revoked digit string as a number is withheld", () => {
		const base = assistant(call({ pin: "48213377" }));
		expect(mergeValues(base, retired({ code: 48213377 }), assistant(call({})))).toEqual({ kind: "withheld" });
	});
});
