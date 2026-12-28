import { expect, test } from "bun:test";
import { runAnonymizeCommand } from "@oh-my-pi/pi-coding-agent/cli/anonymize-cli";
import { exportFromFile, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { buildStage1RolloutItems } from "@oh-my-pi/pi-coding-agent/memories";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { applyEntryPatches } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	loadEntriesFromFileStream,
	loadSessionFile,
	loadSessionMessagesReadOnly,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionEntry } from "@oh-my-pi/omp-stats/parser";
import { TempDir } from "@oh-my-pi/pi-utils";
import { applyEntryPatches as applyUtilityPatches } from "@oh-my-pi/pi-utils/entry-patches";
import { fakeRpcAgent } from "../helpers/fake-rpc-agent";
import { assertNoRawReaderPayload, startSessionReaderCensus } from "../helpers/session-reader-census";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const VISIBLE = "census visible transcript text";
const STORED_BODY = "census earlier inline disputed text";
const SECRET = "census disputed transcript text";
const PATCHED = "census unrelated patched text";
const IDS = {
	parent: "01a1f900-0000-7000-8000-0000000000c0",
	child: "01a1f900-0000-7000-8000-0000000000c1",
};

function header(id: string, cwd: string): FileEntry {
	return { type: "session", version: CURRENT_SESSION_VERSION, id, cwd, timestamp: TIMESTAMP };
}

function user(id: string, parentId: string | null, content: string): FileEntry {
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message: { role: "user", content, timestamp: 1 } };
}

function record(id: string, parentId: string, customType: string, data: unknown): FileEntry {
	return { type: "custom", id, parentId, timestamp: TIMESTAMP, customType, data };
}

function patch(parentId: string, content: string, keepOtherTarget = false): FileEntry {
	const patches = [{ entryId: "target", message: { content } }];
	if (keepOtherTarget) patches.push({ entryId: "other", message: { content: PATCHED } });
	return record("patch", parentId, "entry_patch", { patches });
}

function conflict(id: string, parentId: string, journal: string): FileEntry {
	return record(id, parentId, "fork_conflict", {
		conflictId: id,
		entryId: "target",
		journal: { path: journal, sessionId: IDS.child },
		linePosition: 1,
	});
}

