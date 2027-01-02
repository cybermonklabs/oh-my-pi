/**
 * An older session file starts with its header, with no title slot before it, and the header's own `title` is the
 * session's title. A title there that is no string (a number, a boolean, an object, an array, null) is no title: every
 * reader of a loaded header takes none, as the listing does, and a string title is kept. Runs the session manager on
 * file, memory and SQL storage (SQLite always; PostgreSQL and MySQL or MariaDB when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { exportFromFile, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { listSessions, newestCopyOfFile } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionFile, probeSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const TIMESTAMP = "2024-01-01T00:00:00.000Z";
/** A transcript this long or longer loads by the streaming parse; a shorter one by the whole-text parse. */
const STREAMED_BYTES = 8 * 1024 * 1024;
const SQL_TIMEOUT = 60_000;

/** Header titles no reader may take for a title. */
const NOT_TITLES: ReadonlyArray<{ label: string; title: unknown }> = [
	{ label: "a number", title: 42 },
	{ label: "a boolean", title: true },
	{ label: "an object", title: { text: "header title" } },
	{ label: "an array", title: ["header title"] },
	{ label: "null", title: null },
];

const TURNS = [
	{ type: "message", message: { role: "user", content: "legacy prompt" } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer" }] } },
];

/** An older session's body: its header first, with `title` and `titleSource` as given, then one turn. */
function legacyBody(id: string, cwd: string, title: unknown, options: { streamed?: boolean } = {}): string {
	const header = { type: "session", version: 3, id, timestamp: TIMESTAMP, cwd, title, titleSource: "user" };
	const lines = [
		header,
		{
			type: "message",
			id: "m0",
			parentId: null,
			timestamp: TIMESTAMP,
			message: { role: "user", content: "legacy prompt", timestamp: 1 },
		},
		{
			type: "message",
			id: "m1",
			parentId: "m0",
			timestamp: TIMESTAMP,
			message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 2 },
		},
	];
	const body = `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
	return options.streamed ? body + " ".repeat(STREAMED_BYTES + 1 - Buffer.byteLength(body)) : body;
}

/**
 * The titles stored text holds, read without the loader: the title slot's (its first line, when that is one) and
 * the header's own, each as stored. `none` stands for an absent title.
 */
function storedTitles(text: string): { slot: unknown; header: unknown } {
	const records = text
		.split("\n")
		.slice(0, 2)
		.filter(line => line.trim() !== "")
		.map(line => JSON.parse(line) as Record<string, unknown>);
	const slot = records[0]?.type === "title" ? records[0] : undefined;
	const header = records.find(record => record.type === "session");
	return {
		slot: slot ? (slot.title ?? "none") : "no slot",
		header: header ? ("title" in header ? header.title : "none") : "no header",
	};
}

/** A loaded header's id, title and title source; `none` stands for an absent field. */
function headerTitle(header: object | null | undefined): { id: unknown; title: unknown; titleSource: unknown } {
	if (!header) return { id: "no header", title: "none", titleSource: "none" };
	const record = header as Record<string, unknown>;
	return {
		id: record.id,
		title: "title" in record ? record.title : "none",
		titleSource: "titleSource" in record ? record.titleSource : "none",
	};
}

/** The session data an HTML export embeds. */
function exportedData(html: string): SessionData {
	const encoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
	if (!encoded) throw new Error("the export holds no session data");
	return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
}

type Op = "rewriteEntries" | "fork" | "forkFrom";
const OPS: readonly Op[] = ["rewriteEntries", "fork", "forkFrom"];

interface Written {
	/** The session's name right after the open, or the open's rejection. */
	opened: unknown;
	/** How the write ended: "done", "not tried" when the open failed, or the rejection. */
	outcome: string;
	/** How closing the managers ended: "done", or the first rejection. */
	closed: string;
	/** The stored text of the file the write made, read right after it; "" when it made none. */
	stored: string;
	/** The stored title of that file when the store keeps one beside its bytes (SQL), else undefined. */
	keptTitle: string | null | undefined;
	/** Whether an automatic title named the session after the write. */
	autoTitle: boolean | string;
	/** The file the write made. */
	written: string | undefined;
}

function rejection(err: unknown): string {
	return `rejected: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
}

/**
 * Open the session at `file`, then rewrite it whole, fork it, or copy it with `forkFrom`, and then name it with an
 * automatic title. `read` gives the stored text of a file and the title the store keeps beside it. Every failure is
 * recorded in the result, so a row compares it with what it expects.
 */
