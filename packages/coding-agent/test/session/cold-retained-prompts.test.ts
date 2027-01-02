/**
 * Beside a snapcompact archive, a context build keeps the prompts the user wrote before the compaction's kept region,
 * read back newest first to the latest reset. In a long session run by agents that span holds thousands of custom
 * messages agents sent; each is cold, its `content` and `details` in the store. The walk takes only the messages that
 * open a user turn, and a cold custom message says from its mark whether it does.
 */
import { describe, expect, it } from "bun:test";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { pendingRetainedPromptsBlock } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BODY = "x".repeat(4096);
/** Custom messages agents sent between the requests: more than the eight records a store keeps parsed. */
const NOTICES = 48;

/**
 * The summarized span of a session: a typed request, then {@link NOTICES} custom messages agents sent with, among
 * them, a user's skill prompt, a collab peer's prompt, and one excluded from context, then the kept entry `kept`.
 * The requests are the entries the walk must read; their number is the reads it may make.
 */
function span(): { entries: SessionEntry[]; requests: number } {
	let parentId: string | null = null;
	const entries: SessionEntry[] = [];
	const add = (id: string, body: object) => {
		entries.push({ id, parentId, timestamp: TIMESTAMP, ...body } as SessionEntry);
		parentId = id;
	};
	const custom = (id: string, customType: string, attribution: "user" | "agent", content: string, extra = {}) =>
		add(id, {
			type: "custom_message",
			customType,
			content,
			display: true,
			details: { from: "peer", fromParent: true },
			attribution,
			...extra,
		});
	add("u1", {
		type: "message",
		message: {
			role: "user",
			content: [{ type: "text", text: `first request ${BODY}` }],
			attribution: "user",
			timestamp: 1,
		},
	});
	for (let n = 1; n <= NOTICES; n++) {
		custom(`m${n}`, n % 2 === 0 ? "irc:incoming" : "async-notify", "agent", `notice ${n} ${BODY}`);
		if (n === 12) custom("skill", SKILL_PROMPT_MESSAGE_TYPE, "user", `skill request ${BODY}`);
		if (n === 24) custom("collab", COLLAB_PROMPT_MESSAGE_TYPE, "user", `collab request ${BODY}`);
		if (n === 36) {
			custom("hidden", COLLAB_PROMPT_MESSAGE_TYPE, "user", `hidden request ${BODY}`, { excludeFromContext: true });
		}
	}
	add("kept", {
		type: "message",
		message: { role: "user", content: [{ type: "text", text: "kept request" }], attribution: "user", timestamp: 2 },
	});
	return { entries, requests: 4 };
}

describe("the retained-prompt walk reads no record of a cold custom message agents sent", () => {
	it("keeps the same prompts from cold entries, reading back only the requests", () => {
		using dir = TempDir.createSync("@omp-cold-retained-prompts-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const whole = span().entries;
			const { entries: cold, requests } = span();
			for (const entry of cold.slice(0, -1)) {
				expect(
					convertToColdEntry(entry, () => store, { imagesExternalized: true }),
					entry.id,
				).toBe(true);
			}
			const expected = pendingRetainedPromptsBlock(whole, "kept");
			expect(expected?.text).toContain("first request");
			expect(expected?.text).toContain("collab request");
			expect(expected?.text).not.toContain("notice");
			expect(expected?.text).not.toContain("hidden request");

			const before = store.materializations;
			expect(pendingRetainedPromptsBlock(cold, "kept")).toEqual(expected);
			expect(store.materializations - before).toBe(requests);
			// The notices are still cold, so the count above could see a read of each.
			expect(cold.filter(entry => entry.id.startsWith("m") && !isColdEntry(entry))).toEqual([]);
		} finally {
			store.close();
		}
	});
});
