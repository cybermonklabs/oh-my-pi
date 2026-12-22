/**
 * `core.secret-ids` against the scan `SessionSecrets.load` made of the whole branch ({@link referencedSecretIds}),
 * with saved secret ids on both sides of a compaction's cut: read from the record plus the entries from its cut on,
 * and through a resume that reads the session from its newest compaction on.
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { secretIdsReducer } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { compareRecordReads, readFromRecord, referencedSecretIds } from "./reducer-readers";
import {
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	REOPEN_IDS,
	registerFoldedCards,
	withoutResumeRecords,
} from "./resume-tail-fixture";

const NOW = 1_800_000_000_000;

/** A user request whose rich text references the saved secrets `ids`. */
function ask(session: SessionManager, text: string, ...ids: string[]): string {
	return session.appendMessage({
		role: "user",
		content: text,
		richText: [text, ...ids.map(id => ({ type: "secret" as const, id }))],
		timestamp: NOW,
	});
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

describe("core.secret-ids against the whole-branch scan", () => {
	it("reads every id a user request or a user skill prompt references before the cut from the record", () => {
		const s = SessionManager.inMemory();
		ask(s, "deploy with", "deploy-token");
		skill(s, "user", ["review-key"], ["args-key", "deploy-token"]);
		// Neither an agent's skill prompt nor a pasted value the session holds only for itself is a saved reference.
		skill(s, "agent", ["agent-key"], ["agent-args-key"]);
		s.appendMessage({
			role: "user",
			content: "pasted",
			richText: ["pasted ", { type: "secret", id: "paste-1", ephemeral: true, n: 1 }],
			timestamp: NOW,
		});
		const kept = ask(s, "kept request", "kept-key");
		const compactionId = s.appendCompaction("summary", undefined, kept, 100);
		ask(s, "after the cut", "tail-key", "deploy-token");
		const expected = referencedSecretIds(s.getBranch());
		expect(expected).toEqual(["deploy-token", "review-key", "args-key", "kept-key", "tail-key"]);
		expect(readFromRecord(s, compactionId, secretIdsReducer, undefined)).toEqual(expected);
		compareRecordReads(s, compactionId, "secret ids before and after the cut");
	});

	it("keeps the ids before both cuts in a record built on the previous one", () => {
		const s = SessionManager.inMemory();
		ask(s, "first", "first-key");
		const firstKept = ask(s, "first kept");
		const first = s.appendCompaction("summary one", undefined, firstKept, 100);
		skill(s, "user", [], ["second-key"]);
		const secondKept = ask(s, "second kept", "third-key");
		const second = s.appendCompaction("summary two", undefined, secondKept, 100);
		const expected = referencedSecretIds(s.getBranch());
		expect(expected).toEqual(["first-key", "second-key", "third-key"]);
		expect(readFromRecord(s, second, secretIdsReducer, undefined)).toEqual(expected);
		compareRecordReads(s, first, "secret ids at the first record");
		compareRecordReads(s, second, "secret ids at the record built on the first");
	});

	it("follows the branch: a sibling's ids, before the cut or after it, are not the session's", () => {
		const s = SessionManager.inMemory();
		const root = ask(s, "first", "shared-key");
		ask(s, "left before the cut", "left-key");
		s.branch(root);
		ask(s, "taken", "taken-key");
		const kept = ask(s, "kept request");
		const compactionId = s.appendCompaction("summary", undefined, kept, 100);
		ask(s, "abandoned after the cut", "abandoned-key");
		s.branch(compactionId);
		ask(s, "current", "current-key");
		const expected = referencedSecretIds(s.getBranch());
		expect(expected).toEqual(["shared-key", "taken-key", "current-key"]);
		expect(readFromRecord(s, compactionId, secretIdsReducer, undefined)).toEqual(expected);
		compareRecordReads(s, compactionId, "secret ids across branches");
	});

	it("gives a resume read from the newest compaction on the ids of a full open, without loading older entries", async () => {
		using dir = TempDir.createSync("@omp-resume-secret-ids-");
		registerFoldedCards();
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const writer = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		ask(writer, "deploy with", "deploy-token");
		skill(writer, "user", ["review-key"], ["args-key"]);
		const kept = writer.appendMessage({ role: "user", content: "the first kept secret request", timestamp: NOW });
		writer.appendCompaction("secret ids", undefined, kept, 1000);
		ask(writer, "after the cut", "tail-key");
		const expected = referencedSecretIds(writer.getBranch());
		expect(expected).toEqual(["deploy-token", "review-key", "args-key", "tail-key"]);
		await writer.close();
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(fixture.file, full ? withoutResumeRecords(bytes) : bytes);
			const reset = deterministic(REOPEN_IDS);
			const fences = SessionManager.historyFenceHits.total;
			// The vault stays closed: the open reads the ids whether or not saved secrets are on.
			const opened = await openAgentSession(fixture.file, dir.path(), storage, {
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"secrets.enabled": "off",
				}),
			});
			try {
				expect(opened.path).toBe(full ? "full" : "partial");
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				expect(SessionManager.historyFenceHits.total - fences).toBe(0);
				expect(opened.manager.readReducer(secretIdsReducer)).toEqual(expected);
			} finally {
				await opened.close();
				reset();
			}
		}
	}, 120_000);
});