async function openAndWrite(
	storage: SessionStorage,
	file: string,
	dir: string,
	cwd: string,
	op: Op,
	read: (file: string) => Promise<{ text: string; title?: string | null }>,
): Promise<Written> {
	const result: Written = {
		opened: undefined,
		outcome: "done",
		closed: "done",
		stored: "",
		keptTitle: undefined,
		autoTitle: "not tried",
		written: undefined,
	};
	let manager: SessionManager;
	try {
		manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
	} catch (err) {
		return { ...result, opened: rejection(err), outcome: "not tried" };
	}
	result.opened = manager.getSessionName();
	const close = async (closing: SessionManager): Promise<void> => {
		const closed = await closing.close().then(() => "done", rejection);
		if (result.closed === "done") result.closed = closed;
	};
	const readWritten = async (written: string | undefined): Promise<void> => {
		result.written = written;
		if (written === undefined) return;
		const { text, title } = await read(written);
		result.stored = text;
		result.keptTitle = title;
	};
	try {
		if (op === "forkFrom") {
			await close(manager);
			const copy = await SessionManager.forkFrom(file, cwd, dir, storage, { suppressBreadcrumb: true });
			try {
				await copy.flush();
				await readWritten(copy.getSessionFile());
				result.autoTitle = await copy.setSessionName("Automatic title", "auto");
			} finally {
				await close(copy);
			}
		} else {
			if (op === "fork") {
				await readWritten((await manager.fork())?.newSessionFile);
			} else {
				await manager.rewriteEntries();
				await readWritten(file);
			}
			result.autoTitle = await manager.setSessionName("Automatic title", "auto");
		}
	} catch (err) {
		result.outcome = rejection(err);
	}
	await close(manager);
	return result;
}

