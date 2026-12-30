/** Stats readers must read entry_patch fields as if they were written inline, and never expose records as entries. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { getRequestDetails, getSessionEntryDetail } from "@oh-my-pi/omp-stats/client/api";
import { closeDb, getFileOffset, getRecentRequests, initDb } from "@oh-my-pi/omp-stats/db";
import {
	getSessionEntry,
	type ParseSessionResult,
	parseAllSessionEntries,
	parseSessionFile,
} from "@oh-my-pi/omp-stats/parser";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import { buildSessionTrace, getTraceEntry } from "@oh-my-pi/omp-stats/trace";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SpotlightSessionBuilder } from "./helpers/spotlight-session";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-entry-patches-");
afterEach(() => {
	vi.restoreAllMocks();
});

const T = Date.parse("2026-11-20T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const PROMPT = `Summarize this log:\n${"a line of a long pasted log\n".repeat(80)}(end of log)`;
const PROMPT_ELIDED = "Summarize this log:\n[shaken ~500 tokens — recover: artifact://7 (region 1)]";
const REPLY = `Here is the file:\n\`\`\`\n${"export const a = 1;\n".repeat(200)}\`\`\``;
const REPLY_ELIDED = "Here is the file:\n[shaken ~800 tokens — recover: artifact://7 (region 2)]";
const OUTPUT = "x".repeat(4000);
const OUTPUT_ELIDED = "[shaken ~1000 tokens — recover: artifact://7 (region 3)]";
const RECOVERY = {
	kind: "auto-retry",
	status: "superseded",
	attempt: 1,
	recovery: "wait",
	note: "Retried after a rate limit",
};
const USAGE = {
	input: 1000,
	output: 200,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1200,
	cost: { input: 0.005, output: 0.005, cacheRead: 0, cacheWrite: 0, total: 0.01 },
};
type Form = "patched" | "inline";
const FORMS: readonly Form[] = ["patched", "inline"];

/** Distinct ids keep the two controls from being counted as fork copies. */
function ids(form: Form) {
	return {
		user: `user-${form}`,
		reply: `reply-${form}`,
		call: `call-${form}`,
		result: `result-${form}`,
		compaction: `compaction-${form}`,
		elide: `elide-${form}`,
		recovery: `recovery-${form}`,
		done: `done-${form}`,
	};
}
function replyContent(form: Form, text: string): Record<string, unknown>[] {
	return [
		{ type: "text", text },
		{ type: "toolCall", id: ids(form).call, name: "write", arguments: { path: "src/a.ts", content: "x" } },
	];
}

