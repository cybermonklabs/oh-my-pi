import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	loadSessionFile,
	probeSessionFile,
	readSessionCut,
	readSessionHead,
	SESSION_TAIL_FIRST_WINDOW_BYTES,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	damageOlderLines,
	deterministic,
	FullReadStorage,
	type GeneratedSession,
	generateSession,
	MiB,
	pathSince,
} from "./resume-tail-fixture";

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

/**
 * File storage on which another writer rewrites `target` to `next` right after the first read of its stored head:
 * the header probe's, before the open waits for the recorded cwd and loads the session.
 */
class RewrittenAfterProbeStorage extends FileSessionStorage {
	rewritten = false;

	constructor(
		readonly target: string,
		readonly next: string,
	) {
		super();
	}

	override async readTextSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		const slices = await super.readTextSlices(file, prefixBytes, suffixBytes, keepBom);
		if (file === this.target && !this.rewritten) {
			this.rewritten = true;
			await Bun.write(file, this.next);
		}
		return slices;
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

				const probed = await probeSessionFile(file, storage, { tail: true });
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

describe("SessionManager.open of a session it may read from its newest compaction on", () => {
	// If this regresses, `omp --resume <path>` of a session whose stored header another writer changed after the open
	// probed it (here its cwd, to another project's of the same length) resumes under the header and in the project
	// the session no longer records, while a full load of the same bytes adopts the new ones.
	it("adopts the header stored after its probe when it opens fail-closed from the newest compaction", async () => {
		using before = TempDir.createSync("@omp-probe-before-");
		using after = TempDir.createSync("@omp-probe-after--");
		const undo = deterministic();
		let fixture: GeneratedSession;
		try {
			fixture = await generateSession(before.path(), 2 * MiB, { lastBefore: 32 * 1024 });
		} finally {
			undo();
		}
		const text = await Bun.file(fixture.file).text();
		const moved = text.replace(JSON.stringify(before.path()), JSON.stringify(after.path()));
		const storage = new RewrittenAfterProbeStorage(fixture.file, moved);
		const loads = { ...SessionManager.transcriptLoads };

		const manager = await SessionManager.open(fixture.file, undefined, storage, {
			throwIfMissing: true,
			suppressBreadcrumb: true,
		});
		try {
			expect({
				sameSize: Buffer.byteLength(moved) === Buffer.byteLength(text),
				rewritten: storage.rewritten,
				path: pathSince(loads),
				historyLoaded: manager.isHistoryLoaded(),
				headerCwd: manager.getHeader()?.cwd,
				cwd: manager.getCwd(),
			}).toEqual({
				sameSize: true,
				rewritten: true,
				path: "partial",
				historyLoaded: false,
				headerCwd: after.path(),
				cwd: after.path(),
			});
		} finally {
			await manager.close();
		}
	}, 120_000);

	it("recovers damaged older lines against the corrected fail-closed header, not the stale probe", async () => {
		using before = TempDir.createSync("@omp-probe-before-");
		using after = TempDir.createSync("@omp-probe-after--");
		const undo = deterministic();
		let manager: SessionManager | undefined;
		let full: SessionManager | undefined;
		try {
			const fixture = await generateSession(before.path(), 2 * MiB, { lastBefore: 32 * 1024 });
			await damageOlderLines(fixture.file, "inserted junk");
			const moved = (await Bun.file(fixture.file).text()).replace(
				JSON.stringify(before.path()),
				JSON.stringify(after.path()),
			);
			const storage = new RewrittenAfterProbeStorage(fixture.file, moved);
			const loads = { ...SessionManager.transcriptLoads };
			manager = await SessionManager.open(fixture.file, undefined, storage, {
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			expect(pathSince(loads)).toBe("partial");
			expect(manager.getHeader()?.cwd).toBe(after.path());
			expect(manager.getCwd()).toBe(after.path());
			full = await SessionManager.open(fixture.file, undefined, new FullReadStorage(), { suppressBreadcrumb: true });
			await manager.loadHistory();
			expect(JSON.stringify(manager.getEntries())).toBe(JSON.stringify(full.getEntries()));
			expect(manager.getLeafId()).toBe(full.getLeafId());
			expect(manager.getHeader()).toEqual(full.getHeader());
			expect(manager.loadedMalformedRecords).toBe(full.loadedMalformedRecords);
			expect(SessionManager.transcriptLoads.recovery - loads.recovery).toBe(1);
			expect(await Bun.file(fixture.file).text()).toBe(moved);
		} finally {
			await manager?.close();
			await full?.close();
			undo();
		}
	}, 120_000);

	// If this regresses, a resume of a session under 8 MiB whose header runs past the first 4 KiB reads and parses the
	// whole transcript twice: once in the probe, for its header, and once more for the load.
	it("opens a session under 8 MiB whose header runs past the slice from the one full read its probe made", async () => {
		using dir = TempDir.createSync("@omp-header-probe-");
		const previousSessionFiles = Array.from({ length: 200 }, (_, index) => `/sessions/older/${index}.jsonl`);
		const file = await writeSession(dir.path(), 2 * MiB, { previousSessionFiles });
		const storage = new CountingStorage();
		const loads = { ...SessionManager.transcriptLoads };

		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			const reads = [...storage.reads];
			const full = await loadSessionFile(file, new FileSessionStorage());
			expect({
				reads,
				path: pathSince(loads),
				previousSessionFiles: manager.getHeader()?.previousSessionFiles,
				entries: manager.getEntries().map(entry => entry.id),
			}).toEqual({
				reads: ["readTextSlices(4096, 0)", "readText"],
				path: "full",
				previousSessionFiles,
				entries: full.entries.slice(1).map(entry => (entry as SessionEntry).id),
			});
		} finally {
			await manager.close();
		}
	});

	// If this regresses, the head of a resume's cut read is judged by another parse than the load of the session runs,
	// for a session with a malformed line after its header in the first 4 KiB. Judged by the size of the window read,
	// a session of 8 MiB or more is read whole: the whole-text parse refuses that line, where its load streams it and
	// skips the line. Judged by a size past the session's end, a session from about 4.3 MiB to 8 MiB takes a head that
	// the probe of the same bytes refuses: the stream parse takes it, where its load parses the whole text. 2 MiB is the
	// control: every size judges it by the whole-text parse.
	for (const bytes of [2 * MiB, 6 * MiB, 9 * MiB]) {
		it(`judges the head of its cut read as the load of the session does: ${bytes / MiB} MiB, a malformed line after the header`, async () => {
			using dir = TempDir.createSync("@omp-probe-junk-head-");
			let manager: SessionManager | undefined;
			let full: SessionManager | undefined;
			try {
				const fixture = await generateSession(dir.path(), bytes, { lastBefore: 32 * 1024 });
				const text = await Bun.file(fixture.file).text();
				const after = text.indexOf("\n", text.indexOf('"type":"session"')) + 1;
				await Bun.write(fixture.file, `${text.slice(0, after)}junk after the header\n${text.slice(after)}`);
				const storage = new FileSessionStorage();
				const size = storage.statSync(fixture.file).size;
				const streamed = size >= STREAMED_BYTES;
				// The first window of a resume's cut read, and the probe's read of the head of the same bytes.
				const cut = await readSessionCut(fixture.file, storage, size - SESSION_TAIL_FIRST_WINDOW_BYTES, () => {});
				const probed = await readSessionHead(fixture.file, storage, size);
				const loads = { ...SessionManager.transcriptLoads };
				manager = await SessionManager.open(fixture.file, undefined, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				const opened = pathSince(loads);
				full = await SessionManager.open(fixture.file, undefined, new FullReadStorage(), {
					suppressBreadcrumb: true,
				});
				await manager.loadHistory();
				expect({
					junkInHead: after > 0 && after < 4096,
					streamed,
					probed: probed !== undefined,
					cutSize: cut?.size,
					cutHead: cut?.head?.header,
					path: opened,
					header: manager.getHeader(),
					leaf: manager.getLeafId(),
					malformed: manager.loadedMalformedRecords,
				}).toEqual({
					junkInHead: true,
					streamed: bytes >= STREAMED_BYTES,
					// The control: the stream parse takes the head, the whole-text parse refuses it.
					probed: streamed,
					cutSize: size,
					cutHead: probed?.header,
					path: streamed ? "partial" : "full",
					header: full.getHeader(),
					leaf: full.getLeafId(),
					malformed: full.loadedMalformedRecords,
				});
				expect(full.loadedMalformedRecords).toBe(1);
			} finally {
				await manager?.close();
				await full?.close();
			}
		}, 120_000);
	}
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
