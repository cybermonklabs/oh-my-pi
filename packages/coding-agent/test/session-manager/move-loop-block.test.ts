/**
 * A session move writes, flushes and moves files without holding the event loop.
 *
 * A move across devices stages a copy of the journal, flushes it, links the copy in at the destination and removes
 * the source; the rewrite after every move stages the whole body and renames it over the journal. A synchronous
 * flush of a large file (`fs.fsyncSync`, or a rename that has to write the staged pages first), a body staged in one
 * synchronous run, or a synchronous link or unlink of a large file on a busy disk stalls every other turn in the
 * process for as long as the disk takes. These rows record the file system calls a move makes: each staged file is
 * written in chunks and flushed through its handle on the thread pool before it is published, no `fs.fsyncSync` runs,
 * the journal's own link and unlink are awaited, and a write made while the copy is published waits for the move
 * instead of landing on the name the move is about to remove.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage, LINE_STREAM_CHUNK } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { moveFileAcrossDevices } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

type FileCalls = { events: string[]; restore(): void };

/**
 * Record in order, while a move runs, each flush through a file handle (`sync <file>`, once it completed), each
 * `fs.fsyncSync`, each link and unlink (`link`/`unlink` when awaited, `linkSync`/`unlinkSync` when not) and each
 * `fs.renameSync`. A rename of a path in `crossDevice` fails as a rename across devices does, so the move takes its
 * copy path. `onSync` runs as a flush starts, before the real one.
 */