/** Patched sessions append records after the compaction; inline sessions write their fields on the targets. */
function sessionLines(form: Form): string[] {
	const id = ids(form);
	const inline = form === "inline";
	const entries: Record<string, unknown>[] = [
		{ type: "session", version: 3, id: `session-${form}`, timestamp: iso(T), cwd: "/repo" },
		{
			type: "message",
			id: id.user,
			parentId: null,
			timestamp: iso(T + 1000),
			message: { role: "user", content: inline ? PROMPT_ELIDED : PROMPT, timestamp: T + 1000 },
		},
		{
			type: "message",
			id: id.reply,
			parentId: id.user,
			timestamp: iso(T + 2000),
			message: {
				role: "assistant",
				content: replyContent(form, inline ? REPLY_ELIDED : REPLY),
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-4-5",
				stopReason: "toolUse",
				timestamp: T + 1500,
				duration: 500,
				usage: USAGE,
				...(inline ? { elidedOutputTokens: 800, retryRecovery: RECOVERY } : {}),
			},
		},
		{
			type: "message",
			id: id.result,
			parentId: id.reply,
			timestamp: iso(T + 3000),
			message: {
				role: "toolResult",
				toolCallId: id.call,
				toolName: "write",
				content: [{ type: "text", text: inline ? OUTPUT_ELIDED : OUTPUT }],
				isError: false,
				timestamp: T + 3000,
				...(inline ? { prunedAt: T + 5000 } : {}),
			},
		},
		{
			type: "compaction",
			id: id.compaction,
			parentId: id.result,
			timestamp: iso(T + 4000),
			summary: "## Goal\nsummarized",
			firstKeptEntryId: id.result,
			tokensBefore: 100_000,
			tokensAfter: inline ? 20_000 : 80_000,
		},
	];
	if (!inline) {
		entries.push(
			{
				type: "custom",
				customType: "entry_patch",
				id: id.elide,
				parentId: id.compaction,
				timestamp: iso(T + 5000),
				data: {
					patches: [
						{ entryId: id.user, message: { content: PROMPT_ELIDED } },
						{
							entryId: id.reply,
							message: { content: replyContent(form, REPLY_ELIDED), elidedOutputTokens: 800 },
						},
						{
							entryId: id.result,
							message: { content: [{ type: "text", text: OUTPUT_ELIDED }], prunedAt: T + 5000 },
						},
					],
				},
			},
			{
				type: "custom",
				customType: "entry_patch",
				id: id.recovery,
				parentId: id.elide,
				timestamp: iso(T + 5500),
				data: {
					patches: [
						{ entryId: id.compaction, entry: { tokensAfter: 20_000 } },
						{ entryId: id.reply, message: { retryRecovery: RECOVERY } },
					],
				},
			},
		);
	}
	entries.push({
		type: "message",
		id: id.done,
		parentId: inline ? id.compaction : id.recovery,
		timestamp: iso(T + 6000),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "Done." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-4-5",
			stopReason: "stop",
			timestamp: T + 6000,
			duration: 500,
			usage: USAGE,
		},
	});
	return entries.map(entry => JSON.stringify(entry));
}
function sessionPath(name: string): string {
	return path.join(getSessionsDir(), "--repo--", `${name}.jsonl`);
}
async function writeSession(form: Form): Promise<string> {
	const file = sessionPath(form);
	await Bun.write(file, `${sessionLines(form).join("\n")}\n`);
	return file;
}
/** Normalize fixture identities without changing the fields under test. */
function sameIds<T>(value: T, form: Form): T {
	return JSON.parse(JSON.stringify(value).replaceAll(`-${form}`, "-x"));
}
function serveApi(): void {
	const api = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) =>
			handleApi(new Request(`http://stats.test${input}`, init)),
		{ preconnect: globalThis.fetch.preconnect },
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(api);
}

