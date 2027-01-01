import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SCAN_LINES_READ_BYTES, SessionReadConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { byteSize, Longest, recordClient } from "../helpers/longest-value";
import { openLeaseDb, userTurn } from "./sql-session-lease-fixture";

/** A record long enough that one write stores its transcript as a part of about 1 MiB, as most stored parts are. */
const LONG_RECORD_BYTES = 900 * 1024;
/** What the metadata read asks for first. */
const METADATA_HEAD_BYTES = 256 * 1024;
/** A system prompt of the size stored subagent transcripts hold, which ends their `session_init` past 64 KiB. */
const SYSTEM_PROMPT_BYTES = 110 * 1024;
const TIMESTAMP = "2026-11-01T00:00:00.000Z";

afterEach(() => {
	for (const id of ["First", "Second"]) AgentRegistry.global().unregister(id);
});

/** A transcript whose records before `long` are short, then one record of {@link LONG_RECORD_BYTES}. */
function transcript(id: string, records: object[]): string {
	const long = {
		type: "message",
		id: "long",
		parentId: null,
		timestamp: TIMESTAMP,
		message: userTurn("x".repeat(LONG_RECORD_BYTES)),
	};
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd: "/project" },
		...records,
		long,
	]
		.map(record => JSON.stringify(record))
		.join("\n")}\n`;
}

/** `client` with every value its statements return counted into `counter.bytes`. */
function counted(counter: { bytes: number }): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	const count = (_query: string, rows: SqlSessionStorageResult) => {
		const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows];
		for (const result of results) {
			for (const row of result as Array<Record<string, unknown>>) {
				for (const value of Object.values(row)) counter.bytes += byteSize(value);
			}
		}
	};
	return client => recordClient(client, new Longest(), undefined, count);
}

it("lists a stored tree from the head of each transcript, not from each whole first part", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const root = db.dir.join("sessions", "-project-", "2026-11-01T00-00-00-000Z_root-session.jsonl");
	const writer = await db.open({ claims: false });
	// One write each: each transcript is one stored part of about 1 MiB.
	await writer.writeText(root, transcript("root-session", []));
	for (const id of ["First", "Second"]) {
		const init = {
			type: "session_init",
			id: "init",
			parentId: null,
			timestamp: TIMESTAMP,
			task: `${id}'s task`,
			agent: "reviewer",
			systemPrompt: "p".repeat(SYSTEM_PROMPT_BYTES),
		};
		await writer.writeText(
			path.join(root.slice(0, -".jsonl".length), `${id}.jsonl`),
			transcript(`${id}-session`, [init]),
		);
	}
	await writer.drain();

	const counter = { bytes: 0 };
	const storage = await db.open({ wrap: counted(counter) });
	counter.bytes = 0;
	await registerPersistedSubagents(AgentRegistry.global(), root, {
		hydrateHistory: false,
		storage,
		vibeChildIds: () => new Set(),
	});
	const history = (id: string) => {
		const ref = AgentRegistry.global().get(id);
		return { rootSessionId: ref?.history?.rootSessionId, agent: ref?.history?.agent };
	};
	expect({ first: history("First"), second: history("Second") }).toEqual({
		first: { rootSessionId: "root-session", agent: "reviewer" },
		second: { rootSessionId: "root-session", agent: "reviewer" },
	});
	// The root's header from its first page, each subagent's metadata from its head, and a little for the rows
	// that lead each read.
	expect(counter.bytes).toBeLessThan(SCAN_LINES_READ_BYTES + 2 * METADATA_HEAD_BYTES + 16 * 1024);
}, 30_000);

it("reads a transcript in one pass when the scan names no head", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = db.dir.join("sessions", "-project-", "2026-11-01T00-00-00-000Z_whole.jsonl");
	const content = transcript("whole-session", []);
	const writer = await db.open({ claims: false });
	await writer.writeText(file, content);
	await writer.drain();
	const counter = { bytes: 0 };
	const storage = await db.open({ wrap: counted(counter) });
	counter.bytes = 0;
	let lines = 0;
	await storage.scanLines(file, () => {
		lines++;
		return false;
	});
	expect(lines).toBe(content.split("\n").length);
	expect(counter.bytes).toBeLessThan(Buffer.byteLength(content) + 16 * 1024);
}, 30_000);

for (const headBytes of [undefined, SCAN_LINES_READ_BYTES]) {
	it(`visits every line of a long transcript once, as the text splits (head ${headBytes ?? "none"})`, async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const file = db.dir.join("sessions", "-project-", "2026-11-01T00-00-00-000Z_long.jsonl");
		const records = Array.from({ length: 400 }, (_, n) => ({
			type: "message",
			id: `m${n}`,
			parentId: null,
			timestamp: TIMESTAMP,
			message: userTurn(`line ${n} ${"é€😀".repeat(n % 97)}`),
		}));
		const content = transcript("long-session", records);
		const storage = await db.open();
		await storage.writeText(file, content);
		const lines: string[] = [];
		await storage.scanLines(
			file,
			line => {
				lines.push(line);
				return false;
			},
			headBytes,
		);
		expect(lines).toEqual(content.split("\n"));
	}, 30_000);
}

it("reads the rest of a transcript as the body its head came from, or fails so the read is made again", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = db.dir.join("sessions", "-project-", "2026-11-01T00-00-00-000Z_replaced.jsonl");
	const writer = await db.open({ claims: false });
	await writer.writeText(file, transcript("before", []));
	await writer.drain();
	// The first statement after the scan visited its first line, which is the second read's, finds the body replaced.
	// The wrapper hides the SQLite file name, so the store queues its calls on its own, as a store of another process
	// does, and the write below does not wait behind the statement it runs ahead of.
	let visited = false;
	let replaced = false;
	const storage = await db.open({
		wrap: client => ({
			...recordClient(client, new Longest(), async () => {
				if (!visited || replaced) return;
				replaced = true;
				await writer.writeText(file, transcript("after", []));
				await writer.drain();
			}),
			options: { ...client.options, filename: "" },
			end: () => client.end?.() ?? Promise.resolve(),
		}),
	});
	await expect(
		storage.scanLines(
			file,
			() => {
				visited = true;
				return false;
			},
			SCAN_LINES_READ_BYTES,
		),
	).rejects.toBeInstanceOf(SessionReadConflictError);
	expect(replaced).toBe(true);
}, 30_000);
