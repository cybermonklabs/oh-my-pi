import { SQL } from "bun";
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";

const journal = (id: string, parentSession: string, cwd: string): string => {
	const timestamp = new Date().toISOString();
	const header = { type: "session", version: 3, id, parentSession, timestamp, cwd };
	const entry = { type: "model_change", id: "m1", parentId: null, timestamp, model: "test/model" };
	return `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
};

async function exported(file: string, storage: SessionStorage): Promise<Record<string, string | undefined>> {
	const subSessions = await collectSubSessions(file, { storage, includeCompressed: true, includeAdvisors: true });
	return Object.fromEntries(Object.entries(subSessions).map(([key, sub]) => [key, sub.header?.id]));
}

async function fixture(dir: TempDir, storage: SessionStorage, destinationDir = dir.join("dest")) {
	const cwd = dir.join("cwd");
	const destinationCwd = dir.join("moved-cwd");
	await fs.promises.mkdir(cwd);
	await fs.promises.mkdir(destinationCwd);
	const manager = SessionManager.create(cwd, dir.join("src"), storage);
	await manager.ensureOnDisk();
	const source = manager.getSessionFile()!;
	const destination = path.join(destinationDir, path.basename(source));
	return {
		cwd,
		manager,
		source,
		destination,
		sourceTree: source.slice(0, -6),
		destinationTree: destination.slice(0, -6),
		move: () => manager.moveTo(destinationCwd, destinationDir),
	};
}

it.each([
	{ scenario: "moves the whole worker directory", inject: false, replaceJournal: false },
	{ scenario: "recovers the helper after the directory rename is refused", inject: true, replaceJournal: false },
	{ scenario: "keeps the helper when its placed journal is replaced", inject: true, replaceJournal: true },
])("/move $scenario", async ({ inject, replaceJournal }) => {
	using dir = TempDir.createSync("@omp-move-failed-directory-");
	const storage = new FileSessionStorage();
	const f = await fixture(dir, storage);
	try {
		const helper = journal("source-helper", "source-worker", f.cwd);
		await Bun.write(
			path.join(f.sourceTree, "Worker.jsonl"),
			journal("source-worker", f.manager.getSessionId(), f.cwd),
		);
		await Bun.write(path.join(f.sourceTree, "Worker/Helper.jsonl"), helper);
		await Bun.write(path.join(f.sourceTree, "Other.jsonl"), journal("other-source", f.manager.getSessionId(), f.cwd));
		await Bun.write(path.join(f.destinationTree, "merge-sentinel.txt"), "root was occupied");
		const expected = { Worker: "source-worker", "Worker/Helper": "source-helper", Other: "other-source" };
		expect(await exported(f.source, storage)).toEqual(expected);
		expect(await exported(f.destination, storage)).toEqual({});
		let renameCode: string | undefined;
		let renameCalls = 0;
		let bothPresentAfterRefusal = false;
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() !== path.join(f.sourceTree, "Worker")) return rename(from, to);
			renameCalls++;
			const sentinel = path.join(to.toString(), "destination-sentinel.txt");
			if (inject) await Bun.write(sentinel, "the other writer owns this file");
			try {
				await rename(from, to);
			} catch (err) {
				renameCode = (err as NodeJS.ErrnoException).code;
				bothPresentAfterRefusal =
					(await Bun.file(sentinel).text()) === "the other writer owns this file" &&
					(await Bun.file(path.join(from.toString(), "Helper.jsonl")).text()) === helper;
				if (replaceJournal) {
					const foreign = path.join(f.destinationTree, "foreign.tmp");
					await Bun.write(foreign, journal("foreign-worker", "foreign-parent", f.cwd));
					await rename(foreign, path.join(f.destinationTree, "Worker.jsonl"));
				}
				throw err;
			}
		});
		try {
			await f.move();
		} finally {
			renameSpy.mockRestore();
		}
		expect(renameCalls).toBe(1);
		if (inject) {
			expect(["EEXIST", "ENOTEMPTY"]).toContain(renameCode ?? "");
			expect(bothPresentAfterRefusal).toBe(true);
			expect(await Bun.file(path.join(f.destinationTree, "Worker/destination-sentinel.txt")).text()).toBe(
				"the other writer owns this file",
			);
		} else {
			expect(renameCode).toBeUndefined();
		}
		expect(f.manager.getSessionFile()).toBe(f.destination);
		expect(await Bun.file(path.join(f.destinationTree, "merge-sentinel.txt")).text()).toBe("root was occupied");
		expect(await exported(f.destination, storage)).toEqual(
			replaceJournal ? { Worker: "foreign-worker", Other: "other-source" } : expected,
		);
		expect(await Bun.file(path.join(f.sourceTree, "Worker/Helper.jsonl")).exists()).toBe(replaceJournal);
	} finally {
		await f.manager.close();
	}
});

it.each([
	{ scenario: "recovers a journal when link and exclusive copy refuse it", publishForeign: undefined },
	{ scenario: "preserves a leaf published after the recovery checks its ancestry", publishForeign: "Stuck.jsonl" },
	{
		scenario: "preserves an archive published after the recovery checks its ancestry",
		publishForeign: "Stuck.jsonl.gz",
	},
])("/move $scenario", async ({ publishForeign }) => {
	using dir = TempDir.createSync("@omp-move-failed-file-");
	const storage = new FileSessionStorage();
	const f = await fixture(dir, storage);
	try {
		const journalPath = path.join(f.sourceTree, "Stuck.jsonl");
		await Bun.write(journalPath, journal("stuck", f.manager.getSessionId(), f.cwd));
		await Bun.write(path.join(f.sourceTree, "Other.jsonl"), journal("other-source", f.manager.getSessionId(), f.cwd));
		await Bun.write(path.join(f.destinationTree, "merge-sentinel.txt"), "root was occupied");
		expect(await exported(f.source, storage)).toEqual({ Stuck: "stuck", Other: "other-source" });
		const blocked: string[] = [];
		const denied = Object.assign(new Error("entry cannot be linked or copied"), { code: "EACCES" });
		const link = fs.promises.link.bind(fs.promises);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			if (from.toString() !== journalPath) return link(from, to);
			blocked.push("link");
			throw denied;
		});
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
			if (from.toString() !== journalPath) return copyFile(from, to, mode);
			blocked.push(`copy:${mode}`);
			throw denied;
		});
		let published = false;
		const ensureDir = storage.ensureDirSync.bind(storage);
		const ensureDirSpy = spyOn(storage, "ensureDirSync").mockImplementation(directory => {
			ensureDir(directory);
			if (!published && publishForeign && blocked.length === 2 && directory === f.destinationTree) {
				published = true;
				const content = journal("foreign-stuck", "foreign-parent", f.cwd);
				fs.writeFileSync(
					path.join(f.destinationTree, publishForeign),
					publishForeign.endsWith(".gz") ? Bun.gzipSync(content) : content,
				);
			}
		});
		try {
			await f.move();
		} finally {
			ensureDirSpy.mockRestore();
			linkSpy.mockRestore();
			copySpy.mockRestore();
		}
		// The merge's link and its exclusive copy, then — where the sweep still has the entry to place — the
		// sweep's own refusing publication, which the same denial refuses before it falls back to the rename.
		// A foreign journal published at the destination is read before that, and the entry stays at the source.
		const refusedByMerge = ["link", `copy:${fs.constants.COPYFILE_EXCL}`];
		expect(blocked).toEqual(publishForeign ? refusedByMerge : [...refusedByMerge, "link"]);
		expect(f.manager.getSessionFile()).toBe(f.destination);
		expect(published).toBe(publishForeign !== undefined);
		expect(await exported(f.destination, storage)).toEqual({
			Stuck: publishForeign ? "foreign-stuck" : "stuck",
			Other: "other-source",
		});
		expect(await Bun.file(journalPath).exists()).toBe(publishForeign !== undefined);
	} finally {
		await f.manager.close();
	}
});

it.each([
	{ scenario: "during the directory merge", recover: false },
	{ scenario: "during the transcript recovery sweep", recover: true },
])("/move rejoins a live journal with its own archived child $scenario", async ({ recover }) => {
	using dir = TempDir.createSync("@omp-move-own-archive-");
	const storage = new FileSessionStorage();
	const f = await fixture(dir, storage);
	try {
		const sourceJournal = path.join(f.sourceTree, "Worker.jsonl");
		const worker = journal("same-worker", f.manager.getSessionId(), f.cwd);
		const live = worker.replace('"id":"m1"', '"id":"live-entry"');
		await Bun.write(sourceJournal, live);
		await Bun.write(
			path.join(f.sourceTree, "Worker/FromSource.jsonl"),
			journal("source-helper", "same-worker", f.cwd),
		);
		await Bun.write(path.join(f.destinationTree, "Worker.jsonl.gz"), Bun.gzipSync(worker));

		const refused = Object.assign(new Error("entry cannot be linked or copied"), { code: "EACCES" });
		const attempts: string[] = [];
		const link = fs.promises.link.bind(fs.promises);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			if (from.toString() === sourceJournal) {
				attempts.push("link");
				if (recover) throw refused;
			}
			return link(from, to);
		});
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
			if (!recover || from.toString() !== sourceJournal) return copyFile(from, to, mode);
			attempts.push(`copy:${mode}`);
			throw refused;
		});
		try {
			await f.move();
		} finally {
			linkSpy.mockRestore();
			copySpy.mockRestore();
		}

		expect(await Bun.file(path.join(f.destinationTree, "Worker.jsonl")).text()).toBe(live);
		expect(await Bun.file(sourceJournal).exists()).toBe(false);
		expect(attempts).toEqual(recover ? ["link", `copy:${fs.constants.COPYFILE_EXCL}`, "link"] : ["link"]);
		expect(await Bun.file(path.join(f.destinationTree, "Worker.jsonl.gz")).exists()).toBe(true);
		const subSessions = await collectSubSessions(f.destination, { storage, includeCompressed: true });
		expect(subSessions.Worker.header?.id).toBe("same-worker");
		expect(subSessions.Worker.entries.map(entry => entry.id)).toContain("live-entry");
		expect(subSessions["Worker/FromSource"].header?.id).toBe("source-helper");
	} finally {
		await f.manager.close();
	}
});

it("leaves a transcript at the source when a dangling symlink occupies its destination", async () => {
	using dir = TempDir.createSync("@omp-move-occupied-transcript-");
	const storage = new FileSessionStorage();
	const f = await fixture(dir, storage);
	try {
		const worker = path.join(f.destinationTree, "Worker.jsonl");
		const missing = dir.join("absent-journal");
		await Bun.write(
			path.join(f.sourceTree, "Worker.jsonl"),
			journal("source-worker", f.manager.getSessionId(), f.cwd),
		);
		await fs.promises.mkdir(f.destinationTree, { recursive: true });
		await fs.promises.symlink(missing, worker);

		await f.move();

		expect((await fs.promises.lstat(worker)).isSymbolicLink()).toBe(true);
		expect(await fs.promises.readlink(worker)).toBe(missing);
		expect(await exported(f.source, storage)).toEqual({ Worker: "source-worker" });
		expect(await exported(f.destination, storage)).toEqual({});
	} finally {
		await f.manager.close();
	}
});

it.skipIf(
	process.platform !== "linux" ||
		!fs.existsSync("/dev/shm") ||
		fs.statSync(os.tmpdir()).dev === fs.statSync("/dev/shm").dev,
)("moves nested and archived journals between real filesystems", async () => {
	using dir = TempDir.createSync("@omp-move-real-exdev-");
	const opposite = await fs.promises.mkdtemp("/dev/shm/omp-move-real-exdev-");
	try {
		const srcDevice = (await fs.promises.stat(dir.path())).dev;
		const dstDevice = (await fs.promises.stat(opposite)).dev;
		expect(srcDevice).not.toBe(dstDevice);
		const storage = new FileSessionStorage();
		const f = await fixture(dir, storage, opposite);
		try {
			await Bun.write(
				path.join(f.sourceTree, "Worker.jsonl"),
				journal("source-worker", f.manager.getSessionId(), f.cwd),
			);
			await Bun.write(
				path.join(f.sourceTree, "Worker/Helper.jsonl"),
				journal("source-helper", "source-worker", f.cwd),
			);
			await Bun.write(
				path.join(f.sourceTree, "Worker/.Hidden.jsonl"),
				journal("hidden-helper", "source-worker", f.cwd),
			);
			await Bun.write(
				path.join(f.sourceTree, "Worker/Archived.jsonl.gz"),
				Bun.gzipSync(journal("archived-helper", "source-worker", f.cwd)),
			);
			await Bun.write(path.join(f.sourceTree, "Worker/3.bash.log"), "tool output");
			await Bun.write(path.join(f.sourceTree, "draft.txt"), "unfinished draft");
			const expected = {
				Worker: "source-worker",
				"Worker/Helper": "source-helper",
				"Worker/.Hidden": "hidden-helper",
				"Worker/Archived": "archived-helper",
			};
			expect(await exported(f.source, storage)).toEqual(expected);
			const refusals: string[] = [];
			const rename = fs.promises.rename.bind(fs.promises);
			const link = fs.promises.link.bind(fs.promises);
			const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				try {
					await rename(from, to);
				} catch (err) {
					if (from.toString() === f.sourceTree || from.toString() === path.join(f.sourceTree, "Worker"))
						refusals.push(
							`rename:${path.relative(f.sourceTree, from.toString()) || "."}:${(err as NodeJS.ErrnoException).code}`,
						);
					throw err;
				}
			});
			const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
				try {
					await link(from, to);
				} catch (err) {
					if (from.toString() === path.join(f.sourceTree, "Worker/Helper.jsonl"))
						refusals.push(`link:Worker/Helper.jsonl:${(err as NodeJS.ErrnoException).code}`);
					throw err;
				}
			});
			try {
				await f.move();
			} finally {
				renameSpy.mockRestore();
				linkSpy.mockRestore();
			}
			expect(refusals).toEqual(["rename:.:EXDEV", "rename:Worker:EXDEV", "link:Worker/Helper.jsonl:EXDEV"]);
			expect(f.manager.getSessionFile()).toBe(f.destination);
			expect(await exported(f.destination, storage)).toEqual(expected);
			expect(await exported(f.source, storage)).toEqual({});
			await expect(fs.promises.lstat(f.sourceTree)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await Bun.file(path.join(f.destinationTree, "Worker/3.bash.log")).text()).toBe("tool output");
			expect(await Bun.file(path.join(f.destinationTree, "draft.txt")).text()).toBe("unfinished draft");
		} finally {
			await f.manager.close();
		}
	} finally {
		await fs.promises.rm(opposite, { recursive: true, force: true });
	}
});

it.each([false, true])(
	"SQLite row traversal without local artifact directories, occupied grandchild key: %s",
	async occupied => {
		using dir = TempDir.createSync("@omp-move-sql-rows-");
		const client = new SQL(`sqlite:${dir.join("rows.db")}`);
		try {
			const storage = await SqlSessionStorage.create({ client });
			const f = await fixture(dir, storage);
			try {
				const sourceWorker = path.join(f.sourceTree, "Worker.jsonl");
				const sourceHelper = path.join(f.sourceTree, "Worker/Helper.jsonl");
				const destinationHelper = path.join(f.destinationTree, "Worker/Helper.jsonl");
				const sourceDraft = path.join(f.sourceTree, "draft.txt");
				const destinationDraft = path.join(f.destinationTree, "draft.txt");
				await storage.writeText(sourceWorker, journal("source-worker", f.manager.getSessionId(), f.cwd));
				await storage.writeText(sourceHelper, journal("source-helper", "source-worker", f.cwd));
				await storage.writeText(sourceDraft, "unfinished draft");
				if (occupied)
					await storage.writeText(destinationHelper, journal("foreign-helper", "foreign-worker", f.cwd));
				await expect(fs.promises.lstat(f.sourceTree)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(fs.promises.lstat(f.destinationTree)).rejects.toMatchObject({ code: "ENOENT" });
				const expected = { Worker: "source-worker", "Worker/Helper": "source-helper" };
				expect(await exported(f.source, storage)).toEqual(expected);
				if (occupied) {
					await expect(f.move()).rejects.toThrow();
					expect(f.manager.getSessionFile()).toBe(f.source);
					expect(await exported(f.source, storage)).toEqual(expected);
					expect(await exported(f.destination, storage)).toEqual({});
					expect(await storage.readText(destinationHelper)).toContain("foreign-helper");
					expect(await storage.readText(sourceDraft)).toBe("unfinished draft");
					expect(await storage.exists(destinationDraft)).toBe(false);
				} else {
					await f.move();
					expect(f.manager.getSessionFile()).toBe(f.destination);
					expect(await exported(f.destination, storage)).toEqual(expected);
					expect(await exported(f.source, storage)).toEqual({});
					expect(await storage.readText(destinationDraft)).toBe("unfinished draft");
					expect(await storage.exists(sourceDraft)).toBe(false);
				}
			} finally {
				await f.manager.close();
			}
		} finally {
			await client.end();
		}
	},
);

it.each(["link", "copy"])("does not adopt a foreign journal that replaces a just-completed %s", async placement => {
	using dir = TempDir.createSync("@omp-move-replaced-journal-");
	const storage = new FileSessionStorage();
	const f = await fixture(dir, storage);
	try {
		const worker = path.join(f.sourceTree, "Worker.jsonl");
		const destinationWorker = path.join(f.destinationTree, "Worker.jsonl");
		await Bun.write(worker, journal("source-worker", f.manager.getSessionId(), f.cwd));
		await Bun.write(path.join(f.sourceTree, "Worker/Helper.jsonl"), journal("source-helper", "source-worker", f.cwd));
		await Bun.write(path.join(f.destinationTree, "merge-sentinel.txt"), "root was occupied");
		const rename = fs.promises.rename.bind(fs.promises);
		const link = fs.promises.link.bind(fs.promises);
		const unlink = fs.promises.unlink.bind(fs.promises);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		let replaced = false;
		const publishForeign = async () => {
			const pending = path.join(f.destinationTree, "foreign.tmp");
			await Bun.write(pending, journal("foreign-worker", "foreign-parent", f.cwd));
			await rename(pending, destinationWorker);
			replaced = true;
		};
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			if (from.toString() === worker && placement === "copy") {
				throw Object.assign(new Error("injected unavailable hard link"), { code: "EXDEV" });
			}
			await link(from, to);
		});
		const unlinkSpy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
			await unlink(file);
			if (file.toString() === worker && placement === "link") await publishForeign();
		});
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
			await copyFile(from, to, mode);
			if (from.toString() === worker && placement === "copy") await publishForeign();
		});
		try {
			await f.move();
		} finally {
			copySpy.mockRestore();
			unlinkSpy.mockRestore();
			linkSpy.mockRestore();
		}
		expect(replaced).toBe(true);
		expect(await exported(f.destination, storage)).toEqual({ Worker: "foreign-worker" });
		expect(await Bun.file(path.join(f.sourceTree, "Worker/Helper.jsonl")).exists()).toBe(true);
	} finally {
		await f.manager.close();
	}
});
