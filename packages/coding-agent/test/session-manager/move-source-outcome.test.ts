/**
 * A move across devices ends with two decisions that can lose a journal: what the source's removal did, and what was
 * appended to the source after it was copied.
 *
 * Once the source's name is gone the destination is the only copy, so no cleanup may remove it; only a source that is
 * provably still there is rolled back to, and a source whose state cannot be read leaves both copies. An append a
 * writer acknowledged before the source's name went away is in the destination when the move settles: before the last
 * check it makes the move copy again, after it the bytes are read through the move's own handle on the source and
 * carried over, also once the name is gone.
 *
 * The moves are real: the source lives under `os.tmpdir()` and the destination on another filesystem.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type CrossDeviceMove, moveFileAcrossDevices } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { getConfigRootDir, logger, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const tmp = os.tmpdir();
/** A writable directory on another filesystem than os.tmpdir(), if the container has one. */
const otherDevice = ["/scratch/tmp", "/var/tmp", "/dev/shm", os.homedir()].find(c => {
	try {
		if (fs.statSync(c).dev === fs.statSync(tmp).dev) return false;
		fs.rmdirSync(fs.mkdtempSync(path.join(c, "omp-move-outcome-")));
		return true;
	} catch {
		return false;
	}
});

const eio = (message: string) => Object.assign(new Error(`EIO: i/o error, ${message}`), { code: "EIO", errno: -5 });

describe("the source's removal at the end of a move across devices", () => {
	let agentDir: string;
	let destinationDir: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		if (!otherDevice) throw new Error(`UNKNOWN: no writable directory on another filesystem than ${tmp}`);
		agentDir = await fsp.mkdtemp(path.join(tmp, "omp-move-outcome-"));
		destinationDir = await fsp.mkdtemp(path.join(otherDevice, "omp-move-outcome-dest-"));
		setAgentDir(agentDir);
	});

	afterEach(async () => {
		closeSessionIndex();
		setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(agentDir, { recursive: true, force: true });
		await fsp.rm(destinationDir, { recursive: true, force: true });
	});

	/**
	 * Move a two-message session across devices while `onSourceUnlink` stands in for the source's unlink, and report
	 * where the journal ended up.
	 */
	async function moveWith(onSourceUnlink: (source: string, unlink: (file: string) => Promise<void>) => Promise<void>) {
		const cwdA = path.join(agentDir, "a");
		const cwdB = path.join(agentDir, "b");
		await fsp.mkdir(cwdA);
		await fsp.mkdir(cwdB);
		const manager = SessionManager.create(cwdA, path.join(agentDir, "sessions"));
		manager.appendMessage({ role: "user", content: "durable before move", timestamp: 1 });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const source = manager.getSessionFile()!;
		const destination = path.join(destinationDir, path.basename(source));
		expect((await fsp.stat(path.dirname(source))).dev).not.toBe((await fsp.stat(destinationDir)).dev);
		const unlink = fs.promises.unlink.bind(fs.promises);
		let fired = 0;
		const spy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
			if (file.toString() !== source) return unlink(file);
			fired++;
			expect(fs.existsSync(destination)).toBe(true);
			await onSourceUnlink(source, unlink as (file: string) => Promise<void>);
		});
		let result: string;
		try {
			await manager.moveTo(cwdB, destinationDir);
			result = "resolved";
		} catch (error) {
			result = (error as Error).message;
		} finally {
			spy.mockRestore();
		}
		const messages = async (file: string) =>
			fs.existsSync(file) ? (await loadEntriesFromFile(file)).filter(row => row.type === "message").length : 0;
		const outcome = {
			fired,
			result,
			sourceExists: fs.existsSync(source),
			destinationExists: fs.existsSync(destination),
			managerPath:
				manager.getSessionFile() === destination
					? "destination"
					: manager.getSessionFile() === source
						? "source"
						: manager.getSessionFile(),
			destinationMessages: await messages(destination),
			sourceMessages: await messages(source),
		};
		await manager.close().catch(() => {});
		return { source, destination, outcome };
	}

	it("keeps the source and removes the copy when the unlink fails before removing the source (control)", async () => {
		const { outcome } = await moveWith(async () => {
			throw eio("unlink");
		});
		expect(outcome).toEqual({
			fired: 1,
			result: "EIO: i/o error, unlink",
			sourceExists: true,
			destinationExists: false,
			managerPath: "source",
			destinationMessages: 0,
			sourceMessages: 2,
		});
	});

	it("keeps the only copy and points at it when the unlink reports EIO after removing the source", async () => {
		const { outcome } = await moveWith(async (source, unlink) => {
			await unlink(source);
			throw eio("unlink");
		});
		expect(outcome).toEqual({
			fired: 1,
			result: "resolved",
			sourceExists: false,
			destinationExists: true,
			managerPath: "destination",
			destinationMessages: 2,
			sourceMessages: 0,
		});
	});

	it("keeps both copies and points at the destination when the source's state cannot be read back", async () => {
		let readBack = 0;
		const lstat = fs.promises.lstat.bind(fs.promises);
		let source = "";
		const spy = spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike, options?: never) => {
			if (file.toString() === source && readBack++ === 0) throw eio("lstat");
			return lstat(file, options);
		}) as typeof fs.promises.lstat);
		try {
			const moved = await moveWith(async file => {
				source = file;
				throw eio("unlink");
			});
			expect(readBack).toBe(1);
			expect(moved.outcome).toEqual({
				fired: 1,
				result: "resolved",
				sourceExists: true,
				destinationExists: true,
				managerPath: "destination",
				destinationMessages: 2,
				sourceMessages: 2,
			});
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps the move when the source's name holds another file after a failed unlink, and leaves that file alone", async () => {
		const { source, outcome } = await moveWith(async file => {
			// Another hand puts a different file under the name between the unlink and its error.
			const other = `${file}.other`;
			await Bun.write(other, "another writer's file\n");
			await fsp.rename(other, file);
			throw eio("unlink");
		});
		expect({ ...outcome, sourceMessages: undefined }).toEqual({
			fired: 1,
			result: "resolved",
			sourceExists: true,
			destinationExists: true,
			managerPath: "destination",
			destinationMessages: 2,
			sourceMessages: undefined,
		});
		expect(await Bun.file(source).text()).toBe("another writer's file\n");
	});
});