function jsonl(entries: readonly FileEntry[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

async function exportedChild(parent: string, outputPath: string) {
	await exportFromFile(parent, { outputPath, includeSubSessions: true });
	const html = await Bun.file(outputPath).text();
	const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
	if (!encoded) throw new Error("The HTML export did not serialize session data");
	const data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
	const child = data.subSessions?.Worker;
	if (child?.header?.id !== IDS.child) throw new Error("The HTML export omitted the withheld child fixture");
	return child.entries;
}

test("an empty reader or patch observation reports UNKNOWN", () => {
	using census = startSessionReaderCensus();
	expect(census.violations("reads")).toEqual(["UNKNOWN: no session journal reader was observed"]);
	expect(census.violations("patches")).toEqual(["UNKNOWN: no applyEntryPatches caller was observed"]);
});

test("records actual file storage calls, loader calls and gzip inflation", async () => {
	using dir = TempDir.createSync("@omp-session-reader-census-");
	const file = dir.join("session.jsonl");
	const archive = dir.join("session.jsonl.gz");
	const text = jsonl([header(IDS.parent, dir.path()), user("other", null, VISIBLE)]);
	await Bun.write(file, text);
	await Bun.write(archive, Bun.gzipSync(text));

	using census = startSessionReaderCensus({ includeTests: true });
	const storage = new FileSessionStorage();
	const range = await storage.readBytesRange(file, 0, 8);
	expect(new TextDecoder().decode(range)).toBe(text.slice(0, 8));
	expect((await loadEntriesFromFileStream(file, { storage })).entries[1]).toEqual(user("other", null, VISIBLE));
	expect((await loadSessionFile(archive, storage)).entries[1]).toEqual(user("other", null, VISIBLE));

	for (const point of [
		"readBytesRange",
		"readChunks",
		"loadEntriesFromFileStream",
		"visitEntriesFromFileStream",
	] as const) {
		expect(census.events).toContainEqual(expect.objectContaining({ point, file }));
	}
	for (const point of ["readText", "loadSessionFile", "inflateArchivedBytes"] as const) {
		expect(census.events).toContainEqual(expect.objectContaining({ point, file: archive }));
	}
});

for (const { adapter, url } of LEASE_BACKENDS) {
	test.skipIf(!url)(`records the instance read methods on ${adapter} storage`, async () => {
		await using db = await openLeaseDb(adapter, url ?? "");
		const storage = await db.open();
		const file = db.dir.join("session.jsonl");
		const text = jsonl([header(IDS.parent, db.dir.path()), user("other", null, VISIBLE)]);
		await storage.writeTextAtomic(file, text, { expectedSize: null });
		await storage.drain();
		if (!storage.readBytesRange) throw new Error(`${adapter} fixture has no stored range read`);

		using census = startSessionReaderCensus({ includeTests: true });
		expect(new TextDecoder().decode(await storage.readBytesRange(file, 0, 8))).toBe(text.slice(0, 8));
		const chunks = await Array.fromAsync(storage.readChunks(file));
		expect(Buffer.concat(chunks).toString("utf8")).toContain(VISIBLE);
		expect(await storage.readText(file)).toContain(VISIBLE);
		for (const point of ["readBytesRange", "readChunks", "readText"] as const) {
			expect(census.events).toContainEqual(expect.objectContaining({ point, file }));
		}
	});
}

test("rejects a new reader module that uses storage and either patch entry point", async () => {
	using dir = TempDir.createSync("@omp-session-reader-negative-");
	const file = dir.join("session.jsonl");
	const entries = [header(IDS.parent, dir.path()), user("target", null, "old text"), patch("target", VISIBLE)];
	await Bun.write(file, jsonl(entries));

	using census = startSessionReaderCensus({ includeTests: true });
	const storage = new FileSessionStorage();
	const wrapped = await loadSessionFile(file, storage);
	const direct = await loadSessionFile(file, storage);
	expect(applyEntryPatches(wrapped.entries)).toBe(true);
	expect(applyUtilityPatches(direct.entries)).toBe(true);
	const module = "packages/coding-agent/test/session/foreign-chain-reader-census.test.ts";
	expect(census.violations("reads")).toContain(`Unclassified journal reader ${module} at loadSessionFile`);
	expect(census.violations("patches")).toEqual([
		`Unclassified applyEntryPatches caller (direct ${module})`,
		`Unclassified applyEntryPatches caller (wrapper ${module})`,
	]);
});

async function writeWithheldJournal(dir: TempDir): Promise<string> {
	const file = dir.join("input", "session.jsonl");
	const entries = [
		header(IDS.child, dir.path()),
		user("target", null, STORED_BODY),
		user("other", "target", VISIBLE),
		conflict("c2", "other", file),
		patch("c2", SECRET),
	];
	await Bun.write(file, jsonl(entries));
	return file;
}

test("observes direct memory and stats file reads and their projected output", async () => {
	using dir = TempDir.createSync("@omp-direct-reader-census-");
	const file = await writeWithheldJournal(dir);
	using census = startSessionReaderCensus();
	const items = await buildStage1RolloutItems(file, 1_000, new FileSessionStorage());
	const statsEntry = await getSessionEntry(file, "target");
	expect(items).toContain(VISIBLE);
	expect(statsEntry).toMatchObject({ type: "custom_message", id: "target", customType: "withheld_entry" });
	assertNoRawReaderPayload("memory and stats reader", [items, statsEntry], [SECRET]);
	for (const module of ["packages/coding-agent/src/memories/index.ts", "packages/stats/src/parser.ts"]) {
		expect(census.events).toContainEqual(expect.objectContaining({ point: "readRawFile", file, module }));
	}
	expect(census.violations("reads")).toEqual([]);
});

test.each([
	["read-only messages", (file: string) => loadSessionMessagesReadOnly(file, new FileSessionStorage())],
	["RPC server transcript", (file: string) => readRpcSubagentTranscript(file, 0, new FileSessionStorage())],
	[
		"Agent Hub transcript",
		async (file: string) => agentTranscriptSource.parseEntries(await agentTranscriptSource.readFrom(file, 0)),
	],
] as const)("%s omits the stored body and patch targeting a withheld entry", async (surface, read) => {
	using dir = TempDir.createSync("@omp-session-reader-output-");
	const file = await writeWithheldJournal(dir);
	using census = startSessionReaderCensus();
	const output = await read(file);
	assertNoRawReaderPayload(surface, output, [STORED_BODY, SECRET]);
	expect(JSON.stringify(output)).toContain(VISIBLE);
	expect(census.violations("reads")).toEqual([]);
	expect(census.violations("patches")).toEqual([]);
});

test("the RPC client projects raw records from a peer before returning its transcript", async () => {
	using dir = TempDir.createSync("@omp-session-reader-rpc-client-");
	const file = await writeWithheldJournal(dir);
	const raw = await loadSessionFile(file, new FileSessionStorage());
	const rawText = JSON.stringify(raw.entries);
	expect(rawText).toContain(STORED_BODY);
	expect(rawText).toContain(SECRET);
	const agent = fakeRpcAgent();
	using client = new RpcClient({ spawn: () => agent.proc });
	await client.start();
	using census = startSessionReaderCensus();
	const pending = client.getSubagentMessages({ sessionFile: file });
	const request = agent.requests.at(-1);
	if (request?.type !== "get_subagent_messages") throw new Error("The RPC client did not request the transcript");
	agent.reply(request, {
		sessionFile: file,
		fromByte: 0,
		nextByte: raw.sourceSize,
		reset: false,
		entries: raw.entries,
		messages: [],
	});
	const output = await pending;
	assertNoRawReaderPayload("RPC client transcript", output, [STORED_BODY, SECRET]);
	expect(JSON.stringify(output)).toContain(VISIBLE);
	expect(output.entries).toContainEqual(expect.objectContaining({ id: "target", customType: "withheld_entry" }));
	expect(census.violations("patches")).toEqual([]);
});

test("anonymized export keeps the withheld placeholder and removes the raw turn", async () => {
	using dir = TempDir.createSync("@omp-session-reader-anonymize-");
	const session = await writeWithheldJournal(dir);
	const out = dir.join("output");
	using census = startSessionReaderCensus();
	await runAnonymizeCommand({ session, out });
	const output = await Bun.file(dir.join("output", "session.jsonl")).text();
	assertNoRawReaderPayload("anonymized export", output, [SECRET]);
	const entries = Bun.JSONL.parse(output) as FileEntry[];
	expect(entries).toContainEqual(expect.objectContaining({ type: "custom_message", customType: "withheld_entry" }));
	expect(entries.filter(entry => entry.type === "message")).toHaveLength(1);
	expect(census.violations("reads")).toEqual([]);
	expect(census.violations("patches")).toEqual([]);
});

test.each(["inline", "appended patch", "stale resolution"] as const)(
	"decoded child HTML suppresses withheld content from %s",
	async kind => {
		using dir = TempDir.createSync("@omp-session-reader-html-");
		const parent = dir.join("parent.jsonl");
		const journal = dir.join("parent", kind === "inline" ? "Worker.jsonl.gz" : "Worker.jsonl");
		await Bun.write(parent, jsonl([header(IDS.parent, dir.path()), user("parent-entry", null, VISIBLE)]));
		const entries = [
			header(IDS.child, dir.path()),
			user("target", null, kind === "inline" ? SECRET : "earlier value"),
			user("other", "target", VISIBLE),
		];
		if (kind === "stale resolution") {
			entries.push(conflict("c1", "other", journal));
			entries.push(
				record("resolution", "c1", "fork_conflict_resolved", {
					conflictId: "c1",
					entryId: "target",
					choice: "replace",
					fields: {
						type: "message",
						timestamp: TIMESTAMP,
						message: { role: "user", content: SECRET, timestamp: 1 },
					},
				}),
			);
		}
		const preceding = kind === "stale resolution" ? "resolution" : "other";
		entries.push(conflict("c2", preceding, journal));
		if (kind === "appended patch") entries.push(patch("c2", SECRET, true));
		const source = jsonl(entries);
		await Bun.write(journal, journal.endsWith(".gz") ? Bun.gzipSync(source) : source);

		// The same check must reject the control output from the actual raw loader.
		const raw = await loadSessionFile(journal, new FileSessionStorage());
		expect(() => assertNoRawReaderPayload("raw loader control", raw.entries, [SECRET])).toThrow("withheld payload");

		using census = startSessionReaderCensus();
		const child = await exportedChild(parent, dir.join("output.html"));
		assertNoRawReaderPayload("decoded child HTML", child, [SECRET]);
		expect(child.find(entry => entry.id === "other")).toMatchObject({
			message: { content: kind === "appended patch" ? PATCHED : VISIBLE },
		});
		if (kind === "appended patch") {
			expect(child.find(entry => entry.id === "patch")).toMatchObject({
				data: { patches: expect.arrayContaining([{ entryId: "other", message: { content: PATCHED } }]) },
			});
		}
		expect(census.events).toContainEqual(
			expect.objectContaining({
				point: "applyRecordsForReader",
				module: "packages/coding-agent/src/session/sub-sessions.ts",
				classification: "projected",
			}),
		);
		expect(census.events).toContainEqual(expect.objectContaining({ file: parent, classification: "storage-only" }));
		expect(census.violations("reads")).toEqual([]);
		expect(census.violations("patches")).toEqual([]);
	},
);