const DUPLICATE_ID_FIXTURE = path.join(import.meta.dir, "./fixtures/entry-patch-duplicate-id.json");
const jsonl = (entries: readonly object[]) => `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
async function storedUserChars(file: string): Promise<number | undefined> {
	const db = await initDb();
	return db.query<{ chars: number }, [string]>("SELECT chars FROM user_messages WHERE session_file = ?").get(file)
		?.chars;
}

describe("a session whose passes appended entry_patch records reads as with those fields inline", () => {
	it("parseSessionFile derives its rows from the fields the records set", async () => {
		for (const form of FORMS) {
			const id = ids(form);
			const parsed = await parseSessionFile(await writeSession(form));
			expect({
				form,
				userChars: parsed.userStats.map(row => [row.entryId, row.chars]),
				callResultChars: parsed.toolCalls.map(row => [row.toolCallId, row.resultChars]),
				resultChars: parsed.toolResults.map(row => [row.toolCallId, row.resultChars]),
				requests: parsed.stats.map(row => row.entryId),
			}).toEqual({
				form,
				userChars: [[id.user, PROMPT_ELIDED.length]],
				callResultChars: [[id.call, OUTPUT_ELIDED.length]],
				resultChars: [[id.call, OUTPUT_ELIDED.length]],
				requests: [id.reply, id.done],
			});
		}
	});

	it("a sync that meets a record after it stored its target's rows replaces those rows", async () => {
		const stored = async (file: string) => {
			const db = await initDb();
			const user = db.prepare("SELECT chars FROM user_messages WHERE session_file = ?").get(file) as {
				chars: number;
			} | null;
			const call = db.prepare("SELECT result_chars FROM tool_calls WHERE session_file = ?").get(file) as {
				result_chars: number;
			} | null;
			return { userChars: user?.chars, resultChars: call?.result_chars };
		};
		const lines = sessionLines("patched");
		const firstRecord = lines.findIndex(line => line.includes('"entry_patch"'));
		const file = sessionPath("patched");
		await Bun.write(file, `${lines.slice(0, firstRecord).join("\n")}\n`);
		await syncAllSessions({ workers: 1 });
		expect(await stored(file)).toEqual({ userChars: PROMPT.length, resultChars: OUTPUT.length });
		await fs.appendFile(file, `${lines.slice(firstRecord).join("\n")}\n`);
		await syncAllSessions({ workers: 1 });
		const inline = await writeSession("inline");
		await syncAllSessions({ workers: 1 });
		expect(await stored(file)).toEqual({ userChars: PROMPT_ELIDED.length, resultChars: OUTPUT_ELIDED.length });
		expect(await stored(inline)).toEqual({ userChars: PROMPT_ELIDED.length, resultChars: OUTPUT_ELIDED.length });
	});

	it("a read from a cursor past the entries a tail record names returns the rows and offset of a read of the whole transcript", async () => {
		const lines = sessionLines("patched");
		const firstRecord = lines.findIndex(line => line.includes('"entry_patch"'));
		const file = sessionPath("tail-patched");
		await Bun.write(file, `${lines.slice(0, firstRecord).join("\n")}\n`);
		const { parserState } = await parseSessionFile(file);
		if (!parserState) throw new Error("fixture transcript disappeared");
		await fs.appendFile(file, `${lines.slice(firstRecord).join("\n")}\n`);
		const inline = sessionPath("tail-inline");
		await Bun.write(inline, `${sessionLines("inline").join("\n")}\n`);
		const rows = (parsed: ParseSessionResult, form: Form) =>
			sameIds(
				{
					stats: parsed.stats,
					userStats: parsed.userStats,
					userLinks: parsed.userLinks,
					messageErrors: parsed.messageErrors,
					toolCalls: parsed.toolCalls,
					toolResults: parsed.toolResults,
					toolApprovals: parsed.toolApprovals,
					snapcompactCompactions: parsed.snapcompactCompactions,
					spotlight: parsed.spotlight,
				},
				form,
			);
		const tail = await parseSessionFile(file, parserState.offset, parserState);
		expect({ reset: tail.reset, rows: rows(tail, "patched"), newOffset: tail.newOffset }).toEqual({
			reset: true,
			rows: rows(await parseSessionFile(inline), "inline"),
			newOffset: (await parseSessionFile(file)).newOffset,
		});
	});

	it("a targeted sync that meets a record after it stored its target's rows stores the rows of the transcript with the fields inline", async () => {
		const lines = sessionLines("patched");
		const firstRecord = lines.findIndex(line => line.includes('"entry_patch"'));
		const file = sessionPath("live-patched");
		await Bun.write(file, `${lines.slice(0, firstRecord).join("\n")}\n`);
		const inline = sessionPath("live-inline");
		await Bun.write(inline, `${sessionLines("inline").join("\n")}\n`);
		await syncAllSessions({ workers: 1 });
		await fs.appendFile(file, `${lines.slice(firstRecord).join("\n")}\n`);
		await syncAllSessions({ files: [file], workers: 1 });
		const db = await initDb();
		const stored = async (sessionFile: string, form: Form) =>
			sameIds(
				{
					requests: db
						.prepare("SELECT entry_id FROM messages WHERE session_file = ? ORDER BY entry_id")
						.all(sessionFile),
					prompts: db
						.prepare("SELECT entry_id, chars, model FROM user_messages WHERE session_file = ?")
						.all(sessionFile),
					calls: db
						.prepare("SELECT tool_call_id, result_chars FROM tool_calls WHERE session_file = ?")
						.all(sessionFile),
					cursorAtEnd: getFileOffset(sessionFile)?.offset === (await fs.stat(sessionFile)).size,
				},
				form,
			);
		expect({
			patched: await stored(file, "patched"),
			reconciliation: db.prepare("SELECT value FROM meta WHERE key = 'session_reconciliation'").get(),
		}).toEqual({ patched: await stored(inline, "inline"), reconciliation: null });
	});

	it("a database that stored rows before its records applied derives them again once, for the files modified since records were written", async () => {
		const file = await writeSession("patched");
		const old = await writeSession("inline");
		const beforeRecords = new Date("2026-11-01T00:00:00Z");
		await fs.utimes(old, beforeRecords, beforeRecords);
		await syncAllSessions({ workers: 1 });
		const setChars = (db: Database, sessionFile: string, chars: number) =>
			db.prepare("UPDATE user_messages SET chars = ? WHERE session_file = ?").run(chars, sessionFile);
		const stored = async () => {
			const db = await initDb();
			const charsOf = (sessionFile: string) =>
				db
					.query<{ chars: number }, [string]>("SELECT chars FROM user_messages WHERE session_file = ?")
					.get(sessionFile)?.chars;
			return { patched: charsOf(file), old: charsOf(old) };
		};
		let db = await initDb();
		setChars(db, file, PROMPT.length);
		setChars(db, old, -7);
		db.prepare("DELETE FROM meta WHERE key = 'entry_patch_v1'").run();
		closeDb();
		await syncAllSessions({ workers: 1 });
		expect(await stored()).toEqual({ patched: PROMPT_ELIDED.length, old: -7 });
		db = await initDb();
		setChars(db, file, -7);
		closeDb();
		const later = await syncAllSessions({ workers: 1 });
		expect({ later, stored: await stored() }).toEqual({
			later: { processed: 0, files: 0 },
			stored: { patched: -7, old: -7 },
		});
	});

	it("a record sets its fields on the last of the entries that share its target's id, in one read or two", async () => {
		const prompt = (timestamp: number) => ({
			type: "message",
			id: "dup-user",
			parentId: null,
			timestamp: iso(timestamp),
			message: { role: "user", content: PROMPT, timestamp },
		});
		const lines = [
			{ type: "session", version: 3, id: "dup-session", timestamp: iso(T), cwd: "/repo" },
			prompt(T + 1000),
			prompt(T + 2000),
			{
				type: "custom",
				customType: "entry_patch",
				id: "dup-elide",
				parentId: "dup-user",
				timestamp: iso(T + 3000),
				data: { patches: [{ entryId: "dup-user", message: { content: PROMPT_ELIDED } }] },
			},
		].map(entry => JSON.stringify(entry));
		const userChars = (parsed: ParseSessionResult) => parsed.userStats.map(row => [row.entryId, row.chars]);
		const expected = [
			["dup-user", PROMPT.length],
			["dup-user", PROMPT_ELIDED.length],
		];
		const file = sessionPath("duplicate-id");
		await Bun.write(file, `${lines.join("\n")}\n`);
		expect(userChars(await parseSessionFile(file))).toEqual(expected);
		const first = await getSessionEntry(file, "dup-user");
		expect(first && "message" in first ? first.message : null).toMatchObject({ content: PROMPT });
		await Bun.write(file, `${lines.slice(0, 3).join("\n")}\n`);
		const head = await parseSessionFile(file);
		await fs.appendFile(file, `${lines[3]}\n`);
		const tail = await parseSessionFile(file, head.newOffset, head.parserState);
		expect({ reset: tail.reset, users: userChars(tail) }).toEqual({ reset: true, users: expected });
	});

	it("reads the duplicate-id fixture every reader reads with the record's fields on the later entry", async () => {
		const { lines, reads }: { lines: object[]; reads: string[] } = await Bun.file(DUPLICATE_ID_FIXTURE).json();
		const file = sessionPath("duplicate-id-fixture");
		await Bun.write(file, jsonl(lines));
		const parsed = await parseSessionFile(file);
		expect(parsed.userStats.map(row => [row.entryId, row.chars])).toEqual(reads.map(text => ["u1", text.length]));
	});

	it("a sync that reads a later entry with a patched id stores the entry an earlier sync patched as written", async () => {
		const { lines, reads }: { lines: object[]; reads: string[] } = await Bun.file(DUPLICATE_ID_FIXTURE).json();
		const file = sessionPath("duplicate-id-split");
		await Bun.write(file, jsonl(lines.slice(0, 3)));
		await syncAllSessions({ workers: 1 });
		const afterFirst = await storedUserChars(file);
		await fs.appendFile(file, jsonl(lines.slice(3)));
		await syncAllSessions({ files: [file], workers: 1 });
		const whole = await parseSessionFile(file);
		expect({ afterFirst, stored: await storedUserChars(file), whole: whole.userStats.map(row => row.chars) }).toEqual(
			{
				afterFirst: reads[1]?.length,
				stored: reads[0]?.length,
				whole: reads.map(text => text.length),
			},
		);
	}, 30_000);

	it("a sync that reads a record before its target keeps it, so the sync that reads the target stores the record's fields", async () => {
		const file = sessionPath("early-record");
		const head = jsonl([
			{ type: "session", version: 3, id: "early-session", timestamp: iso(T), cwd: "/repo" },
			{
				type: "custom",
				customType: "entry_patch",
				id: "early-elide",
				parentId: null,
				timestamp: iso(T + 1000),
				data: { patches: [{ entryId: "early-user", message: { content: PROMPT_ELIDED } }] },
			},
		]);
		const target = {
			type: "message",
			id: "early-user",
			parentId: "early-elide",
			timestamp: iso(T + 2000),
			message: { role: "user", content: PROMPT, timestamp: T + 2000 },
		};
		await Bun.write(file, head);
		await syncAllSessions({ workers: 1 });
		await fs.appendFile(file, jsonl([target]));
		await syncAllSessions({ files: [file], workers: 1 });
		const whole = await parseSessionFile(file);
		expect({ stored: await storedUserChars(file), whole: whole.userStats.map(row => row.chars) }).toEqual({
			stored: PROMPT_ELIDED.length,
			whole: [PROMPT_ELIDED.length],
		});
	}, 30_000);

	it("links a prompt to the model of a reply appended after a record, read in one sync or two, as with the record's fields inline", async () => {
		const lines = (sync: string, form: Form): string[] => {
			const id = (name: string) => `${sync}-${name}-${form}`;
			const inline = form === "inline";
			const entries: Record<string, unknown>[] = [
				{ type: "session", version: 3, id: id("session"), timestamp: iso(T), cwd: "/repo" },
				{
					type: "message",
					id: id("user"),
					parentId: null,
					timestamp: iso(T + 1000),
					message: { role: "user", content: inline ? PROMPT_ELIDED : PROMPT, timestamp: T + 1000 },
				},
			];
			if (!inline)
				entries.push({
					type: "custom",
					customType: "entry_patch",
					id: id("elide"),
					parentId: id("user"),
					timestamp: iso(T + 1500),
					data: { patches: [{ entryId: id("user"), message: { content: PROMPT_ELIDED } }] },
				});
			entries.push({
				type: "message",
				id: id("reply"),
				parentId: inline ? id("user") : id("elide"),
				timestamp: iso(T + 2000),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Done." }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-opus-4-5",
					stopReason: "stop",
					timestamp: T + 2000,
					duration: 500,
					usage: USAGE,
				},
			});
			return entries.map(entry => JSON.stringify(entry));
		};
		const files = new Map<string, string>();
		for (const sync of ["one", "two"]) {
			for (const form of FORMS) {
				const all = lines(sync, form);
				const file = sessionPath(`link-${sync}-${form}`);
				files.set(`${sync}-${form}`, file);
				await Bun.write(file, `${(sync === "one" ? all : all.slice(0, -1)).join("\n")}\n`);
			}
		}
		await syncAllSessions({ workers: 1 });
		for (const form of FORMS) await fs.appendFile(files.get(`two-${form}`) ?? "", `${lines("two", form).at(-1)}\n`);
		await syncAllSessions({ workers: 1 });
		const db = await initDb();
		const prompts = (key: string, form: Form) =>
			sameIds(
				db
					.prepare("SELECT entry_id, model, provider, chars FROM user_messages WHERE session_file = ?")
					.all(files.get(key) ?? ""),
				form,
			);
		const linked = (sync: string) => [
			{ entry_id: `${sync}-user-x`, model: "claude-opus-4-5", provider: "anthropic", chars: PROMPT_ELIDED.length },
		];
		expect(
			["one", "two"].map(sync => ({
				sync,
				patched: prompts(`${sync}-patched`, "patched"),
				inline: prompts(`${sync}-inline`, "inline"),
			})),
		).toEqual(["one", "two"].map(sync => ({ sync, patched: linked(sync), inline: linked(sync) })));
		const head = lines("two", "patched").slice(0, -1);
		const offsetOnly = await parseSessionFile(
			files.get("two-patched") ?? "",
			Buffer.byteLength(`${head.join("\n")}\n`),
		);
		expect(offsetOnly.userLinks.map(link => link.entryId)).toEqual(["two-user-patched"]);
	});

	it("links a later reply through a record for a cursor written before the reply state, re-deriving no other file", async () => {
		const patched = sessionPath("m1-cursor-patched");
		const old = await writeSession("inline");
		const beforeRecords = new Date("2026-11-01T00:00:00Z");
		await fs.utimes(old, beforeRecords, beforeRecords);
		const promptAndRecord = [
			{ type: "session", version: 3, id: "m1-session", timestamp: iso(T), cwd: "/repo" },
			{
				type: "message",
				id: "m1-user",
				parentId: null,
				timestamp: iso(T + 1000),
				message: { role: "user", content: PROMPT, timestamp: T + 1000 },
			},
			{
				type: "custom",
				customType: "entry_patch",
				id: "m1-elide",
				parentId: "m1-user",
				timestamp: iso(T + 1500),
				data: { patches: [{ entryId: "m1-user", message: { content: PROMPT_ELIDED } }] },
			},
		];
		const reply = {
			type: "message",
			id: "m1-reply",
			parentId: "m1-elide",
			timestamp: iso(T + 2000),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-4-5",
				stopReason: "stop",
				timestamp: T + 2000,
				duration: 500,
				usage: USAGE,
			},
		};
		await Bun.write(patched, jsonl(promptAndRecord));
		await syncAllSessions({ workers: 1 });
		let db = await initDb();
		const cursorRow = db
			.query<{ parser_state: string }, [string]>("SELECT parser_state FROM file_offsets WHERE session_file = ?")
			.get(patched);
		expect(cursorRow?.parser_state).toBeTruthy();
		const m1State = JSON.parse(cursorRow!.parser_state);
		delete m1State.pendingReplies;
		delete m1State.replyLink;
		delete m1State.replyVersion;
		db.prepare("UPDATE file_offsets SET parser_state = ? WHERE session_file = ?").run(
			JSON.stringify(m1State),
			patched,
		);
		db.prepare("UPDATE user_messages SET chars = -7 WHERE session_file = ?").run(old);
		closeDb();
		await fs.appendFile(patched, jsonl([reply]));
		await syncAllSessions({ workers: 1 });
		db = await initDb();
		const promptRow = db
			.query<{ entry_id: string; model: string | null; provider: string | null; chars: number }, [string]>(
				"SELECT entry_id, model, provider, chars FROM user_messages WHERE session_file = ?",
			)
			.get(patched);
		const oldChars = db
			.query<{ chars: number }, [string]>("SELECT chars FROM user_messages WHERE session_file = ?")
			.get(old)?.chars;
		expect({ promptRow, oldChars }).toEqual({
			promptRow: {
				entry_id: "m1-user",
				model: "claude-opus-4-5",
				provider: "anthropic",
				chars: PROMPT_ELIDED.length,
			},
			oldChars: -7,
		});
		db.prepare("UPDATE user_messages SET chars = -9 WHERE session_file = ?").run(patched);
		closeDb();
		const later = await syncAllSessions({ workers: 1 });
		db = await initDb();
		const laterChars = db
			.query<{ chars: number }, [string]>("SELECT chars FROM user_messages WHERE session_file = ?")
			.get(patched)?.chars;
		expect({ later, laterChars }).toEqual({ later: { processed: 0, files: 0 }, laterChars: -9 });
	});

	it("the prefix scan of an offset-only read reads its entries with the fields the records set", async () => {
		for (const form of FORMS) {
			const b = new SpotlightSessionBuilder(T).header("/repo").marker();
			b.user("go");
			const [cut] = b.request({ cacheRead: 10_000, calls: [{ name: "read", args: { path: "src/a.ts:100-200" } }] });
			b.result(cut, {
				text: "100\tconst a = 1;\n… [120-178] (read artifact://0:21-79)\n179\tconst z = 2;",
				shape: {
					inTokens: 3000,
					outTokens: 1000,
					original: {
						url: "artifact://0",
						lines: 101,
						start: 100,
						path: "src/a.ts",
						kept: [
							[1, 20],
							[80, 101],
						],
					},
				},
			});
			const writeArgs = (file: string) => ({ path: file, content: "x" });
			const [write] = b.request({
				calls: [{ name: "write", args: writeArgs(form === "inline" ? "src/b.ts" : "src/a.ts") }],
			});
			b.result(write, { text: "ok" });
			const before = b.text();
			let prefix = before;
			if (form === "patched") {
				const entries = Bun.JSONL.parse(before) as { id: string; message?: { content?: unknown } }[];
				const reply = entries.find(
					entry =>
						Array.isArray(entry.message?.content) &&
						entry.message.content.some((block: { id?: string }) => block.id === write),
				);
				if (!reply) throw new Error("Expected the reply that made the write");
				prefix += jsonl([
					{
						type: "custom",
						customType: "entry_patch",
						id: `record-${form}`,
						parentId: reply.id,
						timestamp: iso(T + 60_000),
						data: {
							patches: [
								{
									entryId: reply.id,
									message: {
										content: [
											{ type: "toolCall", id: write, name: "write", arguments: writeArgs("src/b.ts") },
										],
									},
								},
							],
						},
					},
				]);
			}
			const [reread] = b.request({ calls: [{ name: "read", args: { path: "src/a.ts:150-160" } }] });
			b.result(reread, { text: "150\tline" });
			const file = sessionPath(`prefix-${form}`);
			await Bun.write(file, prefix + b.text().slice(before.length));
			const parsed = await parseSessionFile(file, Buffer.byteLength(prefix));
			expect({ form, needs: parsed.spotlight.needs.map(row => [row.toolCallId, row.reread]) }).toEqual({
				form,
				needs: [[cut, [[51, 61]]]],
			});
		}
	});

	it("parseAllSessionEntries lists the entries with the fields the records set, and no record", async () => {
		const [patched, inline] = await Promise.all(
			FORMS.map(async form =>
				sameIds(parseAllSessionEntries(await Bun.file(await writeSession(form)).bytes()), form),
			),
		);
		expect(patched).toEqual(inline);
		expect(patched.some(entry => "customType" in entry && entry.customType === "entry_patch")).toBe(false);
		expect(patched.find(entry => "id" in entry && entry.id === "done-x")).toMatchObject({ parentId: "compaction-x" });
	});

	it("the trace shows the fields the records set", async () => {
		const [patched, inline] = await Promise.all(
			FORMS.map(async form => {
				const trace = await buildSessionTrace(await writeSession(form));
				const [main] = trace.tracks;
				return sameIds({ spans: main.spans, markers: main.markers, summary: trace.summary }, form);
			}),
		);
		expect(patched).toEqual(inline);
		expect(patched.markers.map(marker => marker.label)).toEqual(["compaction 100k→20k"]);
		expect(patched.spans.filter(span => span.kind === "turn").map(span => span.label)).toEqual([
			PROMPT_ELIDED.replace(/\s+/g, " "),
		]);
		expect(patched.spans.filter(span => span.kind === "model").map(span => span.detail)).toEqual([
			REPLY_ELIDED.replace(/\s+/g, " "),
			"Done.",
		]);
	});

	it("sends a trace cached by a build that read past the records again, not as unchanged", async () => {
		const file = await writeSession("patched");
		const url = `http://127.0.0.1/api/session/trace?file=${encodeURIComponent(file)}`;
		const first = await handleApi(new Request(url));
		const etag = first.headers.get("ETag") ?? "";
		await first.arrayBuffer();
		const statusFor = async (ifNoneMatch: string) => {
			const response = await handleApi(new Request(url, { headers: { "If-None-Match": ifNoneMatch } }));
			await response.arrayBuffer();
			return response.status;
		};
		const olderBuilds = etag.replace(/^"\d+:/, '"5:');
		const previousComposedBuilds = etag.replace(/^"\d+:/, '"6:');
		expect({
			current: await statusFor(etag),
			olderBuilds: await statusFor(olderBuilds),
			previousComposedBuilds: await statusFor(previousComposedBuilds),
		}).toEqual({ current: 304, olderBuilds: 200, previousComposedBuilds: 200 });
	});

	it("the span drawer reads an entry with the fields the records set, and no record", async () => {
		serveApi();
		for (const form of FORMS) {
			const id = ids(form);
			const file = await writeSession(form);
			const expected = { message: { content: [{ type: "text", text: OUTPUT_ELIDED }], prunedAt: T + 5000 } };
			const server = await getTraceEntry(file, id.result);
			const { entry: client } = await getSessionEntryDetail(file, id.result);
			expect({ form, server, client }).toMatchObject({ form, server: expected, client: expected });
		}
		const file = sessionPath("patched");
		expect(await getTraceEntry(file, ids("patched").elide)).toBeNull();
		await expect(getSessionEntryDetail(file, ids("patched").elide)).rejects.toThrow("entry not found");
	});

	it("the request drawer reads a request with the fields the records set, and no record", async () => {
		serveApi();
		const files = new Map<Form, string>();
		for (const form of FORMS) files.set(form, await writeSession(form));
		await syncAllSessions({ workers: 1 });
		await initDb();
		const expected = sameIds(
			{ content: replyContent("patched", REPLY_ELIDED), elidedOutputTokens: 800, retryRecovery: RECOVERY },
			"patched",
		);
		for (const form of FORMS) {
			const id = ids(form);
			const entry = await getSessionEntry(files.get(form) ?? "", id.reply);
			const row = getRecentRequests(10).find(request => request.entryId === id.reply);
			if (!row?.id) throw new Error(`no stored request for ${form}`);
			const details = await getRequestDetails(row.id);
			const read = { form, server: entry && "message" in entry ? entry.message : null, client: details.output };
			expect(sameIds(read, form)).toMatchObject({ form, server: expected, client: expected });
		}
		expect(await getSessionEntry(files.get("patched") ?? "", ids("patched").elide)).toBeNull();
	});

	it("keeps snapcompact token corrections when a record precedes its target or arrives in a later sync", async () => {
		for (const order of ["record-first", "record-last"]) {
			const file = sessionPath(order);
			const compaction = {
				type: "compaction",
				id: `compact-${order}`,
				parentId: null,
				timestamp: iso(T),
				method: "snapcompact",
				summary: "summarized",
				firstKeptEntryId: "kept",
				tokensBefore: 100_000,
				tokensAfter: 80_000,
			};
			const record = {
				type: "custom",
				customType: "entry_patch",
				id: `record-${order}`,
				parentId: null,
				timestamp: iso(T + 1000),
				data: { patches: [{ entryId: compaction.id, entry: { tokensAfter: 20_000 } }] },
			};
			const entries = order === "record-first" ? [record, compaction] : [compaction, record];
			await Bun.write(file, jsonl(entries.slice(0, 1)));
			await syncAllSessions({ files: [file], workers: 1 });
			await fs.appendFile(file, jsonl(entries.slice(1)));
			await syncAllSessions({ files: [file], workers: 1 });
			const db = await initDb();
			expect(
				db
					.query("SELECT tokens_before, tokens_after FROM snapcompact_compactions WHERE session_file = ?")
					.all(file),
			).toEqual([{ tokens_before: 100_000, tokens_after: 20_000 }]);
		}
	});

	it("stores the reworded error of a failed request when its record precedes the request or arrives in a later sync", async () => {
		for (const order of ["record-first", "record-last"]) {
			const file = sessionPath(`reworded-${order}`);
			const failed = {
				type: "message",
				id: `failed-${order}`,
				parentId: null,
				timestamp: iso(T),
				message: {
					role: "assistant",
					content: [],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-opus-4-5",
					stopReason: "error",
					errorMessage: "529 overloaded",
					timestamp: T,
					usage: USAGE,
				},
			};
			const record = {
				type: "custom",
				customType: "entry_patch",
				id: `reword-${order}`,
				parentId: null,
				timestamp: iso(T + 1000),
				data: { patches: [{ entryId: failed.id, message: { errorMessage: "Gave up after 3 attempts" } }] },
			};
			const entries = order === "record-first" ? [record, failed] : [failed, record];
			await Bun.write(file, jsonl(entries.slice(0, 1)));
			await syncAllSessions({ files: [file], workers: 1 });
			await fs.appendFile(file, jsonl(entries.slice(1)));
			await syncAllSessions({ files: [file], workers: 1 });
			const db = await initDb();
			expect({
				order,
				stored: db.query("SELECT error_message FROM messages WHERE session_file = ?").all(file),
			}).toEqual({ order, stored: [{ error_message: "Gave up after 3 attempts" }] });
		}
	});
});
