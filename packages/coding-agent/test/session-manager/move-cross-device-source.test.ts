/**
 * A session move across devices copies the journal, links the flushed copy in at the destination and removes the
 * source. Once the copy is linked in, it can be the only one. A failed removal of the source removed the destination
 * too and threw, also where the source's name was already gone, or the unlink removed the name and then reported an
 * error: then neither name held the session. Now a failed removal is resolved against the source's name: only the same
 * file still under it is a source left in place, and only then does the copy go.
 *
 * The copy was flushed with `fs.fsyncSync`, which holds the event loop for as long as the disk takes, and the source
 * was last checked before that flush: bytes appended to the source during it were left behind. The copy is now flushed
 * through its own handle, on the thread pool, and the source is checked after the flush.
 *
 * Each fault is injected on the call this build makes: the synchronous link and unlink, and the flush (both the
 * synchronous one and one through a handle).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { moveFileAcrossDevices, replaceFileAcrossDevices } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const fsError = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Run `body` with spies installed, restoring them even when it throws; its error, if any. */
async function withSpies(spies: { mockRestore(): void }[], body: () => Promise<unknown>): Promise<unknown> {
	try {
		await body();
		return undefined;
	} catch (error) {
		return error;
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

/** After the copy is linked in at `destination`, run `then`, whichever way the move links it. */
function afterLink(destination: string, then: () => void) {
	const link = fs.promises.link.bind(fs.promises);
	const linkSync = fs.linkSync.bind(fs);
	return [
		spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			await link(from, to);
			if (path.resolve(to.toString()) === destination) then();
		}),
		spyOn(fs, "linkSync").mockImplementation((from, to) => {
			linkSync(from, to);
			if (path.resolve(to.toString()) === destination) then();
		}),
	];
}

/** Make the removal of `source` run `fault`, which throws, whichever way the move removes it. */
function onUnlinkOf(source: string, fault: () => never) {
	const unlink = fs.promises.unlink.bind(fs.promises);
	const unlinkSync = fs.unlinkSync.bind(fs);
	return [
		spyOn(fs.promises, "unlink").mockImplementation(async file => {
			if (path.resolve(file.toString()) === source) fault();
			return unlink(file);
		}),
		spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (path.resolve(file.toString()) === source) fault();
			unlinkSync(file);
		}),
	];
}

/**
 * Run `onFlush` once as the staged copy's flush starts, whichever way the move flushes it: `fs.fsyncSync` on a
 * descriptor, or `sync()` on a handle `fs.promises.open` gave. Counts each kind.
 */
function onFlush(onFlush: () => void) {
	const counts = { fsyncSync: 0, handleSync: 0 };
	const fsyncSync = fs.fsyncSync.bind(fs);
	const open = fs.promises.open.bind(fs.promises);
	const spies = [
		spyOn(fs, "fsyncSync").mockImplementation(fd => {
			counts.fsyncSync++;
			onFlush();
			fsyncSync(fd);
		}),
		spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			if (!file.toString().endsWith(".move")) return handle;
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				counts.handleSync++;
				onFlush();
				await sync();
			};
			return handle;
		}),
	];
	return { counts, spies };
}