/** The awaits of a move across devices at which a writer can append; `fd` appends go through a descriptor it holds. */
type Seam =
	| "after the copy"
	| "after the copy's flush"
	| "after the source is opened for its last check"
	| "after the last check"
	| "before the link"
	| "after the link"
	| "before the source's removal"
	| "after the source's removal"
	| "while the staged copy is removed"
	| "while carried bytes are read";

const seams: Seam[] = [
	"after the copy",
	"after the copy's flush",
	"after the source is opened for its last check",
	"after the last check",
	"before the link",
	"after the link",
	"before the source's removal",
	"after the source's removal",
	"while the staged copy is removed",
	"while carried bytes are read",
];

describe("an append a writer acknowledges while a move across devices runs", () => {
	let sourceDir: string;
	let destinationDir: string;

	beforeEach(async () => {
		if (!otherDevice) throw new Error(`UNKNOWN: no writable directory on another filesystem than ${tmp}`);
		sourceDir = await fsp.mkdtemp(path.join(tmp, "omp-move-append-"));
		destinationDir = await fsp.mkdtemp(path.join(otherDevice, "omp-move-append-dest-"));
	});

	afterEach(async () => {
		await fsp.rm(sourceDir, { recursive: true, force: true });
		await fsp.rm(destinationDir, { recursive: true, force: true });
	});

	for (const seam of seams) {
		it(`is in the destination when it lands ${seam}`, async () => {
			const source = path.join(sourceDir, "journal.jsonl");
			const destination = path.join(destinationDir, "journal.jsonl");
			await Bun.write(source, "before\n");
			// A writer holding its own descriptor on the journal, as a session's writer does: once the name is gone,
			// its appends still go to the file.
			const writer = fs.openSync(source, "a");
			const lines: string[] = [];
			const append = (line: string) => {
				fs.writeSync(writer, `${line}\n`);
				fs.fsyncSync(writer);
				lines.push(line);
			};
			const at = (here: Seam) => {
				if (here === seam && lines.length === 0) append("acknowledged append");
			};
			const copyFile = fs.promises.copyFile.bind(fs.promises);
			const open = fs.promises.open.bind(fs.promises);
			const link = fs.promises.link.bind(fs.promises);
			const unlink = fs.promises.unlink.bind(fs.promises);
			let readsWrapped = false;
			const spies = [
				spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
					await copyFile(from, to, mode);
					if (from.toString() === source) at("after the copy");
				}),
				spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
					const handle = await open(file, flags, mode);
					const name = file.toString();
					if (name.endsWith(".move") && flags === "r+") {
						const sync = handle.sync.bind(handle);
						handle.sync = async () => {
							await sync();
							at("after the copy's flush");
						};
					}
					if (name === source && flags === "r") {
						at("after the source is opened for its last check");
						const stat = handle.stat.bind(handle) as (options?: fs.StatOptions) => Promise<fs.BigIntStats>;
						let stats = 0;
						handle.stat = (async (options?: fs.StatOptions) => {
							const result = await stat(options);
							if (stats++ === 0) at("after the last check");
							return result;
						}) as typeof handle.stat;
						const read = handle.read.bind(handle) as (
							...args: unknown[]
						) => Promise<fs.promises.FileReadResult<Buffer>>;
						handle.read = (async (...args: unknown[]) => {
							const result = await read(...args);
							if (seam === "while carried bytes are read" && !readsWrapped) {
								readsWrapped = true;
								append("acknowledged while carried");
							}
							return result;
						}) as typeof handle.read;
					}
					return handle;
				}),
				spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
					if (to.toString() === destination) at("before the link");
					await link(from, to);
					if (to.toString() === destination) at("after the link");
				}),
				spyOn(fs.promises, "unlink").mockImplementation(async file => {
					const name = file.toString();
					if (name === source) at("before the source's removal");
					if (name.endsWith(".move") && seam === "while the staged copy is removed")
						at("while the staged copy is removed");
					await unlink(file);
					if (name === source) {
						at("after the source's removal");
						// The carried-bytes seam needs bytes to carry: one append lands here, one while they are read.
						if (seam === "while carried bytes are read" && lines.length === 0) append("acknowledged append");
					}
				}),
			];
			let moved: CrossDeviceMove;
			try {
				moved = await moveFileAcrossDevices(source, destination);
			} finally {
				for (const spy of spies) spy.mockRestore();
				fs.closeSync(writer);
			}
			expect(lines.length).toBeGreaterThan(0);
			expect({
				laterError: moved.laterError?.message,
				sourceExists: fs.existsSync(source),
				body: await Bun.file(destination).text(),
				left: await fsp.readdir(destinationDir),
			}).toEqual({
				laterError: undefined,
				sourceExists: false,
				body: ["before", ...lines].map(line => `${line}\n`).join(""),
				left: ["journal.jsonl"],
			});
		});
	}

	for (const appendAfterCheck of [false, true]) {
		it(
			appendAfterCheck
				? "keeps an append that opens the journal by name while the copy is linked in"
				: "keeps the same append made before the last check (control)",
			async () => {
				const source = path.join(sourceDir, "journal.jsonl");
				const destination = path.join(destinationDir, "journal.jsonl");
				await Bun.write(source, "before\n");
				let writes = 0;
				const append = async () => {
					if (writes !== 0) return;
					const handle = await fsp.open(source, "a");
					try {
						await handle.writeFile("acknowledged append\n");
						await handle.sync();
						writes++;
					} finally {
						await handle.close();
					}
				};
				const copy = fs.promises.copyFile.bind(fs.promises);
				const link = fs.promises.link.bind(fs.promises);
				const spies = [
					spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
						await copy(from, to, mode);
						if (!appendAfterCheck && from.toString() === source) await append();
					}),
					spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
						if (appendAfterCheck && to.toString() === destination) await append();
						return link(from, to);
					}),
				];
				try {
					await moveFileAcrossDevices(source, destination);
				} finally {
					for (const spy of spies) spy.mockRestore();
				}
				expect(writes).toBe(1);
				expect({ sourceExists: fs.existsSync(source), body: await Bun.file(destination).text() }).toEqual({
					sourceExists: false,
					body: "before\nacknowledged append\n",
				});
			},
		);
	}

	it("names both copies in the move's result when the source's state cannot be read back", async () => {
		const source = path.join(sourceDir, "journal.jsonl");
		const destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "before\n");
		const unlink = fs.promises.unlink.bind(fs.promises);
		const lstat = fs.promises.lstat.bind(fs.promises);
		const spies = [
			spyOn(fs.promises, "unlink").mockImplementation(async file => {
				if (file.toString() === source) throw eio("unlink");
				return unlink(file);
			}),
			spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike, options?: never) => {
				if (file.toString() === source) throw eio("lstat");
				return lstat(file, options);
			}) as typeof fs.promises.lstat),
		];
		let moved: CrossDeviceMove;
		try {
			moved = await moveFileAcrossDevices(source, destination);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(moved.laterError?.name).toBe("CrossDeviceSourceStateUnknownError");
		expect(moved.laterError?.message).toContain(`"${source}"`);
		expect(moved.laterError?.message).toContain(`"${destination}"`);
		expect({
			source: await Bun.file(source).text(),
			destination: await Bun.file(destination).text(),
			left: await fsp.readdir(destinationDir),
		}).toEqual({ source: "before\n", destination: "before\n", left: ["journal.jsonl"] });
	});
});

