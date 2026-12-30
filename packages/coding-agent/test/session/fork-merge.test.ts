import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ForkBaseStore } from "@oh-my-pi/pi-coding-agent/session/fork-base-store";
import {
	canReleaseMergedEntry,
	effectiveValues,
	fingerprint,
	mergeValues,
	mergeWithoutBase,
} from "@oh-my-pi/pi-coding-agent/session/fork-merge";
import type {
	CompactionEntry,
	CustomEntry,
	CustomMessageEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";

const entryFields = { id: "entry", parentId: null, timestamp: "2025-01-01T00:00:00.000Z" };
const withheld = { kind: "withheld" as const };

function note(content: CustomMessageEntry["content"], fields?: Partial<CustomMessageEntry>): CustomMessageEntry {
	return { ...entryFields, type: "custom_message", customType: "test-note", display: true, content, ...fields };
}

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

function text(value: string) {
	return { type: "text" as const, text: value };
}

function image(data: string, mimeType = "image/png") {
	return { type: "image" as const, data, mimeType };
}

function blocks(...values: string[]): CustomMessageEntry {
	return note(values.map(text));
}

function compaction(preserveData: Record<string, unknown>): CompactionEntry {
	return {
		...entryFields,
		type: "compaction",
		summary: "Summary",
		firstKeptEntryId: "kept",
		tokensBefore: 1,
		preserveData,
	};
}

function record(id: string, customType: string, data: unknown): CustomEntry {
	return { ...entryFields, type: "custom", id, customType, data };
}

function merged(value: SessionEntry, noticed = false) {
	return { kind: "merged" as const, value, noticed };
}

describe("fork-merge whole values", () => {
	it("uses canonical JSON order and the first 16 bytes of SHA-256 for a fingerprint", () => {
		const canonical = '{"a":[{"10":1,"2":2},3],"z":0}';
		const digest = new Bun.CryptoHasher("sha256").update(canonical).digest("hex").slice(0, 32);
		expect(fingerprint({ z: 0, a: [{ "2": 2, "10": 1 }, 3] })).toBe(digest);
		expect(fingerprint({ a: [3, { "10": 1, "2": 2 }], z: 0 })).not.toBe(digest);
	});

	it("addresses a JSON value deeper than the native call stack", () => {
		const depth = 60_000;
		const serialized = `${'{"a":'.repeat(depth)}null${"}".repeat(depth)}`;
		const digest = new Bun.CryptoHasher("sha256").update(serialized).digest("hex").slice(0, 32);
		expect(fingerprint(JSON.parse(serialized))).toBe(digest);
	});

	it.each(["Q7Z-edited-by-first-writer", "Q7Z edited by first writer"])(
		"keeps a revocation when the concurrent text %s still contains the whole base",
		left => expect(mergeValues(note("Q7Z"), note(left), note("Public"))).toEqual(merged(note("Public"), true)),
	);

	it.each([
		["duplicate occurrences", "Q7Z Q7Z", "Q7Z_Q7Z", "Q7Z"],
		["a moved secret inside one string", "Q7Z Public", "Public Q7Z", "Public"],
		["two within-token deletions", "AB Public", "B Public", "A Public"],
		["two additions at the same leaf", "Shared", "Shared alpha", "Shared beta"],
	] as const)("withholds %s without splicing a replacement", (_case, base, left, right) => {
		expect(mergeValues(note(base), note(left), note(right))).toEqual(withheld);
	});

	it("takes independent block redactions", () => {
		expect(
			mergeValues(
				blocks("First secret", "Public", "Last secret"),
				blocks("Public", "Last secret"),
				blocks("First secret", "Public"),
			),
		).toEqual(merged(blocks("Public")));
	});

	it("places an edited block at the other side's moved position", () => {
		expect(mergeValues(blocks("A", "B", "C"), blocks("C", "A", "B"), blocks("A", "B", "C revised"))).toEqual(
			merged(blocks("C revised", "A", "B")),
		);
	});

	it("keeps a moved block deleted when the other side removed it", () => {
		expect(mergeValues(blocks("A", "B", "C"), blocks("C", "A", "B"), blocks("A", "B"))).toEqual(
			merged(blocks("A", "B")),
		);
	});

	it("uses the left position when both sides move the same block", () => {
		expect(mergeValues(blocks("A", "B", "C", "D"), blocks("C", "A", "B", "D"), blocks("A", "B", "D", "C"))).toEqual(
			merged(blocks("C", "A", "B", "D")),
		);
	});

	it("orders independent insertions in the same gap left first", () => {
		expect(mergeValues(blocks("A", "B"), blocks("A", "Left", "B"), blocks("A", "Right", "B"))).toEqual(
			merged(blocks("A", "Left", "Right", "B")),
		);
	});

	it("keeps a shared insertion once while merging another change in the entry", () => {
		const base = blocks("A", "B");
		const left = blocks("A", "Shared", "B");
		const right = { ...left, attribution: "user" as const };
		expect(mergeValues(base, left, right)).toEqual(merged(right));
	});

	it("drops a duplicate insertion when the other side deleted the original block", () => {
		expect(mergeValues(blocks("X", "A", "B"), blocks("X", "A", "B", "X"), blocks("A", "B"))).toEqual(
			merged(blocks("A", "B")),
		);
	});

	it("keeps a deletion against a replacement within an aligned block", () => {
		expect(mergeValues(blocks("Original", "Anchor"), blocks("New", "Anchor"), blocks("Anchor"))).toEqual(
			merged(blocks("Anchor"), true),
		);
	});

	it("pairs a moved and edited tool call by id before matching positions", () => {
		const unchanged = call({ note: "Secret" });
		const revised = call({ note: "Secret", extra: "Extra" });
		const revoked = call({ note: "Public" });
		const prefix = text("Prefix");
		const anchor = text("Anchor");
		expect(
			mergeValues(
				assistant(prefix, anchor, unchanged),
				assistant(revised, prefix, anchor),
				assistant(prefix, anchor, revoked),
			),
		).toEqual(merged(assistant(call({ note: "Public", extra: "Extra" }), prefix, anchor)));
	});

	it("withholds a block changed and moved without identity when it carries a whole disputed leaf", () => {
		const original = note([text("Q7Z"), text("A"), text("B")]);
		const left = note([text("A"), text("B"), text("Q7Z edited")]);
		const right = note([text("A"), text("B")]);
		expect(mergeValues(original, left, right)).toEqual(withheld);
	});

	it.each([
		["a whole base string moved into another field", { hint: "Q7Z", harmless: "X" }],
		["a whole base string moved into an object key", { Q7Z: true, harmless: "X" }],
	] as const)("withholds %s", (_case, left) => {
		expect(mergeValues(assistant(call({ note: "Q7Z" })), assistant(call(left)), assistant(call({})))).toEqual(
			withheld,
		);
	});

	it("counts a removed content key as a base needle", () => {
		const base = assistant(call({ Q7Z: true }));
		const left = assistant(call({ Q7Z: true, hint: "prefix Q7Z suffix" }));
		expect(mergeValues(base, left, assistant(call({})))).toEqual(withheld);
	});

	it("keeps an independent argument when another argument is removed", () => {
		const left = assistant(call({ harmless: "X" }));
		expect(mergeValues(assistant(call({ note: "Q7Z" })), left, assistant(call({})))).toEqual(merged(left));
	});

	it("allows a partial copy across fields at the stated whole-needle boundary", () => {
		const left = assistant(call({ hint: "Q7Z" }));
		expect(mergeValues(assistant(call({ token: "Q7Z-ABC" })), left, assistant(call({})))).toEqual(merged(left));
	});

	it("keeps untouched occurrences when only independent values change", () => {
		const base = assistant(call({ note: "Q7Z", earlier: "Q7Z" }));
		const left = assistant(call({ note: "Public", earlier: "Q7Z" }));
		const right = assistant(call({ note: "Q7Z", earlier: "Q7Z", extra: "Extra" }));
		expect(mergeValues(base, left, right)).toEqual(
			merged(assistant(call({ note: "Public", earlier: "Q7Z", extra: "Extra" }))),
		);
	});

	it("merges a metadata edit that lacks the whole disputed literal", () => {
		expect(mergeValues(note("REVOKED"), note("REVOKED", { details: "R" }), note("Public"))).toEqual(
			merged(note("Public", { details: "R" })),
		);
	});

	it("keeps a revocation and the other side's attribution", () => {
		const base = note("Q7Z", { attribution: "agent" });
		const left = note("Public", { attribution: "agent" });
		const right = note("Q7Z", { attribution: "user" });
		expect(mergeValues(base, left, right)).toEqual(merged(note("Public", { attribution: "user" })));
	});

	it("ignores a whole needle at a position the mask keeps as structure", () => {
		const base = note("Q7Z", { tag: "older" });
		const left = note("Public", { tag: "older" });
		const right = note("Q7Z", { tag: "Q7Z" });
		expect(mergeValues(base, left, right)).toEqual(merged(note("Public", { tag: "Q7Z" })));
	});

	it("uses left for contested structure and retains the accepted entry identity", () => {
		const base = note("Same", { tag: "older", details: { note: "Older" } });
		const left = note("Same", { id: "foreign", parentId: "foreign-parent", tag: "left" });
		const right = note("Same", {
			parentId: "accepted-parent",
			tag: "right",
			details: { note: "Older", hint: "New" },
		});
		expect(mergeValues(base, left, right)).toEqual(
			merged(note("Same", { parentId: "accepted-parent", tag: "left" }), true),
		);
	});

	it("takes removal over an unrelated replacement with a notice", () => {
		const base = assistant(call({ note: "Q7Z" }));
		const left = assistant(call({ note: "Different" }));
		const right = assistant(call({}));
		expect(mergeValues(base, left, right)).toEqual(merged(right, true));
	});

	it("withholds a retirement if the retired entry still contains a literal the other side revoked", () => {
		const retired = record("entry", "retired", { note: "Q7Z" });
		expect(mergeValues(note("Q7Z"), retired, note("Public"))).toEqual(withheld);
		expect(mergeValues(note("Q7Z"), retired, note("Q7Z", { attribution: "user" }))).toEqual(merged(retired));
	});

	it("withholds a retirement against a request retype even if neither removed the body", () => {
		const retired = record("entry", "retired", { note: "Q7Z" });
		expect(mergeValues(note("Q7Z"), retired, assistant(text("Q7Z")))).toEqual(withheld);
	});

	it("withholds a retype to another request type when the other side changed", () => {
		expect(mergeValues(note("Q7Z"), assistant(text("Q7Z")), note("Public"))).toEqual(withheld);
	});

	it("treats competing numeric values in free content as a dispute", () => {
		expect(
			mergeValues(assistant(call({ limit: 1 })), assistant(call({ limit: 2 })), assistant(call({ limit: 3 }))),
		).toEqual(withheld);
	});

	it("takes an unchallenged content edit and compares equal objects regardless of key order", () => {
		const base = note("Q7Z", { details: { a: 1, b: 2 } });
		const reordered = note("Q7Z", { details: { b: 2, a: 1 } });
		const revised = note("Public", { details: { a: 1, b: 2 } });
		expect(mergeValues(base, reordered, revised)).toEqual(merged(revised));
		expect(mergeWithoutBase(base, reordered)).toEqual(merged(reordered));
		expect(mergeWithoutBase(note("AqB"), note("AwB"))).toEqual(withheld);
	});
});

describe("fork-merge atomic replay data", () => {
	it("withholds concurrent changes to an image's bytes and media type", () => {
		const base = note([image("YWJj")]);
		const left = note([image("ZGVm")]);
		const right = note([image("YWJj", "image/jpeg")]);
		expect(mergeValues(base, left, right)).toEqual(withheld);
		expect(mergeValues(base, left, { ...base, attribution: "user" })).toEqual(
			merged({ ...left, attribution: "user" }),
		);
	});

	it("keeps an image with the same blob reference at the moved position with its edited metadata", () => {
		const ref = `blob:sha256:${"a".repeat(64)}`;
		const original = image(ref);
		const revised = { ...original, detail: "high" as const };
		expect(
			mergeValues(
				note([text("A"), text("B"), original]),
				note([original, text("A"), text("B")]),
				note([text("A"), text("B"), revised]),
			),
		).toEqual(merged(note([revised, text("A"), text("B")])));
	});

	it("follows a moved image's bytes after its blob reference was resolved", () => {
		const original = image("YWJj");
		const revised = { ...original, detail: "high" as const };
		expect(
			mergeValues(
				note([text("A"), text("B"), original]),
				note([revised, text("A"), text("B")]),
				note([text("A"), text("B"), original, text("tail")]),
			),
		).toEqual(merged(note([revised, text("tail"), text("A"), text("B")])));
	});

	it("withholds disjoint changes inside opaque Anthropic replay data", () => {
		const make = (opaque: object) => compaction({ anthropicCompaction: { toolChanges: [{ type: "add", opaque }] } });
		expect(
			mergeValues(make({ a: "One", b: "Two" }), make({ a: "Changed", b: "Two" }), make({ a: "One", b: "Updated" })),
		).toEqual(withheld);
	});

	it("withholds disjoint changes inside OpenAI remote compaction replay data", () => {
		const make = (encrypted: string, history: string) =>
			compaction({
				openaiRemoteCompaction: {
					version: "v2",
					compactionItem: { type: "compaction", encrypted_content: encrypted },
					replacementHistory: [{ type: "message", role: "user", content: history }],
				},
			});
		expect(
			mergeValues(make("Encrypted", "Original"), make("New ciphertext", "Original"), make("Encrypted", "Edited")),
		).toEqual(withheld);
	});

	it("withholds an edited reasoning text against a change to its replay signature", () => {
		const make = (thinking: string, encrypted: string) =>
			assistant({
				type: "thinking",
				thinking,
				thinkingSignature: JSON.stringify({ type: "reasoning", encrypted_content: encrypted }),
			});
		expect(
			mergeValues(make("Reasoning", "Encrypted"), make("Public", "Encrypted"), make("Reasoning", "New ciphertext")),
		).toEqual(withheld);
	});
});

describe("automatic release of withheld entries", () => {
	it("requires removal of every disputed base and side literal but permits unrelated shared content", () => {
		const base = note("Q7Z", { details: { disputed: "Second", keep: "Public" } });
		const left = note("Red", { details: { disputed: "Orange", keep: "Public" } });
		const right = note("Blue", { details: { disputed: "Green", keep: "Public" } });
		expect(mergeValues(base, left, right)).toEqual(withheld);
		for (const needle of ["Q7Z", "Red", "Blue", "Second", "Orange", "Green"]) {
			const next = note("Replacement", { details: { [needle]: true, keep: "Public" } });
			expect(canReleaseMergedEntry(base, left, right, next)).toBe(false);
		}
		expect(canReleaseMergedEntry(base, left, right, { ...right, attribution: "user" })).toBe(false);
		expect(canReleaseMergedEntry(base, left, right, note("Replacement", { details: { keep: "Public" } }))).toBe(true);
	});

	it("checks both implicated paths of a cross-key conflict", () => {
		const base = assistant(call({ note: "Q7Z" }));
		const left = assistant(call({ hint: "Q7Z moved" }));
		const right = assistant(call({ note: "Public" }));
		expect(mergeValues(base, left, right)).toEqual(withheld);
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ hint: "Public" })))).toBe(false);
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ hint: "Replacement" })))).toBe(true);
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ note: "Replacement" })))).toBe(true);
	});

	it("keeps an entry withheld if a removed base key was itself the copied content", () => {
		const base = assistant(call({ Q7Z: "" }));
		const left = assistant(call({ Q7Z: "", "prefix Q7Z suffix": "" }));
		const right = assistant(call({}));
		expect(mergeValues(base, left, right)).toEqual(withheld);
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ Q7Z: "Replacement" })))).toBe(false);
		expect(canReleaseMergedEntry(base, left, right, assistant(call({ safe: "Replacement" })))).toBe(true);
	});
});

