import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getFileOffset, initDb, setFileOffset } from "@oh-my-pi/omp-stats/db";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-reply-links-");

const timestamp = "2026-11-10T12:00:00.000Z";

const entry = (type: string, id: string, parentId: string | null, fields: Record<string, unknown>) => ({
	type,
	id,
	parentId,
	timestamp,
	...fields,
});
const user = (id: string, parentId: string | null) =>
	entry("message", id, parentId, { message: { role: "user", content: "why is this still broken" } });
const assistant = (id: string, parentId: string, model = "gpt-5.4", provider = "openai") =>
	entry("message", id, parentId, {
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-responses",
			provider,
			model,
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		},
	});
/** The entries the agent writes between a user message and its reply. */
const committedHead = (id: string, parentId: string) =>
	entry("custom", id, parentId, { customType: "committed-head", data: {} });
const notice = (id: string, parentId: string) =>
	entry("custom_message", id, parentId, { customType: "fleet-moment", content: "load is fine", display: false });
/** Entries that start a new request below a user message: an invoked skill and a `/clear`. */
const skill = (id: string, parentId: string) =>
	entry("custom_message", id, parentId, {
		customType: "skill-prompt",
		content: "run the skill",
		display: true,
		attribution: "user",
	});
const reset = (id: string, parentId: string) => entry("reset_boundary", id, parentId, {});
const bash = (id: string, parentId: string) =>
	entry("message", id, parentId, { message: { role: "bashExecution", command: "ls", output: "" } });
const toolResult = (id: string, parentId: string) =>
	entry("message", id, parentId, {
		message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [], isError: false },
	});

/** The marker appended below a discarded turn's parent; retry caps may record the turn's final error here. */
function discard(id: string, parentId: string, discardedEntryId: string, errorMessage?: string): object {
	return entry("branch_summary", id, parentId, {
		fromId: parentId,
		summary: "",
		details: {
			kind: "discarded-entry-branch",
			discardedEntryId,
			...(errorMessage === undefined ? {} : { errorMessage }),
		},
	});
}

const tier = (id: string, parentId: string) => entry("service_tier_change", id, parentId, { serviceTier: null });

