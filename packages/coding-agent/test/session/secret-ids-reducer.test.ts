/**
 * `core.secret-ids` against the scan `SessionSecrets.load` made of the whole branch ({@link referencedSecretIds}),
 * with saved secret ids on both sides of a compaction's cut: read from the record plus the entries from its cut on,
 * and through a resume that reads the session from its newest compaction on; and its step over a long session.
 */
import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { secretIdsReducer } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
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

const ON_PATH = { onPath: true };

/** The 1,019 entries of a long recorded session, none of which references a saved secret. */
async function largeSessionEntries(): Promise<SessionEntry[]> {
	const content = await Bun.file(path.join(import.meta.dir, "../fixtures/large-session.jsonl")).text();
	const entries = parseSessionEntries(content);
	migrateSessionEntries(entries);
	return entries.filter((entry): entry is SessionEntry => entry.type !== "session");
}

/** The array cells made while `run` runs: heapStats counts each cell made since the last collection, garbage too. */
function arraysMadeBy(run: () => void): number {
	Bun.gc(true);
	const before = heapStats().objectTypeCounts.Array ?? 0;
	run();
	return (heapStats().objectTypeCounts.Array ?? 0) - before;
}

/** `entries` with user requests and skill prompts spread through them, some referencing saved secrets. */
function withSecretReferences(entries: readonly SessionEntry[]): SessionEntry[] {
	const base = (n: number) => ({
		id: `secret-reference-${n}`,
		parentId: null,
		timestamp: new Date(NOW).toISOString(),
	});
	const references: SessionEntry[] = [
		{
			...base(0),
			type: "message",
			message: {
				role: "user",
				content: "deploy",
				richText: ["deploy ", { type: "secret", id: "deploy-token" }],
				timestamp: NOW,
			},
		},
		{
			...base(1),
			type: "message",
			message: {
				role: "user",
				content: "pasted",
				richText: [
					{ type: "paste", n: 1, content: ["inner ", { type: "secret", id: "pasted-key" }] },
					{ type: "secret", id: "paste-1", ephemeral: true, n: 1 },
				],
				timestamp: NOW,
			},
		},
		{ ...base(2), type: "message", message: { role: "user", content: "plain", richText: ["plain"], timestamp: NOW } },
		{
			...base(3),
			type: "custom_message",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "follow the review skill",
			display: true,
			details: {
				richText: [
					{ type: "skill", name: "review" },
					{ type: "secret", id: "review-key" },
				],
				argsRichText: ["check ", { type: "secret", id: "args-key" }, { type: "secret", id: "deploy-token" }],
			},
			attribution: "user",
		},
		{
			...base(4),
			type: "custom_message",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "follow the review skill",
			display: true,
			details: {
				richText: [
					{ type: "skill", name: "review" },
					{ type: "secret", id: "agent-key" },
				],
			},
			attribution: "agent",
		},
		{
			...base(5),
			type: "message",
			message: {
				role: "user",
				content: "again",
				richText: [
					{ type: "secret", id: "deploy-token" },
					{ type: "secret", id: "tail-key" },
				],
				timestamp: NOW,
			},
		},
	];
	const mixed = [...entries];
	for (let n = references.length - 1; n >= 0; n--) {
		mixed.splice(Math.floor(((n + 1) * entries.length) / (references.length + 1)), 0, references[n]!);
	}
	return mixed;
}

describe("core.secret-ids over a long session", () => {
	it("steps every entry that references no saved secret without making an array", async () => {
		const entries = await largeSessionEntries();
		expect(entries.length).toBeGreaterThanOrEqual(1_000);
		const state = secretIdsReducer.init();
		const arrays = arraysMadeBy(() => {
			for (const entry of entries) secretIdsReducer.step(state, entry, ON_PATH);
		});
		expect(state.ids).toEqual([]);
		expect(arrays, `${arrays} arrays over ${entries.length} entries`).toBeLessThan(entries.length / 10);
	});

	it("folds the ids the whole-branch scan reads from user requests and skill prompts among its entries", async () => {
		const entries = withSecretReferences(await largeSessionEntries());
		const state = secretIdsReducer.init();
		for (const entry of entries) secretIdsReducer.step(state, entry, ON_PATH);
		const expected = referencedSecretIds(entries);
		expect(expected).toEqual(["deploy-token", "pasted-key", "review-key", "args-key", "tail-key"]);
		expect(state.ids).toEqual(expected);
		expect(secretIdsReducer.read(state, NOW, undefined)).toEqual(expected);
	});
});