describe("effective fork values", () => {
	it("applies prunes and patches in journal order while leaving the inputs untouched", () => {
		const target = {
			...entryFields,
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "test-tool",
				content: [text("Original")],
				isError: false,
				timestamp: 2,
			},
		} satisfies SessionMessageEntry;
		const patch = (id: string, replacement: string) =>
			record(id, "entry_patch", {
				patches: [{ entryId: target.id, message: { content: [text(replacement)] } }],
			});
		const prune = record("prune", "tool_result_prune", {
			results: [{ entryId: target.id, notice: "Pruned", prunedAt: 3 }],
		});
		// Design 2: the records apply in journal order. A prune after the patches blanks the patched result; patches
		// after a prune set their fields over the blank, and the last patch wins.
		const entries = [target, patch("first", "First"), patch("second", "Second"), prune];
		const original = structuredClone(entries);
		const effective = effectiveValues(entries);
		expect(JSON.parse(JSON.stringify(effective))).toEqual([
			{ ...target, message: { ...target.message, content: [text("Pruned")], prunedAt: 3 } },
			...original.slice(1),
		]);
		const patchedAfter = [target, prune, patch("first", "First"), patch("second", "Second")];
		const patchedOriginal = structuredClone(patchedAfter);
		expect(JSON.parse(JSON.stringify(effectiveValues(patchedAfter)))).toEqual([
			{ ...target, message: { ...target.message, content: [text("Second")], prunedAt: 3 } },
			...patchedOriginal.slice(1),
		]);
		const pruned = effectiveValues([target, prune])[0];
		expect(JSON.parse(JSON.stringify(pruned))).toEqual({
			...target,
			message: { ...target.message, content: [text("Pruned")], prunedAt: 3 },
		});
		expect(entries).toEqual(original);
		expect(patchedAfter).toEqual(patchedOriginal);
	});
});