function lines(entries: unknown[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

async function writeSession(name: string, entries: unknown[]): Promise<string> {
	const file = path.join(getSessionsDir(), "--tmp--reply-links", `${name}.jsonl`);
	await Bun.write(file, lines(entries));
	return file;
}

/** Read stored rows without opening a writer or running database migrations. */
function selectRows<Row>(sql: string): Row[] {
	const database = new Database(getStatsDbPath(), { readonly: true });
	try {
		return database.query(sql).all() as Row[];
	} finally {
		database.close();
	}
}

function models(table: "user_messages" | "messages" = "user_messages"): Record<string, string | null> {
	const rows = selectRows<{ entry_id: string; model: string | null }>(
		`SELECT entry_id, model FROM ${table} ORDER BY entry_id`,
	);
	return Object.fromEntries(rows.map(row => [row.entry_id, row.model]));
}

function credits(): Record<string, { model: string | null; provider: string | null }> {
	const rows = selectRows<{ entry_id: string; model: string | null; provider: string | null }>(
		"SELECT entry_id, model, provider FROM user_messages ORDER BY entry_id",
	);
	return Object.fromEntries(rows.map(row => [row.entry_id, { model: row.model, provider: row.provider }]));
}

function errors(): Record<string, string | null> {
	const rows = selectRows<{ entry_id: string; error_message: string | null }>(
		"SELECT entry_id, error_message FROM messages ORDER BY entry_id",
	);
	return Object.fromEntries(rows.map(row => [row.entry_id, row.error_message]));
}

/** Preserve the offset while restoring the state shape of a reader that did not retract discarded replies. */
function writeEarlierCursor(file: string, pendingReplies: Record<string, string>): void {
	const stored = getFileOffset(file);
	if (!stored?.parserState) throw new Error(`${file} has no cursor`);
	const state = { ...stored.parserState, pendingReplies };
	delete state.replyLink;
	delete state.replyVersion;
	setFileOffset(file, stored.offset, stored.lastModified, state);
}

describe("user message reply links", () => {
	it("links a reply written behind non-message entries, but not past another branch or request", async () => {
		await writeSession("session", [
			user("u1", null),
			notice("n1", "u1"),
			committedHead("d1", "n1"),
			assistant("a1", "d1"),
			// u2 is abandoned: the next reply continues the branch at a1.
			user("u2", "a1"),
			committedHead("d2", "u2"),
			assistant("a2", "a1"),
			// A message on a sibling branch leaves u3's reply to link.
			user("u3", "a2"),
			bash("b3", "u3"),
			assistant("a3", "u3"),
			// The reply below an invoked skill or a `/clear` answers that request, not u4 or u5.
			user("u4", "a3"),
			skill("s4", "u4"),
			assistant("a4", "s4"),
			user("u5", "a4"),
			reset("r5", "u5"),
			assistant("a5", "r5"),
		]);
		await syncAllSessions({ workers: 1 });

		expect(await models()).toEqual({ u1: "gpt-5.4", u2: null, u3: "gpt-5.4", u4: null, u5: null });
	});

	it("links a reply that a later sync pass reads, also from a cursor written before replies were tracked", async () => {
		const file = await writeSession("session", [user("u1", null), committedHead("d1", "u1")]);
		const legacy = await writeSession("legacy", [user("u2", null)]);
		await syncAllSessions({ workers: 1 });
		expect(await models()).toEqual({ u1: null, u2: null });
		expect(getFileOffset(file)?.parserState?.pendingReplies).toEqual({ u1: "u1", d1: "u1" });
		closeDb();

		const database = new Database(getStatsDbPath());
		database.run(
			"UPDATE file_offsets SET parser_state = json_remove(parser_state, '$.pendingReplies') WHERE session_file = ?",
			[legacy],
		);
		database.close();
		await fs.appendFile(file, lines([assistant("a1", "d1")]));
		await fs.appendFile(legacy, lines([assistant("a2", "u2")]));
		await syncAllSessions({ workers: 1 });

		expect(await models()).toEqual({ u1: "gpt-5.4", u2: "gpt-5.4" });
		expect(getFileOffset(file)?.parserState?.pendingReplies).toEqual({});
	});

	it("re-links stored rows once by re-parsing only the sessions holding unlinked messages", async () => {
		// u3 never gets a reply, so its row stays unlinked after the re-link.
		const unlinked = await writeSession("unlinked", [
			user("u1", null),
			committedHead("d1", "u1"),
			assistant("a1", "d1"),
			user("u3", "a1"),
		]);
		const linked = await writeSession("linked", [user("u2", null), assistant("a2", "u2")]);
		await syncAllSessions({ workers: 1 });
		closeDb();

		// A database written by the parent-only rule: the reply behind the committed head left u1 unlinked.
		const database = new Database(getStatsDbPath());
		database.run("UPDATE user_messages SET model = NULL, provider = NULL WHERE entry_id = 'u1'");
		database.run("DELETE FROM meta WHERE key = 'user_message_links_v2'");
		database.close();

		await initDb();
		expect(getFileOffset(unlinked)).toBeNull();
		expect(getFileOffset(linked)).not.toBeNull();

		await syncAllSessions({ workers: 1 });
		expect(await models()).toEqual({ u1: "gpt-5.4", u2: "gpt-5.4", u3: null });
		closeDb();

		await initDb();
		expect(getFileOffset(unlinked)).not.toBeNull();
	});

	it("credits a prompt to the retry after a discarded reply, keeping the discarded call's request", async () => {
		await writeSession("session", [
			user("u1", null),
			committedHead("d1", "u1"),
			assistant("a1", "d1", "failed-model"),
			discard("m1", "d1", "a1"),
			assistant("a2", "m1", "failed-model"),
			discard("m2", "m1", "a2"),
			tier("t2", "m2"),
			assistant("a3", "t2", "retry-model"),
			// Discarding a later tool turn must leave the original prompt's answer in place.
			user("u2", "a3"),
			assistant("a4", "u2"),
			toolResult("r4", "a4"),
			assistant("a5", "r4", "failed-model"),
			discard("m5", "r4", "a5"),
			assistant("a6", "m5", "retry-model"),
		]);
		await syncAllSessions({ workers: 1 });
		expect(models()).toEqual({ u1: "retry-model", u2: "gpt-5.4" });
		expect(models("messages")).toEqual({
			a1: "failed-model",
			a2: "failed-model",
			a3: "retry-model",
			a4: "gpt-5.4",
			a5: "failed-model",
			a6: "retry-model",
		});
	}, 15_000);

	it("re-links a stored prompt when a later sync pass reads the discard of its reply", async () => {
		const retried = await writeSession("retried", [
			user("u1", null),
			committedHead("d1", "u1"),
			assistant("a1", "d1", "failed-model"),
		]);
		const pending = await writeSession("pending", [user("u2", null), assistant("a2", "u2", "failed-model")]);
		await syncAllSessions({ workers: 1 });
		expect(models()).toEqual({ u1: "failed-model", u2: "failed-model" });
		await fs.appendFile(retried, lines([discard("m1", "d1", "a1"), assistant("a3", "m1", "retry-model")]));
		await fs.appendFile(pending, lines([discard("m2", "u2", "a2")]));
		await syncAllSessions({ workers: 1 });
		expect(models()).toEqual({ u1: "retry-model", u2: null });
		await fs.appendFile(pending, lines([tier("t2", "m2"), assistant("a4", "t2", "retry-model")]));
		await syncAllSessions({ workers: 1 });
		expect(models()).toEqual({ u1: "retry-model", u2: "retry-model" });
		expect(models("messages")).toEqual({
			a1: "failed-model",
			a2: "failed-model",
			a3: "retry-model",
			a4: "retry-model",
		});
	}, 30_000);

	it("retracts a discarded reply when its marker follows the offset of an earlier reader's cursor", async () => {
		const file = await writeSession("session", [
			user("u1", null),
			committedHead("d1", "u1"),
			assistant("a1", "d1", "failed-model"),
		]);
		await syncAllSessions({ workers: 1 });
		expect(models()).toEqual({ u1: "failed-model" });
		expect(getFileOffset(file)?.parserState?.replyLink).toEqual({ reply: "a1", user: "u1" });
		writeEarlierCursor(file, {});
		await fs.appendFile(file, lines([discard("m1", "d1", "a1"), assistant("a2", "m1", "retry-model")]));
		await syncAllSessions({ workers: 1 });
		expect(models()).toEqual({ u1: "retry-model" });
		expect(models("messages")).toEqual({ a1: "failed-model", a2: "retry-model" });
		expect(getFileOffset(file)?.parserState).toMatchObject({
			replyLink: { reply: "a2", user: "u1" },
			replyVersion: 2,
		});
	}, 30_000);

	it("repairs the credit of a discarded reply when an earlier reader's cursor already passed the marker", async () => {
		const failed = { model: "failed-model", provider: "failed-provider" };
		const retry = { model: "retry-model", provider: "retry-provider" };
		const pending = await writeSession("pending", [
			user("u1", null),
			committedHead("d1", "u1"),
			assistant("a1", "d1", failed.model, failed.provider),
			discard("m1", "d1", "a1"),
		]);
		const retried = await writeSession("retried", [
			user("u2", null),
			committedHead("d2", "u2"),
			assistant("a3", "d2", failed.model, failed.provider),
			discard("m3", "d2", "a3"),
		]);
		await syncAllSessions({ workers: 1 });
		const database = await initDb();
		database.run("UPDATE user_messages SET model = ?, provider = ?", [failed.model, failed.provider]);
		// Prefix replay repairs links only, not request rows removed after the earlier sync.
		database.run("DELETE FROM messages");
		for (const file of [pending, retried]) {
			writeEarlierCursor(file, {});
			expect(getFileOffset(file)?.parserState?.offset).toBe((await fs.stat(file)).size);
		}
		await fs.appendFile(retried, lines([assistant("a4", "m3", retry.model, retry.provider)]));
		await syncAllSessions({ workers: 1 });
		expect(credits()).toEqual({ u1: { model: null, provider: null }, u2: retry });
		await fs.appendFile(pending, lines([assistant("a2", "m1", retry.model, retry.provider)]));
		await syncAllSessions({ workers: 1 });
		expect(credits()).toEqual({ u1: retry, u2: retry });
		expect(models("messages")).toEqual({ a2: retry.model, a4: retry.model });
	}, 30_000);

	it("repairs that credit in a reconciliation replay, and keeps the retry's credit in a later replay", async () => {
		const failed = { model: "failed-model", provider: "failed-provider" };
		const retry = { model: "retry-model", provider: "retry-provider" };
		const file = await writeSession("session", [
			user("u1", null),
			committedHead("d1", "u1"),
			assistant("a1", "d1", failed.model, failed.provider),
			discard("m1", "d1", "a1"),
		]);
		await syncAllSessions({ workers: 1 });
		const database = await initDb();
		database.run("UPDATE user_messages SET model = ?, provider = ?", [failed.model, failed.provider]);
		writeEarlierCursor(file, {});
		database.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_reconciliation', 'pending')");
		await syncAllSessions({ workers: 1 });
		expect(credits()).toEqual({ u1: { model: null, provider: null } });
		expect(getFileOffset(file)?.parserState?.replyVersion).toBe(2);
		await fs.appendFile(file, lines([assistant("a2", "m1", retry.model, retry.provider)]));
		await syncAllSessions({ workers: 1 });
		expect(credits()).toEqual({ u1: retry });
		(await initDb()).run("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_reconciliation', 'pending')");
		await syncAllSessions({ workers: 1 });
		expect(credits()).toEqual({ u1: retry });
		expect(models("messages")).toEqual({ a1: failed.model, a2: retry.model });
	}, 30_000);
});

describe("discarded turn errors", () => {
	it("stores the final error that a discard marker records on the request row of the discarded reply", async () => {
		const capped = "Assistant returned empty stop after retry cap";
		await writeSession("whole", [
			user("u1", null),
			assistant("a1", "u1"),
			discard("m1", "u1", "a1"),
			assistant("a2", "m1"),
			discard("m2", "m1", "a2", capped),
		]);
		const tail = await writeSession("tail", [user("u3", null), assistant("a3", "u3")]);
		const earlier = await writeSession("earlier", [
			user("u4", null),
			assistant("a4", "u4"),
			discard("m4", "u4", "a4", capped),
		]);
		await syncAllSessions({ workers: 1 });
		(await initDb()).run("UPDATE messages SET error_message = NULL WHERE entry_id = 'a4'");
		writeEarlierCursor(earlier, {});
		await fs.appendFile(tail, lines([discard("m3", "u3", "a3", capped)]));
		await syncAllSessions({ workers: 1 });
		expect(errors()).toEqual({ a1: null, a2: capped, a3: capped, a4: capped });
	}, 30_000);
});
