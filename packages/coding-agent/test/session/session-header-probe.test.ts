import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import * as timers from "node:timers/promises";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	loadSessionFile,
	probeSessionFile,
	readSessionHeaderId,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { byteSize, Longest, recordClient } from "../helpers/longest-value";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const STREAMED_BYTES = 8 * 1024 * 1024;

/** File storage that records each read it serves. */
class CountingStorage extends FileSessionStorage {
	readonly reads: string[] = [];

	override readTextSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		this.reads.push(`readTextSlices(${prefixBytes}, ${suffixBytes})`);
		return super.readTextSlices(file, prefixBytes, suffixBytes, keepBom);
	}

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		this.reads.push("readChunks");
		// Each view and limit as asked: the stored view takes the limit.
		return view === "stored" ? super.readChunks(file, fromByte, view, maxBytes) : super.readChunks(file, fromByte);
	}

	override readText(file: string): Promise<string> {
		this.reads.push("readText");
		return super.readText(file);
	}
}

/** A session file of at least `bytes` bytes: a title slot, `header`, then 64 KiB messages. */
async function writeSession(dir: string, bytes: number, header: Partial<SessionHeader> = {}): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const lines = [
		serializeTitleSlot({ title: "Probe title", source: "user", updatedAt: TIMESTAMP }),
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "probe", timestamp: TIMESTAMP, cwd: dir, ...header })}\n`,
	];
	const body = "x".repeat(64 * 1024);
	let size = lines.reduce((total, line) => total + Buffer.byteLength(line, "utf8"), 0);
	for (let index = 0; size < bytes; index++) {
		const message = { role: "user", content: body, timestamp: index };
		const parentId = index === 0 ? null : `m${index - 1}`;
		const line = `${JSON.stringify({ type: "message", id: `m${index}`, parentId, timestamp: TIMESTAMP, message })}\n`;
		lines.push(line);
		size += Buffer.byteLength(line, "utf8");
	}
	await Bun.write(file, lines.join(""));
	return file;
}

describe("probeSessionFile", () => {
	it("reads the header of a session of 8 MiB or more from one 4 KiB slice", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const file = await writeSession(dir.path(), STREAMED_BYTES);
		const storage = new CountingStorage();

		const probed = await probeSessionFile(file, storage);

		expect(storage.reads).toEqual(["readTextSlices(4096, 0)"]);
		expect(probed.loaded).toBeUndefined();
		const full = await loadSessionFile(file, new FileSessionStorage());
		expect(probed.header).toEqual(full.entries[0] as SessionHeader);
		expect(probed.header).toMatchObject({ id: "probe", title: "Probe title", titleSource: "user" });
	});

	it("keeps the one full read of a smaller session", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const file = await writeSession(dir.path(), 1024 * 1024);
		const storage = new CountingStorage();

		const probed = await probeSessionFile(file, storage);

		expect(storage.reads).toEqual(["readText"]);
		expect(probed.loaded?.entries.length).toBeGreaterThan(1);
		expect(probed.header).toEqual(probed.loaded?.entries[0] as SessionHeader);
	});

	it("streams a header that runs past the slice", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const previousSessionFiles = Array.from({ length: 200 }, (_, index) => `/sessions/older/${index}.jsonl`);
		const file = await writeSession(dir.path(), STREAMED_BYTES, { previousSessionFiles });
		const storage = new CountingStorage();

		const probed = await probeSessionFile(file, storage);

		expect(storage.reads).toEqual(["readTextSlices(4096, 0)", "readChunks"]);
		const full = await loadSessionFile(file, new FileSessionStorage());
		expect(probed.header).toEqual(full.entries[0] as SessionHeader);
		expect(probed.header?.previousSessionFiles).toEqual(previousSessionFiles);
	});

	// If this regresses, a resume on SQL or Redis storage opens the session a later header line names, which the
	// title the store lays over the stored head shows where a shorter stored title line and the header lay.
	for (const bytes of [1024 * 1024 + 4096, STREAMED_BYTES]) {
		it(`takes the header the load adopts from the stored bytes under a title laid over them (${bytes} bytes)`, async () => {
			const client = new SQL("sqlite::memory:");
			try {
				const storage = await SqlSessionStorage.create({ client });
				const file = "/sessions/p/covered.jsonl";
				await storage.writeText(file, coveredSession(bytes));
				await storage.updateSessionTitle(file, { title: "Shown", source: "user", updatedAt: TIMESTAMP });

				const probed = await probeSessionFile(file, storage);
				const loaded = await loadSessionFile(file, storage);

				expect({
					probed: probed.header?.id,
					loaded: (loaded.entries[0] as SessionHeader).id,
					title: probed.header?.title,
				}).toEqual({ probed: "stored", loaded: "stored", title: "Shown" });
				expect(probed.header).toEqual(loaded.entries[0] as SessionHeader);
			} finally {
				await client.end();
			}
		});
	}
});

describe("readSessionHeaderId", () => {
	// If this regresses, each lookup that checks the header of a file an id row names takes up to 1 MiB of that file
	// from the database, also where the row is stale and the file is passed over.
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(`takes 4 KiB of a stored file, and more only for a header past them, on ${adapter}`, async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			/** The largest value each read returned. */
			const returned: number[] = [];
			const storage = await db.open({
				wrap: client =>
					recordClient(client, new Longest(), undefined, (_query, rows) => {
						const values = rows.flat().flatMap(row => Object.values(row as Record<string, unknown>));
						const largest = Math.max(0, ...values.map(byteSize));
						if (largest > 0) returned.push(largest);
					}),
			});
			const entry = (data: string) =>
				`${JSON.stringify({ type: "custom", id: "c1", parentId: null, timestamp: TIMESTAMP, data })}\n`;
			const long = entry("x".repeat(2 * 1024 * 1024));
			const files = {
				ordinary: `${headerLine("ordinary", 300)}${long}`,
				"past 4 KiB": `${headerLine("past 4 KiB", 5000)}${long}`,
				"past 64 KiB": `${headerLine("past 64 KiB", 70_000)}${long}`,
				"short, no header": entry("short"),
			};
			const read: Record<string, { id: string | undefined; reads: string[] }> = {};
			for (const [name, text] of Object.entries(files)) {
				const file = `/sessions/p/${name}.jsonl`;
				await storage.writeText(file, text);
				returned.length = 0;
				const id = await readSessionHeaderId(file, storage);
				read[name] = { id, reads: returned.map(bytes => (bytes <= 4096 ? "4 KiB" : "more")) };
			}
			expect(read).toEqual({
				ordinary: { id: "ordinary", reads: ["4 KiB"] },
				"past 4 KiB": { id: "past 4 KiB", reads: ["4 KiB", "more"] },
				"past 64 KiB": { id: "past 64 KiB", reads: ["4 KiB", "more"] },
				"short, no header": { id: undefined, reads: ["4 KiB"] },
			});
		});
	}
});

describe("SessionManager.open", () => {
	// If this regresses, a resume of a session under 8 MiB whose header runs past the first 4 KiB reads and parses the
	// whole transcript twice: once in the probe, for its header, and once more for the load.
	it("opens a session under 8 MiB whose header runs past the slice from the one full read its probe made", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const previousSessionFiles = Array.from({ length: 200 }, (_, index) => `/sessions/older/${index}.jsonl`);
		const file = await writeSession(dir.path(), 2 * 1024 * 1024, { previousSessionFiles });
		const storage = new CountingStorage();

		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			const reads = [...storage.reads];
			const full = await loadSessionFile(file, new FileSessionStorage());
			expect({
				reads,
				previousSessionFiles: manager.getHeader()?.previousSessionFiles,
				entries: manager.getEntries().map(entry => entry.id),
			}).toEqual({
				reads: ["readText"],
				previousSessionFiles,
				entries: full.entries.slice(1).map(entry => (entry as SessionEntry).id),
			});
		} finally {
			await manager.close();
		}
	});
});

describe("whole-text open pacing", () => {
	function storedSession(cwd: string) {
		const storage = new MemorySessionStorage();
		const file = path.join(cwd, "paced.jsonl");
		const entries = Array.from({ length: 10_000 }, (_, index) => ({
			type: "custom",
			customType: "test.pacing",
			id: `p${index}`,
			parentId: index === 0 ? null : `p${index - 1}`,
			timestamp: TIMESTAMP,
			data: "x".repeat(128),
		}));
		storage.writeTextSync(
			file,
			`${JSON.stringify({ type: "session", version: 3, id: "paced", timestamp: TIMESTAMP, cwd })}\n${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`,
		);
		return { storage, file };
	}

	it.each(["parse", "intake"] as const)(
		"keeps each open's snapshot when its owner appends, another open finishes and the owner closes during %s",
		async phase => {
			using dir = TempDir.createSync("@omp-open-pacing-");
			const { storage, file } = storedSession(dir.path());
			const owner = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			const paused = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const immediate = timers.setImmediate;
			const visit = sessionLoader.visitLoadedSession;
			let intake = false;
			let gated = false;
			const visiting = spyOn(sessionLoader, "visitLoadedSession").mockImplementation(((...args) => {
				intake = true;
				return visit(...args);
			}) as typeof visit);
			const scheduling = spyOn(timers, "setImmediate").mockImplementation((...args) => {
				if (!gated && intake === (phase === "intake")) {
					gated = true;
					paused.resolve();
					return resume.promise as Promise<never>;
				}
				return immediate(...args);
			});
			const opening = SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			let first: SessionManager | undefined;
			let second: SessionManager | undefined;
			try {
				const reached = await Promise.race([paused.promise.then(() => true), opening.then(() => false)]);
				expect(reached).toBe(true);
				const added = owner.appendCustomEntry("test.during-pause", { kept: true });
				expect(owner.getEntry(added)?.parentId).toBe("p9999");
				second = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
				expect(second.getLeafId()).toBe(added);
				expect(second.getEntry(added)).toMatchObject({ parentId: "p9999", data: { kept: true } });
				await owner.close();
				resume.resolve();
				first = await opening;
				expect(first.getLeafId()).toBe("p9999");
				expect(first.getEntry(added)).toBeUndefined();
				await first.close();
				await second.close();
				const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
				try {
					expect(reopened.getEntries()).toHaveLength(10_001);
					expect(reopened.getLeafId()).toBe(added);
					const next = reopened.appendCustomEntry("test.after-close", { kept: true });
					expect(reopened.getEntry(next)?.parentId).toBe(added);
					await reopened.flush();
					const stored = await loadSessionFile(file, storage);
					expect(stored.entries.slice(-2).map(entry => entry.id)).toEqual([added, next]);
				} finally {
					await reopened.close();
				}
			} finally {
				resume.resolve();
				scheduling.mockRestore();
				visiting.mockRestore();
				first ??= await opening;
				await first.close();
				await second?.close();
				await owner.close();
			}
		},
	);

	// A reload gives up the thread while it parses, as an open does. If this regresses, a turn recorded in that pause
	// is lost, or stands twice, once the reload is done.
	it("keeps an append, second open and close that land in an existing manager's reload, once", async () => {
		using dir = TempDir.createSync("@omp-reload-pacing-");
		const { storage, file } = storedSession(dir.path());
		const owner = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		const order: string[] = [];
		let added: string | undefined;
		let second: SessionManager | undefined;
		const queued = timers.setImmediate().then(async () => {
			order.push("append");
			added = owner.appendCustomEntry("test.during-reload", { kept: true });
			second = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			await owner.close();
		});
		try {
			await owner.setSessionFile(file);
			order.push("reload");
			await queued;
			expect(order).toEqual(["append", "reload"]);
			expect(owner.getLeafId()).toBe(added!);
			expect(second?.getLeafId()).toBe(added);
			expect(second?.getEntry(added!)?.parentId).toBe("p9999");
			const stored = await loadSessionFile(file, storage);
			expect(stored.entries.at(-1)).toMatchObject({ id: added, parentId: "p9999", data: { kept: true } });
			expect(stored.entries.filter(entry => entry.id === added)).toHaveLength(1);
		} finally {
			await queued;
			await second?.close();
			await owner.close();
		}
	});
});

/** A session header line of exactly `bytes` bytes, its newline included. */
function headerLine(id: string, bytes: number): string {
	const line = (pad: string) =>
		`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd: "/repo", pad })}\n`;
	return line(" ".repeat(bytes - Buffer.byteLength(line(""))));
}

/**
 * A transcript of at least `bytes` bytes whose stored head is a 70-byte title line, then the header of session
 * `stored` ending exactly at byte 256, then a header line of session `shown`: the 256-byte title slot a store lays
 * over the stored head for display covers the title line and the stored header, so the display bytes show `shown`.
 */
function coveredSession(bytes: number): string {
	// Short metadata, as the other short title lines carry: with a full timestamp the record alone passes 70 bytes.
	const titleLine = (pad: string) =>
		`${JSON.stringify({ type: "title", v: 1, title: "stored", updatedAt: "t0", pad })}\n`;
	const lines = [titleLine(" ".repeat(70 - Buffer.byteLength(titleLine("")))), headerLine("stored", 256 - 70)];
	lines.push(headerLine("shown", 300));
	const body = "x".repeat(64 * 1024);
	let size = lines.reduce((total, line) => total + Buffer.byteLength(line, "utf8"), 0);
	for (let index = 0; size < bytes; index++) {
		const message = { role: "user", content: body, timestamp: index };
		const line = `${JSON.stringify({ type: "message", id: `m${index}`, parentId: null, timestamp: TIMESTAMP, message })}\n`;
		lines.push(line);
		size += Buffer.byteLength(line, "utf8");
	}
	return lines.join("");
}