describe("fork base store", () => {
	it("keeps shared values until the last debt releases them", () => {
		const store = new ForkBaseStore();
		const shared = note("Shared base");
		const exclusive = note("Exclusive base", { id: "exclusive" });
		const first = store.capture([
			[shared.id, shared],
			[exclusive.id, exclusive],
		]);
		const second = store.capture([[shared.id, shared]]);
		const sharedHash = first.get(shared.id)!;
		const exclusiveHash = first.get(exclusive.id)!;
		expect(second.get(shared.id)).toBe(sharedHash);
		expect(store.read(sharedHash)).toEqual(shared);
		expect(store.read(exclusiveHash)).toEqual(exclusive);

		store.release(first);
		expect(store.read(exclusiveHash)).toBeUndefined();
		expect(store.read(sharedHash)).toEqual(shared);

		store.release(second);
		expect(store.read(sharedHash)).toBeUndefined();
	});

	it("retains only the last value for a duplicate entry id", () => {
		const store = new ForkBaseStore();
		const earlier = note("Earlier base");
		const later = note("Later base");
		const base = store.capture([
			[earlier.id, earlier],
			[later.id, later],
		]);
		const hash = base.get(later.id)!;
		expect(store.read(hash)).toEqual(later);
		expect(store.read(fingerprint(earlier))).toBeUndefined();

		store.release(base);
		expect(store.read(hash)).toBeUndefined();
	});

	it("keeps reference counts independent between a checkpoint and the active store", () => {
		const store = new ForkBaseStore();
		const shared = note("Shared base");
		const exclusive = note("Exclusive base", { id: "exclusive" });
		const first = store.capture([
			[shared.id, shared],
			[exclusive.id, exclusive],
		]);
		const second = store.capture([[shared.id, shared]]);
		const sharedHash = first.get(shared.id)!;
		const exclusiveHash = first.get(exclusive.id)!;
		const checkpoint = store.copy();

		store.release(first);
		expect(checkpoint.read(exclusiveHash)).toEqual(exclusive);
		checkpoint.release(second);
		expect(checkpoint.read(sharedHash)).toEqual(shared);
		checkpoint.release(first);
		expect(checkpoint.read(sharedHash)).toBeUndefined();
		expect(checkpoint.read(exclusiveHash)).toBeUndefined();
		expect(store.read(sharedHash)).toEqual(shared);
		store.release(second);
		expect(store.read(sharedHash)).toBeUndefined();
	});
});
