/**
 * A shake projection finds the entries its records name, and no others: one new record on a long branch indexed every
 * entry of the branch, which blocked the event loop for the length of that walk.
 */
import { expect, it, spyOn } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { projectShakeBranch, SHAKE_DELTA_TYPE, type ShakeDelta } from "@oh-my-pi/pi-coding-agent/session/shake-delta";

const timestamp = new Date(0).toISOString();
const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function prompt(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: `prompt ${id}`, timestamp: 1 },
	};
}

function result(id: string, parentId: string | null, toolCallId = "call"): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "read",
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text: `result ${id}` }],
		},
	};
}

function reply(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			stopReason: "stop",
			timestamp: 3,
			usage: USAGE,
			content: [{ type: "text", text: `reply ${id}` }],
		},
	};
}

function record(id: string, parentId: string | null, data: ShakeDelta): SessionEntry {
	return { type: "custom", customType: SHAKE_DELTA_TYPE, id, parentId, timestamp, data };
}

function prune(entryId: string, at = 5): ShakeDelta {
	return { at, ops: [{ kind: "prune", entryId, toolCallId: "call", notice: `pruned ${entryId}` }] };
}

const pruned = (entry: SessionEntry | undefined) =>
	entry?.type === "message" && entry.message.role === "toolResult" && entry.message.prunedAt !== undefined;

it("projects a new record on a long branch without an index of every entry", () => {
	const branch: SessionEntry[] = [];
	for (let index = 0; index < 50_000; index++) branch.push(prompt(`e${index}`, index === 0 ? null : `e${index - 1}`));
	branch.push(result("r", "e49999"), record("s", "r", prune("r")));
	const set = spyOn(Map.prototype, "set");
	let projected: SessionEntry[];
	let inserts: number;
	try {
		projected = projectShakeBranch(branch);
	} finally {
		inserts = set.mock.calls.length;
		set.mockRestore();
	}
	expect(pruned(projected.at(-2))).toBe(true);
	expect(inserts).toBeLessThan(50);
});

it("edits only an entry before the record, the last one with its id, and skips a record whose id came before", () => {
	const later = [result("r", null), record("s", "r", prune("r2")), result("r2", "s")];
	const view = projectShakeBranch(later);
	expect(pruned(view[0])).toBe(false);
	expect(view[2]).toBe(later[2]);

	const twice = [result("r", null), result("r", "r"), record("s", "r", prune("r"))];
	const projected = projectShakeBranch(twice);
	expect(projected[0]).toBe(twice[0]);
	expect(pruned(projected[1])).toBe(true);

	const again = [result("r", null), prompt("s", "r"), record("s", "s", prune("r"))];
	expect(projectShakeBranch(again)[0]).toBe(again[0]);
});

it("finds the entry an anchor names", () => {
	const anchor = { entryId: "a", tokensRemoved: 7, contextSnapshot: { promptTokens: 100, nonMessageTokens: 10 } };
	const branch = [reply("a", null), result("r", "a"), record("s", "r", { ...prune("r"), anchor })];
	const view = projectShakeBranch(branch);
	expect(view[0]).toMatchObject({ message: { contextSnapshot: { promptTokens: 100, nonMessageTokens: 10 } } });
	expect(pruned(view[1])).toBe(true);
});