/**
 * A move that landed says so, whatever it met after: a source whose name was already gone at the unlink, and a staged
 * copy that could not be removed (the reader's control), each reported in the result and logged.
 */
describe("what a move across devices reports after it landed", () => {
	let sourceDir: string;
	let destinationDir: string;

	beforeEach(async () => {
		if (!otherDevice) throw new Error(`UNKNOWN: no writable directory on another filesystem than ${tmp}`);
		sourceDir = await fsp.mkdtemp(path.join(tmp, "omp-move-landed-"));
		destinationDir = await fsp.mkdtemp(path.join(otherDevice, "omp-move-landed-dest-"));
	});

	afterEach(async () => {
		await fsp.rm(sourceDir, { recursive: true, force: true });
		await fsp.rm(destinationDir, { recursive: true, force: true });
	});

	/** Every line the move logs while `run` moves a file, with the move's result. */
	async function logsOf(run: () => Promise<CrossDeviceMove>) {
		const lines: string[] = [];
		const spies = (["warn", "error", "info", "debug"] as const).map(level =>
			spyOn(logger, level).mockImplementation(((message: string, context?: unknown) => {
				lines.push(`${level} ${message} ${JSON.stringify(context ?? {})}`);
			}) as never),
		);
		try {
			return { moved: await run(), lines };
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	}

	it("reports and logs a source whose name is already gone at the unlink", async () => {
		const source = path.join(sourceDir, "journal.jsonl");
		const destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "body\n");
		const link = fs.promises.link.bind(fs.promises);
		const spy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			await link(from, to);
			// Another hand removes the source's name between the link and the move's own unlink.
			if (to.toString() === destination) fs.rmSync(source);
		});
		let seen: { moved: CrossDeviceMove; lines: string[] };
		try {
			seen = await logsOf(() => moveFileAcrossDevices(source, destination));
		} finally {
			spy.mockRestore();
		}
		expect({
			reported: seen.moved.laterError?.message?.includes("ENOENT") ?? false,
			logged: seen.lines.length > 0,
			body: await Bun.file(destination).text(),
			sourceExists: fs.existsSync(source),
		}).toEqual({ reported: true, logged: true, body: "body\n", sourceExists: false });
	});

	it("reports and logs a staged copy that cannot be removed after the move landed (control)", async () => {
		const source = path.join(sourceDir, "journal.jsonl");
		const destination = path.join(destinationDir, "journal.jsonl");
		await Bun.write(source, "body\n");
		const unlink = fs.promises.unlink.bind(fs.promises);
		const spy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
			if (file.toString().endsWith(".move")) throw eio("unlink");
			await unlink(file);
		});
		let seen: { moved: CrossDeviceMove; lines: string[] };
		try {
			seen = await logsOf(() => moveFileAcrossDevices(source, destination));
		} finally {
			spy.mockRestore();
		}
		expect({
			reported: seen.moved.laterError?.message,
			logged: seen.lines.length > 0,
			body: await Bun.file(destination).text(),
			sourceExists: fs.existsSync(source),
		}).toEqual({ reported: "EIO: i/o error, unlink", logged: true, body: "body\n", sourceExists: false });
	});

	it("hands the session manager the error to log when a move lands with one", async () => {
		const agentDir = await fsp.mkdtemp(path.join(sourceDir, "agent-"));
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(agentDir);
		const cwdA = path.join(agentDir, "a");
		const cwdB = path.join(agentDir, "b");
		await fsp.mkdir(cwdA);
		await fsp.mkdir(cwdB);
		const manager = SessionManager.create(cwdA, path.join(agentDir, "sessions"));
		try {
			manager.appendMessage({ role: "user", content: "durable before move", timestamp: 1 });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			const source = manager.getSessionFile()!;
			const destination = path.join(destinationDir, path.basename(source));
			const unlink = fs.promises.unlink.bind(fs.promises);
			const spy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
				if (file.toString().endsWith(".move")) throw eio("unlink");
				await unlink(file);
			});
			let lines: string[];
			try {
				lines = (
					await logsOf(async () => {
						await manager.moveTo(cwdB, destinationDir);
						return {};
					})
				).lines;
			} finally {
				spy.mockRestore();
			}
			expect({
				logged: lines.filter(line => line.includes("a step after the move landed failed")).length,
				names: lines.some(
					line => line.includes("a step after the move landed failed") && line.includes(destination),
				),
				sessionFile: manager.getSessionFile(),
			}).toEqual({ logged: 1, names: true, sessionFile: destination });
		} finally {
			await manager.close().catch(() => {});
			closeSessionIndex();
			setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
			if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		}
	});
});