describe("a legacy session header whose title is no string", () => {
	let cleanup: AsyncDisposableStack;
	let tmp: TempDir;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		tmp = cleanup.adopt(TempDir.createSync("@omp-legacy-header-title-"), dir => dir.remove());
		useAgentDir(cleanup, tmp.join("agent"));
		cleanup.defer(closeSessionIndex);
		closeSessionIndex();
	});
	afterEach(() => cleanup.disposeAsync());

	for (const streamed of [false, true]) {
		const parse = streamed ? "streaming parse" : "whole-text parse";
		for (const { label, title } of NOT_TITLES) {
			it(`${parse}: the loaded header of ${label} title has no title and no title source`, async () => {
				const storage = new FileSessionStorage();
				const id = Bun.randomUUIDv7();
				const file = tmp.join("sessions", `${id}.jsonl`);
				await storage.writeText(file, legacyBody(id, tmp.path(), title, { streamed }));

				const loaded = await loadSessionFile(file, storage);
				const probed = await probeSessionFile(file, storage);
				expect({
					loaded: headerTitle(loaded.entries[0]),
					probed: headerTitle(probed.header),
				}).toEqual({
					loaded: { id, title: "none", titleSource: "none" },
					probed: { id, title: "none", titleSource: "none" },
				});
				expect(loaded.entries.slice(1)).toMatchObject(TURNS);
			});
		}

		it(`${parse}: the loaded header keeps a string title and its source`, async () => {
			const storage = new FileSessionStorage();
			const id = Bun.randomUUIDv7();
			const file = tmp.join("sessions", `${id}.jsonl`);
			await storage.writeText(file, legacyBody(id, tmp.path(), "header title", { streamed }));

			const loaded = await loadSessionFile(file, storage);
			const probed = await probeSessionFile(file, storage);
			expect({ loaded: headerTitle(loaded.entries[0]), probed: headerTitle(probed.header) }).toEqual({
				loaded: { id, title: "header title", titleSource: "user" },
				probed: { id, title: "header title", titleSource: "user" },
			});
		});
	}

	/**
	 * Export a legacy session whose header title is `title`, with two subagent transcripts: Worker, whose header title
	 * is the number 42, and Helper, whose header title is a string. Gives the three headers' titles as the export
	 * holds them, or the rejection.
	 */
	async function exportTitles(title: unknown) {
		const storage = new FileSessionStorage();
		const ids = { session: Bun.randomUUIDv7(), Worker: Bun.randomUUIDv7(), Helper: Bun.randomUUIDv7() };
		const parent = tmp.join("sessions", `${ids.session}.jsonl`);
		await storage.writeText(parent, legacyBody(ids.session, tmp.path(), title));
		await storage.writeText(path.join(parent.slice(0, -6), "Worker.jsonl"), legacyBody(ids.Worker, tmp.path(), 42));
		await storage.writeText(
			path.join(parent.slice(0, -6), "Helper.jsonl"),
			legacyBody(ids.Helper, tmp.path(), "helper title"),
		);
		const titles = await exportFromFile(parent, { outputPath: tmp.join("export.html") }).then(async output => {
			const data = exportedData(await Bun.file(output).text());
			return {
				session: headerTitle(data.header),
				Worker: headerTitle(data.subSessions?.Worker?.header),
				Helper: headerTitle(data.subSessions?.Helper?.header),
			};
		}, rejection);
		return { ids, titles };
	}

	it("an HTML export holds no title that is no string, of the session or of a subagent transcript", async () => {
		const { ids, titles } = await exportTitles(42);
		expect(typeof titles === "string" ? titles : { session: titles.session, Worker: titles.Worker }).toEqual({
			session: { id: ids.session, title: "none", titleSource: "none" },
			Worker: { id: ids.Worker, title: "none", titleSource: "none" },
		});
	});

	it("an HTML export keeps a string title and its source, of the session and of a subagent transcript", async () => {
		const { ids, titles } = await exportTitles("parent title");
		expect(typeof titles === "string" ? titles : { session: titles.session, Helper: titles.Helper }).toEqual({
			session: { id: ids.session, title: "parent title", titleSource: "user" },
			Helper: { id: ids.Helper, title: "helper title", titleSource: "user" },
		});
	});

	// The listing reads a stored header itself, without a load, where a scan decides which file a resume opens: it
	// checks the title's type there on its own.
	for (const { label, title } of [NOT_TITLES[0]!, { label: "a string", title: "header title" }]) {
		const kept = typeof title === "string";
		it(`the listing and a resume's scan of a legacy header with ${label} title show ${kept ? "that title" : "no title"}`, async () => {
			const storage = new FileSessionStorage();
			const id = Bun.randomUUIDv7();
			const cwd = tmp.join("project");
			const dir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
			const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
			await storage.writeText(file, legacyBody(id, cwd, title));

			const listed = (await listSessions(dir, storage)).map(row => ({ id: row.id, title: row.title }));
			const scanned = (await newestCopyOfFile(file, storage))?.session;
			expect({ listed, scanned: { id: scanned?.id, title: scanned?.title } }).toEqual({
				listed: [{ id, title: kept ? "header title" : undefined }],
				scanned: { id, title: kept ? "header title" : undefined },
			});
		});
	}

	for (const kind of ["file", "memory"] as const) {
		for (const op of OPS) {
			for (const { label, title } of [NOT_TITLES[0]!, { label: "a string", title: "header title" }]) {
				const kept = typeof title === "string";
				it(`${kind}: ${op} after opening a legacy header with ${label} title ${kept ? "keeps that title" : "writes no title and takes an automatic one"}`, async () => {
					const storage = kind === "file" ? new FileSessionStorage() : new MemorySessionStorage();
					const id = Bun.randomUUIDv7();
					const cwd = tmp.join("project");
					const dir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
					const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
					await storage.writeText(file, legacyBody(id, cwd, title));

					const result = await openAndWrite(storage, file, dir, cwd, op, async written => ({
						text: await storage.readText(written),
					}));
					expect({
						opened: result.opened,
						outcome: result.outcome,
						closed: result.closed,
						stored: storedTitles(result.stored),
						autoTitle: result.autoTitle,
					}).toEqual({
						opened: kept ? "header title" : undefined,
						outcome: "done",
						closed: "done",
						stored: kept ? { slot: "header title", header: "header title" } : { slot: "", header: "none" },
						autoTitle: !kept,
					});
					if (result.written) {
						const loaded = await loadSessionFile(result.written, storage);
						expect(loaded.entries.filter(entry => entry.type === "message")).toMatchObject(TURNS);
					}
				});
			}
		}
	}
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a legacy session header whose title is no string, on SQL storage (${adapter})`, () => {
		for (const op of OPS) {
			for (const { label, title } of [NOT_TITLES[0]!, { label: "a string", title: "header title" }]) {
				const kept = typeof title === "string";
				it(
					`${op} after opening a legacy header with ${label} title ${kept ? "keeps that title" : "writes no title and takes an automatic one"}`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						const agent = cleanup.adopt(TempDir.createSync("@omp-legacy-header-title-sql-"), dir => dir.remove());
						useAgentDir(cleanup, agent.join("agent"));
						cleanup.defer(closeSessionIndex);
						closeSessionIndex();
						await using db = await openLeaseDb(adapter, url ?? "");
						const storage = await db.open({ lease: STILL });
						const id = Bun.randomUUIDv7();
						const cwd = "/project";
						const dir = path.join(db.dir.path(), "sessions", "-project-");
						const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
						await storage.writeText(file, legacyBody(id, cwd, title));
						await storage.drain();

						const result = await openAndWrite(storage, file, dir, cwd, op, async written => {
							await storage.drain();
							const row = await db.row(written);
							return { text: row?.content ?? "", title: row?.title };
						});
						expect({
							opened: result.opened,
							outcome: result.outcome,
							closed: result.closed,
							stored: storedTitles(result.stored),
							keptTitle: result.keptTitle,
							autoTitle: result.autoTitle,
						}).toEqual({
							opened: kept ? "header title" : undefined,
							outcome: "done",
							closed: "done",
							stored: kept ? { slot: "header title", header: "header title" } : { slot: "", header: "none" },
							keptTitle: kept ? "header title" : "",
							autoTitle: !kept,
						});
						if (result.written) {
							const loaded = await loadSessionFile(result.written, storage);
							expect(loaded.entries.filter(entry => entry.type === "message")).toMatchObject(TURNS);
						}
					},
					SQL_TIMEOUT,
				);
			}
		}
	});
}
