/**
 * What a session takes over from the rich text on its branch ({@link branchReferences}): the saved secrets its user's
 * requests and skill prompts reference, in the order first referenced, and the highest wire ids its messages bind,
 * from both sides of a compaction's cut and from no other branch. Each message's rich text is read once for both.
 */
import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import { branchReferences } from "@oh-my-pi/pi-coding-agent/atoms/branch-references";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import type { RichTextPart } from "@oh-my-pi/pi-wire";

const NOW = 1_800_000_000_000;

function say(session: SessionManager, ...richText: RichTextPart[]): string {
	return session.appendMessage({ role: "user", content: "a request", richText, timestamp: NOW });
}

/** A user request whose rich text references the saved secrets `ids`. */
function ask(session: SessionManager, ...ids: string[]): string {
	return say(session, "a request ", ...ids.map(id => ({ type: "secret" as const, id })));
}

/** A skill prompt `attribution` invoked, referencing `skillIds` in its own rich text and `argIds` in its arguments. */
function skill(session: SessionManager, attribution: "user" | "agent", skillIds: string[], argIds: string[]): string {
	return session.appendCustomMessageEntry(
		SKILL_PROMPT_MESSAGE_TYPE,
		"follow the review skill",
		true,
		{
			richText: [{ type: "skill", name: "review" }, ...skillIds.map(id => ({ type: "secret", id }))],
			argsRichText: ["check ", ...argIds.map(id => ({ type: "secret", id }))],
		},
		attribution,
	);
}

describe("the saved secrets a branch references", () => {
	it("are those of user requests and user skill prompts, before a compaction's cut and after it", () => {
		const s = SessionManager.inMemory();
		ask(s, "deploy-token");
		skill(s, "user", ["review-key"], ["args-key", "deploy-token"]);
		// Neither an agent's skill prompt nor a pasted value the session holds only for itself is a saved reference.
		skill(s, "agent", ["agent-key"], ["agent-args-key"]);
		say(s, "pasted ", { type: "secret", id: "paste-1", ephemeral: true, n: 1 });
		say(s, { type: "paste", n: 1, content: ["inner ", { type: "secret", id: "pasted-key" }] });
		const kept = ask(s, "kept-key");
		s.appendCompaction("summary", undefined, kept, 100);
		ask(s, "tail-key", "deploy-token");
		expect(branchReferences(s).secretIds).toEqual([
			"deploy-token",
			"review-key",
			"args-key",
			"pasted-key",
			"kept-key",
			"tail-key",
		]);
	});

	it("follow the branch: a sibling's, before the cut or after it, are not the session's", () => {
		const s = SessionManager.inMemory();
		const root = ask(s, "shared-key");
		ask(s, "left-key");
		expect(branchReferences(s).secretIds).toEqual(["shared-key", "left-key"]);
		s.branch(root);
		ask(s, "taken-key");
		const kept = ask(s);
		const compactionId = s.appendCompaction("summary", undefined, kept, 100);
		ask(s, "abandoned-key");
		s.branch(compactionId);
		ask(s, "current-key");
		expect(branchReferences(s).secretIds).toEqual(["shared-key", "taken-key", "current-key"]);
	});
});

describe("the wire ids a branch binds", () => {
	it("are the highest of each kind, nested pastes included, a paste's own only where it is wrapped", () => {
		const s = SessionManager.inMemory();
		const root = say(s, { type: "image", n: 1, ref: 3 }, { type: "video", n: 2 });
		say(s, { type: "image", n: 1, ref: 40 });
		s.branch(root);
		say(s, { type: "paste", n: 9, content: [{ type: "video", n: 1, ref: 5 }] });
		say(s, { type: "paste", n: 1, ref: 4, wrapped: true, content: [{ type: "image", n: 1, ref: 2 }] });
		expect(branchReferences(s).atomRefs).toEqual({ image: 3, video: 5, attachment: 4 });
	});
});

describe("the walk over a branch", () => {
	it("reads a message's rich text once for both answers, and again only after a change in place", () => {
		const s = SessionManager.inMemory();
		const entry = s.getEntry(say(s, { type: "image", n: 1, ref: 3 }, { type: "secret", id: "deploy-token" }));
		if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected the user's request");
		let richText = entry.message.richText;
		let reads = 0;
		const get = () => {
			reads++;
			return richText;
		};
		Object.defineProperty(entry.message, "richText", { get, enumerable: true, configurable: true });

		expect(branchReferences(s)).toEqual({
			atomRefs: { image: 3, video: 0, attachment: 0 },
			secretIds: ["deploy-token"],
		});
		ask(s, "next-key");
		expect(branchReferences(s).secretIds).toEqual(["deploy-token", "next-key"]);
		expect(reads).toBe(1);

		richText = [{ type: "image", n: 1, ref: 7 }];
		s.notifyBodyMutated();
		expect(branchReferences(s)).toEqual({
			atomRefs: { image: 7, video: 0, attachment: 0 },
			secretIds: ["next-key"],
		});
	});

	it("makes no array for an entry that references nothing", async () => {
		const content = await Bun.file(path.join(import.meta.dir, "../fixtures/large-session.jsonl")).text();
		const loaded = parseSessionEntries(content);
		migrateSessionEntries(loaded);
		const entries = loaded.filter((entry): entry is SessionEntry => entry.type !== "session");
		expect(entries.length).toBeGreaterThanOrEqual(1_000);
		// heapStats counts each cell made since the last collection, garbage too.
		Bun.gc(true);
		const before = heapStats().objectTypeCounts.Array ?? 0;
		const { secretIds } = branchReferences({ getBranchView: () => entries, editRevision: 0 });
		const arrays = (heapStats().objectTypeCounts.Array ?? 0) - before;
		expect(secretIds).toEqual([]);
		expect(arrays, `${arrays} arrays over ${entries.length} entries`).toBeLessThan(entries.length / 10);
	});
});