describe("a cross-device move keeps its only copy", () => {
	let dir: string;
	let source: string;
	let destinationDir: string;
	let destination: string;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-cross-device-"));
		source = path.join(dir, "journal.jsonl");
		destinationDir = path.join(dir, "elsewhere");
		destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "body\n");
		await fsp.mkdir(destinationDir);
	});

	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	async function outcome(error: unknown) {
		return {
			error: error instanceof Error ? error.message : error,
			source: fs.existsSync(source) ? await Bun.file(source).text() : null,
			destination: fs.existsSync(destination) ? await Bun.file(destination).text() : null,
			left: (await fsp.readdir(destinationDir)).sort(),
		};
	}

	it("control: lands the whole body and removes the source", async () => {
		const error = await withSpies([], () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
		});
	});

	it("control: keeps the source and removes the copy when the unlink fails before removing the source", async () => {
		const spies = onUnlinkOf(source, () => {
			throw fsError("EACCES", "EACCES: permission denied, unlink");
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: "EACCES: permission denied, unlink",
			source: "body\n",
			destination: null,
			left: [],
		});
	});

	it("keeps the move when the source's name is already gone at its removal", async () => {
		const spies = afterLink(destination, () => fs.rmSync(source));
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
		});
	});

	it("keeps the move when the unlink reports EIO after removing the source", async () => {
		const unlinkSync = fs.unlinkSync.bind(fs);
		const spies = onUnlinkOf(source, () => {
			unlinkSync(source);
			throw fsError("EIO", "EIO: i/o error, unlink");
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
		});
	});

	it("keeps the move and leaves another file alone when the source's name holds it after a failed unlink", async () => {
		// The other file exists before the source's name goes, so it cannot take the source's inode number.
		const another = path.join(dir, "another.jsonl");
		fs.writeFileSync(another, "another file\n");
		const unlinkSync = fs.unlinkSync.bind(fs);
		const spies = onUnlinkOf(source, () => {
			unlinkSync(source);
			fs.renameSync(another, source);
			throw fsError("EIO", "EIO: i/o error, unlink");
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: "another file\n",
			destination: "body\n",
			left: ["journal.jsonl"],
		});
	});

	it("copies again when the source grows while the staged copy is flushed", async () => {
		let grew = false;
		const flush = onFlush(() => {
			if (grew) return;
			grew = true;
			fs.appendFileSync(source, "more\n");
		});
		const error = await withSpies(flush.spies, () => moveFileAcrossDevices(source, destination));
		expect({ grew, ...(await outcome(error)) }).toEqual({
			grew: true,
			error: undefined,
			source: null,
			destination: "body\nmore\n",
			left: ["journal.jsonl"],
		});
	});

	it("flushes a staged copy through its handle, never with fs.fsyncSync", async () => {
		const flush = onFlush(() => {});
		const target = path.join(destinationDir, "replaced.jsonl");
		await Bun.write(target, "old\n");
		const second = path.join(dir, "second.jsonl");
		await Bun.write(second, "new\n");
		const error = await withSpies(flush.spies, async () => {
			await moveFileAcrossDevices(source, destination);
			await replaceFileAcrossDevices(second, target);
		});
		expect({
			error: error instanceof Error ? error.message : error,
			...flush.counts,
			destination: await Bun.file(destination).text(),
			target: await Bun.file(target).text(),
		}).toEqual({ error: undefined, fsyncSync: 0, handleSync: 2, destination: "body\n", target: "new\n" });
	});
});

describe("a session move across devices whose source name is gone at its removal", () => {
	let testAgentDir: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

	beforeEach(async () => {
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-cross-device-session-"));
		setAgentDir(testAgentDir);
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

	it("keeps the session at the destination with every turn", async () => {
		const cwdA = path.join(testAgentDir, "cwd-a");
		const cwdB = path.join(testAgentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "sessions"));
		for (let i = 0; i < 3; i++) session.appendMessage({ role: "user", content: `turn ${i}`, timestamp: i });
		// A session with no assistant reply is not written to disk yet; this one is, so the move copies its journal.
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const from = session.getSessionFile()!;
		if (!fs.existsSync(from)) throw new Error("UNKNOWN: the session's journal was never written, so nothing moves");
		const destinationDir = path.join(testAgentDir, "elsewhere");
		const to = path.join(destinationDir, path.basename(from));
		// The journal's rename fails as one across devices does, so the move copies it; another hand removes the source
		// right after the copy is linked in.
		const rename = fs.promises.rename.bind(fs.promises);
		const spies = [
			spyOn(fs.promises, "rename").mockImplementation(async (a, b) => {
				if (path.resolve(a.toString()) === from) throw fsError("EXDEV", "EXDEV: cross-device link not permitted");
				return rename(a, b);
			}),
			...afterLink(to, () => fs.rmSync(from, { force: true })),
		];
		const error = await withSpies(spies, () => session.moveTo(cwdB, destinationDir));
		const turns = (file: string) =>
			fs.existsSync(file)
				? loadEntriesFromFile(file).then(entries =>
						entries.flatMap(entry =>
							entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
						),
					)
				: Promise.resolve(null);
		expect({
			error: error instanceof Error ? error.message : error,
			at: session.getSessionFile() === to,
			destination: await turns(to),
			source: await turns(from),
		}).toEqual({ error: undefined, at: true, destination: ["turn 0", "turn 1", "turn 2"], source: null });
		await session.close();
	});
});