function recordFileCalls(crossDevice: string[], onSync?: (file: string) => void): FileCalls {
	const events: string[] = [];
	const open = fs.promises.open.bind(fs.promises);
	const link = fs.promises.link.bind(fs.promises);
	const unlink = fs.promises.unlink.bind(fs.promises);
	const fsyncSync = fs.fsyncSync.bind(fs);
	const linkSync = fs.linkSync.bind(fs);
	const unlinkSync = fs.unlinkSync.bind(fs);
	const renameSync = fs.renameSync.bind(fs);
	const spies = [
		spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				onSync?.(file.toString());
				await sync();
				events.push(`sync ${file}`);
			};
			return handle;
		}),
		spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			await link(from, to);
			events.push(`link ${from} -> ${to}`);
		}),
		spyOn(fs.promises, "unlink").mockImplementation(async file => {
			await unlink(file);
			events.push(`unlink ${file}`);
		}),
		spyOn(fs, "fsyncSync").mockImplementation(fd => {
			events.push(`fsyncSync ${fd}`);
			fsyncSync(fd);
		}),
		spyOn(fs, "linkSync").mockImplementation((from, to) => {
			linkSync(from, to);
			events.push(`linkSync ${from} -> ${to}`);
		}),
		spyOn(fs, "unlinkSync").mockImplementation(file => {
			unlinkSync(file);
			events.push(`unlinkSync ${file}`);
		}),
		spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (crossDevice.includes(from.toString())) {
				throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
			}
			renameSync(from, to);
			events.push(`rename ${from} -> ${to}`);
		}),
	];
	return {
		events,
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

/** For each `<verb> <staged> -> <target>` event: whether `sync <staged>` came before it. */
function flushedBeforePublish(events: string[], verb: "link" | "rename", target: string): Record<string, boolean> {
	const flushed: Record<string, boolean> = {};
	const suffix = ` -> ${target}`;
	for (const [at, event] of events.entries()) {
		if (!event.startsWith(`${verb} `) || !event.endsWith(suffix)) continue;
		const staged = event.slice(verb.length + 1, -suffix.length);
		flushed[path.basename(staged)] = events.slice(0, at).includes(`sync ${staged}`);
	}
	return flushed;
}

/** The message entries of a journal: the body a move must carry whole. */
async function messagesOf(file: string): Promise<unknown[]> {
	return (await loadEntriesFromFile(file)).filter(entry => entry.type === "message");
}

describe("session move flushes without holding the event loop", () => {
	let testAgentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

	beforeEach(async () => {
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-loop-block-"));
		setAgentDir(testAgentDir);
		cwdA = path.join(testAgentDir, "cwd-a");
		cwdB = path.join(testAgentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
	});

	afterEach(async () => {
		closeSessionIndex();
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(fallbackAgentDir);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		await fsp.rm(testAgentDir, { recursive: true, force: true });
	});

	async function sessionWithTurns(turns: number): Promise<SessionManager> {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "sessions"));
		for (let i = 0; i < turns; i++) {
			session.appendMessage({ role: "user", content: `turn ${i}`, timestamp: i });
			session.appendMessage(makeAssistantMessage());
		}
		await session.flush();
		return session;
	}

	it("flushes a cross-device copy through its handle before linking it, and lands the whole body", async () => {
		const session = await sessionWithTurns(20);
		const source = session.getSessionFile()!;
		const body = await messagesOf(source);
		expect(body.length).toBe(40);
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const calls = recordFileCalls([source]);
		try {
			await session.moveTo(cwdB, destinationDir);
		} finally {
			calls.restore();
		}
		const destination = session.getSessionFile()!;
		expect(destination).toBe(path.join(destinationDir, path.basename(source)));
		expect(fs.existsSync(source)).toBe(false);
		expect(await messagesOf(destination)).toEqual(body);
		const links = flushedBeforePublish(calls.events, "link", destination);
		expect({
			fsyncSync: calls.events.filter(event => event.startsWith("fsyncSync")),
			stagedCopies: Object.keys(links).filter(name => name.endsWith(".move")).length,
			flushedBeforeLink: Object.values(links).every(Boolean),
		}).toEqual({ fsyncSync: [], stagedCopies: 1, flushedBeforeLink: true });
		expect((await fsp.readdir(destinationDir)).filter(name => name.endsWith(".move"))).toEqual([]);
		await session.close();
	});

	it("flushes the rewritten body through its handle before the rename that publishes it", async () => {
		const session = await sessionWithTurns(20);
		const source = session.getSessionFile()!;
		const body = await messagesOf(source);
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const calls = recordFileCalls([]);
		try {
			await session.moveTo(cwdB, destinationDir);
		} finally {
			calls.restore();
		}
		const destination = session.getSessionFile()!;
		expect(fs.existsSync(source)).toBe(false);
		expect(await messagesOf(destination)).toEqual(body);
		const publishes = flushedBeforePublish(calls.events, "rename", destination);
		// The journal's own rename moves the file and stages nothing; every other rename onto it publishes a rewrite.
		delete publishes[path.basename(source)];
		expect(Object.keys(publishes).length).toBeGreaterThan(0);
		expect({
			fsyncSync: calls.events.filter(event => event.startsWith("fsyncSync")),
			publishes,
		}).toEqual({
			fsyncSync: [],
			publishes: Object.fromEntries(Object.keys(publishes).map(name => [name, true])),
		});
		await session.close();
	});

	it("moves the journal across devices with awaited calls, never a synchronous link or unlink", async () => {
		const session = await sessionWithTurns(20);
		const source = session.getSessionFile()!;
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const destination = path.join(destinationDir, path.basename(source));
		const calls = recordFileCalls([source]);
		try {
			await session.moveTo(cwdB, destinationDir);
		} finally {
			calls.restore();
		}
		const journalCalls = (verb: string) =>
			calls.events.filter(
				event =>
					event.startsWith(`${verb} `) &&
					(event.includes(source) || event.includes(destination) || event.includes(`${destination}.`)),
			);
		expect({
			awaitedLink: journalCalls("link").length,
			awaitedUnlinkOfSource: journalCalls("unlink").filter(event => event === `unlink ${source}`).length,
			syncLink: journalCalls("linkSync"),
			syncUnlink: journalCalls("unlinkSync"),
			// The instrument sees synchronous calls: the rewrite's publish rename is one, by design.
			syncRenames: calls.events.filter(event => event.startsWith("rename ")).length,
		}).toEqual({
			awaitedLink: 1,
			awaitedUnlinkOfSource: 1,
			syncLink: [],
			syncUnlink: [],
			syncRenames: 1,
		});
		await session.close();
	});

	it("copies again when the source grows while the staged copy is flushed", async () => {
		const source = path.join(testAgentDir, "journal.jsonl");
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "first\n");
		await fsp.mkdir(destinationDir);
		let grew = false;
		const calls = recordFileCalls([], file => {
			if (grew || !file.endsWith(".move")) return;
			grew = true;
			fs.appendFileSync(source, "second\n");
		});
		try {
			await moveFileAcrossDevices(source, destination);
		} finally {
			calls.restore();
		}
		expect({
			grew,
			destination: await Bun.file(destination).text(),
			sourceLeft: fs.existsSync(source),
			left: await fsp.readdir(destinationDir),
		}).toEqual({ grew: true, destination: "first\nsecond\n", sourceLeft: false, left: ["journal.jsonl"] });
	});

	it("opens the publishing window around the link and the source's removal, and closes it when done", async () => {
		const source = path.join(testAgentDir, "journal.jsonl");
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "body\n");
		await fsp.mkdir(destinationDir);
		const events: string[] = [];
		const link = fs.promises.link.bind(fs.promises);
		const unlink = fs.promises.unlink.bind(fs.promises);
		const spies = [
			spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
				await link(from, to);
				if (to.toString() === destination) events.push("link");
			}),
			spyOn(fs.promises, "unlink").mockImplementation(async file => {
				await unlink(file);
				if (file.toString() === source) events.push("unlink source");
			}),
		];
		try {
			await moveFileAcrossDevices(source, destination, {
				publishing: active => events.push(active ? "publishing" : "not publishing"),
			});
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(await Bun.file(destination).text()).toBe("body\n");
		expect(events).toEqual(["publishing", "link", "unlink source"]);
	});

	it("keeps the move when the source's name is already gone at its removal, instead of removing the destination too", async () => {
		const source = path.join(testAgentDir, "journal.jsonl");
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "body\n");
		await fsp.mkdir(destinationDir);
		// Another hand removes the source right after the copy is linked in, whichever way the move links it.
		const link = fs.promises.link.bind(fs.promises);
		const linkSync = fs.linkSync.bind(fs);
		const spies = [
			spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
				await link(from, to);
				if (to.toString() === destination) fs.rmSync(source);
			}),
			spyOn(fs, "linkSync").mockImplementation((from, to) => {
				linkSync(from, to);
				if (to.toString() === destination) fs.rmSync(source);
			}),
		];
		let error: unknown;
		try {
			await moveFileAcrossDevices(source, destination);
		} catch (err) {
			error = err;
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect({
			error: error instanceof Error ? error.message : error,
			destination: fs.existsSync(destination) ? await Bun.file(destination).text() : null,
			left: await fsp.readdir(destinationDir),
		}).toEqual({ error: undefined, destination: "body\n", left: ["journal.jsonl"] });
	});

	it("makes no synchronous disk call outside the publish lock's own steps", async () => {
		// Calls that create, change, remove or flush something on the disk, open or close a descriptor, or stat a file:
		// on a busy disk each can wait for the filesystem's journal or an inode read. Bulk reads of content or a
		// directory listing (readFile, readdir, realpath, exists) are not counted.
		const changing = new Set([
			"openSync",
			"closeSync",
			"statSync",
			"lstatSync",
			"fstatSync",
			"writeSync",
			"writeFileSync",
			"appendFileSync",
			"linkSync",
			"unlinkSync",
			"renameSync",
			"mkdirSync",
			"mkdtempSync",
			"rmSync",
			"rmdirSync",
			"copyFileSync",
			"cpSync",
			"fsyncSync",
			"fdatasyncSync",
			"truncateSync",
			"ftruncateSync",
			"symlinkSync",
			"chmodSync",
			"fchmodSync",
			"utimesSync",
			"futimesSync",
		]);
		const table = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
		const calls: { name: string; target: string; site: string; inLock: boolean }[] = [];
		let inLock = false;
		const spies: { mockRestore(): void }[] = [];
		const session = await sessionWithTurns(20);
		const source = session.getSessionFile()!;
		for (const name of changing) {
			const original = table[name];
			if (typeof original !== "function") continue;
			const bound = original.bind(fs);
			spies.push(
				spyOn(table, name).mockImplementation((...args: unknown[]) => {
					const target = typeof args[0] === "string" ? args[0] : `fd ${String(args[0])}`;
					if (name === "renameSync" && target === source) {
						throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
					}
					// The nearest frame in this package's source names the caller; the spy's own frame is in test/.
					const ownSource = `${path.sep}coding-agent${path.sep}src${path.sep}`;
					const frame = new Error().stack?.split("\n").find(f => f.includes(ownSource)) ?? "";
					const fn = /at (?:async )?(\S+) \(/.exec(frame.trim())?.[1] ?? "<none>";
					const site = fn.slice(fn.lastIndexOf(".") + 1);
					const result = bound(...args);
					calls.push({ name, target, site, inLock });
					if (target.endsWith(".lock") && name === "openSync" && args[1] === "wx") inLock = true;
					if (target.endsWith(".lock") && name === "unlinkSync") inLock = false;
					return result;
				}),
			);
		}
		try {
			await session.moveTo(cwdB, path.join(testAgentDir, "elsewhere"));
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		await session.close();
		// The lock's own steps: its lock file (create, record, verify, remove), and under it the freshness check and the
		// rename or link that publishes. A writer's descriptor close is kept: it closes an append-only descriptor (no
		// flush on close), from synchronous callers.
		const lockSite: Record<string, true> = {
			"#tryCreatePublishLock": true,
			statPathByHandle: true,
			"#releasePublishLock": true,
		};
		const allowed = (c: (typeof calls)[number]) =>
			c.target.endsWith(".lock") ||
			lockSite[c.site] === true ||
			(c.inLock && (c.name === "renameSync" || c.name === "linkSync")) ||
			(c.inLock && c.name === "statSync" && c.site === "#assertExpectedSize") ||
			(c.name === "closeSync" && c.site === "close");
		const outside = calls
			.filter(c => !allowed(c))
			.map(c => `${c.name} ${c.site} ${path.basename(c.target)}${c.inLock ? " (in lock)" : ""}`);
		expect(calls.some(c => c.name === "renameSync" && c.inLock)).toBe(true);
		expect(outside).toEqual([]);
	});

	it("holds a write made while the copy is published, instead of writing the name the move removes", async () => {
		const session = await sessionWithTurns(20);
		const source = session.getSessionFile()!;
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const destination = path.join(destinationDir, path.basename(source));
		const sourceIno = fs.statSync(source, { bigint: true }).ino;
		let inoAtUnlink: bigint | undefined;
		const unlink = fs.promises.unlink.bind(fs.promises);
		const renameSync = fs.renameSync.bind(fs);
		const spies = [
			spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (from.toString() === source) {
					throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
				}
				renameSync(from, to);
			}),
			spyOn(fs.promises, "unlink").mockImplementation(async file => {
				if (file.toString() === source && inoAtUnlink === undefined) {
					// A turn completes while the move publishes its copy: the entry must not go to the source.
					session.appendMessage({ role: "user", content: "during publication", timestamp: 999 });
					inoAtUnlink = fs.statSync(source, { bigint: true }).ino;
				}
				await unlink(file);
			}),
		];
		try {
			await session.moveTo(cwdB, destinationDir);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		const landed = (await messagesOf(destination)) as { message?: { content?: unknown } }[];
		expect({
			// The source the move removes is still the file it copied: no write landed on it meanwhile.
			sourceReplacedBeforeUnlink: inoAtUnlink !== undefined && inoAtUnlink !== sourceIno,
			sourceLeft: fs.existsSync(source),
			heldEntryLanded: landed.some(entry => entry.message?.content === "during publication"),
			messages: landed.length,
		}).toEqual({ sourceReplacedBeforeUnlink: false, sourceLeft: false, heldEntryLanded: true, messages: 41 });
		await session.close();
	});

	it("stages a whole rewrite as chunks written on the thread pool, not in one synchronous run", async () => {
		const storage = new FileSessionStorage();
		const journal = path.join(testAgentDir, "rewrite.jsonl");
		// Four chunks of 64 KiB lines: each chunk is serialized, then written while the loop runs.
		const line = `${"x".repeat(64 * 1024 - 1)}\n`;
		const lines = Array.from({ length: (4 * LINE_STREAM_CHUNK) / line.length }, () => line);
		const staged = new Set<number>();
		const chunkWrites: number[] = [];
		const open = fs.promises.open.bind(fs.promises);
		const write = fs.write;
		const spies = [
			spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await open(file, flags, mode);
				if (path.basename(file.toString()).startsWith(`.${path.basename(journal)}.`)) staged.add(handle.fd);
				return handle;
			}),
			spyOn(fs, "write").mockImplementation(((fd: number, ...rest: unknown[]) => {
				if (staged.has(fd)) chunkWrites.push(fd);
				return Reflect.apply(write, fs, [fd, ...rest]);
			}) as typeof fs.write),
		];
		try {
			await storage.writeLinesAtomic(journal, lines);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(await Bun.file(journal).text()).toBe(lines.join(""));
		expect({ asyncChunkWrites: chunkWrites.length >= 4 }).toEqual({ asyncChunkWrites: true });
	});
});
