/**
 * A session move across devices copies the journal, links the flushed copy in at the destination and removes the
 * source. A failed removal of the source removed the destination too and threw, also where the source's name was
 * already gone, or the removal took the name and then reported an error: then neither name held the session. A source
 * whose name went while the copy was flushed lost its copy too, and a file that replaced the source while the copy was
 * flushed, or just before the source's removal, was moved or removed in its place.
 *
 * Now the copy is staged and flushed while the source stays authoritative, and a source that another file replaced
 * stays where it is (unless the caller owns the replacement). Then, without yielding, the move takes the source's name
 * off the file with a rename to a private name, checks the file it took against the copy (copies it again if it grew,
 * puts it back if it is another file), links the copy in and removes the private name. Nothing removes the copy once
 * it is linked in, and a flushed copy whose source's name went first is published as the only one.
 *
 * The copy was flushed with `fs.fsyncSync`, which holds the event loop for as long as the disk takes, and the source
 * was last checked before that flush: bytes appended to the source during it were left behind. The copy is now
 * flushed through its own handle, on the thread pool, and the source is checked after the flush.
 *
 * Where hard links fail, a file the move puts back under the source's name went back with a look at the name and a
 * rename after it, and a file another hand put there in between was replaced. The kernel's rename that never replaces
 * now does both in one step; where it is refused, or the addon lacks it, the look and the rename remain.
 *
 * Each fault is injected on the call this build makes and on the call the build before it made: a removal of the
 * source's name by unlink or by rename, the link of the copy, and the flush (both the synchronous one and one through
 * a handle).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as atomicFile from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { moveFileAcrossDevices, replaceFileAcrossDevices } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { missingNativeExport, type NativeAddonStatus } from "../../../natives/native/loader-state.js";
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

/**
 * Run `around` in place of the first removal of `source`'s name, whichever way the move removes it: an unlink, or a
 * rename that takes the name off the file. `remove` makes the real call.
 */
function onRemovalOf(source: string, around: (remove: () => void) => void) {
	const unlinkSync = fs.unlinkSync.bind(fs);
	const renameSync = fs.renameSync.bind(fs);
	let seen = false;
	const removal = (file: fs.PathLike, remove: () => void) => {
		if (seen || path.resolve(file.toString()) !== source) return remove();
		seen = true;
		around(remove);
	};
	return [
		spyOn(fs, "unlinkSync").mockImplementation(file => removal(file, () => unlinkSync(file))),
		spyOn(fs, "renameSync").mockImplementation((from, to) => removal(from, () => renameSync(from, to))),
	];
}

/**
 * Run `onFlush` once as the staged copy's flush starts, whichever way the move flushes it: `fs.fsyncSync` on a
 * descriptor, or `sync()` on a handle `fs.promises.open` gave (which waits for `onFlush`). Counts each kind.
 */
function onFlush(onFlush: () => void | Promise<void>) {
	const counts = { fsyncSync: 0, handleSync: 0 };
	const fsyncSync = fs.fsyncSync.bind(fs);
	const open = fs.promises.open.bind(fs.promises);
	const spies = [
		spyOn(fs, "fsyncSync").mockImplementation(fd => {
			counts.fsyncSync++;
			void onFlush();
			fsyncSync(fd);
		}),
		spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			if (!file.toString().endsWith(".move")) return handle;
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				counts.handleSync++;
				await onFlush();
				await sync();
			};
			return handle;
		}),
	];
	return { counts, spies };
}

/** Put a new file holding `text` at `file` with a rename, as an atomic rewrite does; its identity. */
function replaceWith(file: string, text: string): string {
	fs.writeFileSync(`${file}.replacement`, text);
	fs.renameSync(`${file}.replacement`, file);
	const stats = fs.statSync(file, { bigint: true });
	return `${stats.dev}:${stats.ino}`;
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

	/** What each name holds after the move; `aside` lists what other names beside the source hold. */
	async function outcome(error: unknown) {
		const aside = (await fsp.readdir(dir)).filter(name => name.startsWith("journal.jsonl.")).sort();
		return {
			error: error instanceof Error ? error.message : error,
			source: fs.existsSync(source) ? await Bun.file(source).text() : null,
			destination: fs.existsSync(destination) ? await Bun.file(destination).text() : null,
			left: (await fsp.readdir(destinationDir)).sort(),
			aside: await Promise.all(aside.map(name => Bun.file(path.join(dir, name)).text())),
		};
	}

	const REPLACED = /^Another file replaced .* while it was moved across devices; it stays where it is$/;

	it("control: lands the whole body and removes the source", async () => {
		const error = await withSpies([], () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("control: keeps the source and publishes no copy when the source's removal fails before it takes effect", async () => {
		const spies = onRemovalOf(source, () => {
			throw fsError("EACCES", "EACCES: permission denied, unlink");
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: "EACCES: permission denied, unlink",
			source: "body\n",
			destination: null,
			left: [],
			aside: [],
		});
	});

	it("keeps the move when the source's name is already gone at its removal", async () => {
		const spies = onRemovalOf(source, remove => {
			fs.rmSync(source);
			remove();
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("keeps the move when the removal reports EIO after removing the source's name", async () => {
		const spies = onRemovalOf(source, remove => {
			remove();
			throw fsError("EIO", "EIO: i/o error, unlink");
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("keeps the move and leaves another file alone when the source's name holds it after a failed removal", async () => {
		// The other file exists before the source's name goes, so it cannot take the source's inode number.
		const another = path.join(dir, "another.jsonl");
		fs.writeFileSync(another, "another file\n");
		const spies = onRemovalOf(source, remove => {
			remove();
			fs.renameSync(another, source);
			throw fsError("EIO", "EIO: i/o error, unlink");
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: "another file\n",
			destination: "body\n",
			left: ["journal.jsonl"],
			aside: [],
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
			aside: [],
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

	it("publishes the flushed copy when the source's name goes while the copy is flushed", async () => {
		let gone = false;
		const flush = onFlush(() => {
			if (gone) return;
			gone = true;
			fs.rmSync(source);
		});
		const error = await withSpies(flush.spies, () => moveFileAcrossDevices(source, destination));
		expect({ gone, ...(await outcome(error)) }).toEqual({
			gone: true,
			error: undefined,
			source: null,
			destination: "body\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("copies an append that lands just before the source's removal", async () => {
		const spies = onRemovalOf(source, remove => {
			fs.appendFileSync(source, "more\n");
			remove();
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: null,
			destination: "body\nmore\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("leaves an append through the source's name after the move took it in a file of its own there", async () => {
		const spies = afterLink(destination, () => fs.appendFileSync(source, "late\n"));
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: undefined,
			source: "late\n",
			destination: "body\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("puts the source back and publishes no copy when it keeps changing after the move took its name", async () => {
		const copyFileSync = fs.copyFileSync.bind(fs);
		const spies = [
			...onRemovalOf(source, remove => {
				fs.appendFileSync(source, "more\n");
				remove();
			}),
			// A writer that holds the file open appends after each copy.
			spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
				copyFileSync(from, to, mode);
				fs.appendFileSync(from, "more\n");
			}),
		];
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		expect(await outcome(error)).toEqual({
			error: `${source} kept changing while it was moved across devices; it stays where it is`,
			source: `body\n${"more\n".repeat(4)}`,
			destination: null,
			left: [],
			aside: [],
		});
	});

	it("keeps the linked-in copy when the source's removal then fails and another hand removes its name", async () => {
		// The copy is linked in, the removal of the source fails, and the source's name goes as the move looks at it.
		let linked = false;
		let failed = false;
		const unlinkSync = fs.unlinkSync.bind(fs);
		const lstatSync = fs.lstatSync.bind(fs);
		const spies = [
			...afterLink(destination, () => {
				linked = true;
			}),
			spyOn(fs, "unlinkSync").mockImplementation(file => {
				if (linked && !failed && path.resolve(file.toString()).startsWith(source)) {
					failed = true;
					throw fsError("EACCES", "EACCES: permission denied, unlink");
				}
				unlinkSync(file);
			}),
			spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
				const stats = lstatSync(file, options);
				if (failed && path.resolve(file.toString()) === source) fs.rmSync(source, { force: true });
				return stats;
			}) as typeof fs.lstatSync),
		];
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		const { destination: copy, left, aside } = await outcome(error);
		expect({ error: error instanceof Error ? error.message : error, copy, left, aside }).toEqual({
			error: undefined,
			copy: "body\n",
			left: ["journal.jsonl"],
			// The source, under the private name its removal could not remove.
			aside: ["body\n"],
		});
	});

	it("keeps a source another file replaced while its copy was flushed where it is", async () => {
		let replaced = false;
		const flush = onFlush(() => {
			if (replaced) return;
			replaced = true;
			replaceWith(source, "else\n");
		});
		const error = await withSpies(flush.spies, () => moveFileAcrossDevices(source, destination));
		const { error: message, ...rest } = await outcome(error);
		expect({ replaced, message: REPLACED.test(String(message)), ...rest }).toEqual({
			replaced: true,
			message: true,
			source: "else\n",
			destination: null,
			left: [],
			aside: [],
		});
	});

	it("copies the caller's own replacement of the source instead", async () => {
		let own: string | undefined;
		const flush = onFlush(() => {
			own ??= replaceWith(source, "else\n");
		});
		const error = await withSpies(flush.spies, () =>
			moveFileAcrossDevices(source, destination, { isOwnReplacement: identity => identity === own }),
		);
		expect({ own: own !== undefined, ...(await outcome(error)) }).toEqual({
			own: true,
			error: undefined,
			source: null,
			destination: "else\n",
			left: ["journal.jsonl"],
			aside: [],
		});
	});

	it("puts back a file that replaced the source just before its removal, and publishes no copy", async () => {
		const spies = onRemovalOf(source, remove => {
			replaceWith(source, "else\n");
			remove();
		});
		const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
		const { error: message, ...rest } = await outcome(error);
		expect({ message: REPLACED.test(String(message)), ...rest }).toEqual({
			message: true,
			source: "else\n",
			destination: null,
			left: [],
			aside: [],
		});
	});

	describe("a source put back where hard links fail", () => {
		type NoReplaceRename = (from: string, to: string) => boolean | null;
		/** What stands in for the addon's rename, given the real one; undefined is an addon without it. */
		type Wrap = (real: NoReplaceRename) => NoReplaceRename | undefined;
		// Read off the module, not imported by name: a build without it then runs the rows that need no seam.
		const setNoReplaceRename = atomicFile.setNoReplaceRenameForTests as ((wrap: Wrap) => () => void) | undefined;

		/** The link that puts the file back under the source's name fails, as on a file system without hard links. */
		function noHardLinks() {
			const linkSync = fs.linkSync.bind(fs);
			const state = { failed: false };
			const spy = spyOn(fs, "linkSync").mockImplementation((from, to) => {
				if (path.resolve(to.toString()) === source && from.toString().endsWith(".moving")) {
					state.failed = true;
					throw fsError("EPERM", "EPERM: operation not permitted, link");
				}
				linkSync(from, to);
			});
			return { state, spy };
		}

		/** Another file replaces the source just before the move takes its name, so the move puts that file back. */
		const replacedBeforeRemoval = () =>
			onRemovalOf(source, remove => {
				replaceWith(source, "else\n");
				remove();
			});

		/** Run the move with `spies` and the no-replace rename `wrap` gives, putting the real rename back after. */
		async function move(spies: { mockRestore(): void }[], wrap?: Wrap) {
			const restore = wrap ? setNoReplaceRename?.(wrap) : undefined;
			try {
				return await withSpies(spies, () => moveFileAcrossDevices(source, destination));
			} finally {
				restore?.();
			}
		}

		it("control: puts the file back under the source's name when nothing is there", async () => {
			const links = noHardLinks();
			const error = await move([links.spy, ...replacedBeforeRemoval()]);
			const { error: message, ...rest } = await outcome(error);
			expect({ linkFailed: links.state.failed, message: REPLACED.test(String(message)), ...rest }).toEqual({
				linkFailed: true,
				message: true,
				source: "else\n",
				destination: null,
				left: [],
				aside: [],
			});
		});

		it("keeps a file another hand puts under the source's name just before the file goes back", async () => {
			const links = noHardLinks();
			let landed = false;
			const land = () => {
				if (landed) return;
				landed = true;
				fs.writeFileSync(source, "another hand's\n");
			};
			const lstatSync = fs.lstatSync.bind(fs);
			const spies = [
				links.spy,
				...replacedBeforeRemoval(),
				// A build that looks at the name before it renames onto it: the file lands just after the look.
				spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
					try {
						return lstatSync(file, options);
					} finally {
						if (links.state.failed && path.resolve(file.toString()) === source) land();
					}
				}) as typeof fs.lstatSync),
			];
			// A build whose kernel looks and renames in one step: the file lands just before that step, and the step
			// answers that the name is taken.
			const answers: (boolean | null)[] = [];
			const error = await move(spies, real => (from, to) => {
				if (path.resolve(to) === source) land();
				const answer = real(from, to);
				answers.push(answer);
				return answer;
			});
			const { error: message, ...rest } = await outcome(error);
			expect({ landed, answers, message: REPLACED.test(String(message)), ...rest }).toEqual({
				landed: true,
				// The kernel's own answer: a look before a rename would keep this file too, but not one that lands
				// after the look.
				answers: [false],
				message: true,
				source: "another hand's\n",
				destination: null,
				left: [],
				// The file the move took, under the private name it could not leave.
				aside: ["else\n"],
			});
		});

		it("puts the file back by looking at the name first where the kernel refuses a rename that never replaces", async () => {
			if (!setNoReplaceRename) throw new Error("UNKNOWN: this build has no rename that never replaces to refuse");
			const links = noHardLinks();
			let refusals = 0;
			const error = await move([links.spy, ...replacedBeforeRemoval()], () => () => {
				refusals++;
				return null;
			});
			const { error: message, ...rest } = await outcome(error);
			expect({ refusals, message: REPLACED.test(String(message)), ...rest }).toEqual({
				refusals: 1,
				message: true,
				source: "else\n",
				destination: null,
				left: [],
				aside: [],
			});
		});

		it("keeps a file already under the source's name by looking first where the kernel refuses a rename that never replaces", async () => {
			if (!setNoReplaceRename) throw new Error("UNKNOWN: this build has no rename that never replaces to refuse");
			const links = noHardLinks();
			let refusals = 0;
			const error = await move([links.spy, ...replacedBeforeRemoval()], () => () => {
				refusals++;
				// Another hand's file is under the name before the look, which must find it.
				fs.writeFileSync(source, "another hand's\n");
				return null;
			});
			const { error: message, ...rest } = await outcome(error);
			expect({ refusals, message: REPLACED.test(String(message)), ...rest }).toEqual({
				refusals: 1,
				message: true,
				source: "another hand's\n",
				destination: null,
				left: [],
				aside: ["else\n"],
			});
		});

		it("puts the file back by looking at the name first where the addon has no rename that never replaces", async () => {
			if (!setNoReplaceRename) throw new Error("UNKNOWN: this build has no rename that never replaces to take away");
			const links = noHardLinks();
			const error = await move([links.spy, ...replacedBeforeRemoval()], () => undefined);
			const { error: message, ...rest } = await outcome(error);
			expect({ message: REPLACED.test(String(message)), ...rest }).toEqual({
				message: true,
				source: "else\n",
				destination: null,
				left: [],
				aside: [],
			});
		});

		it("puts the file back by looking at the name first where a stale addon stands in for the rename", async () => {
			if (!setNoReplaceRename) throw new Error("UNKNOWN: this build has no rename that never replaces to stub");
			// The stand-in pi-natives gives an addon built before the export: it throws before it touches a file. The
			// join's loader also records whether the addon was built from other sources; the release before it does not.
			const stale = {
				path: path.join(dir, "pi_natives.node"),
				version: "19.8.0",
				packageVersion: "19.9.0",
				stale: true,
				builtFromOtherSources: false,
			} as NativeAddonStatus;
			const standIn = missingNativeExport("renameNoReplaceSync", stale);
			const links = noHardLinks();
			const error = await move([links.spy, ...replacedBeforeRemoval()], () => standIn);
			const { error: message, ...rest } = await outcome(error);
			expect({ standIn: typeof standIn, message: REPLACED.test(String(message)), ...rest }).toEqual({
				standIn: "function",
				message: true,
				source: "else\n",
				destination: null,
				left: [],
				aside: [],
			});
		});

		it("keeps the file under its private name when the rename that never replaces fails, whatever its error names", async () => {
			if (!setNoReplaceRename) throw new Error("UNKNOWN: this build has no rename that never replaces to fail");
			const links = noHardLinks();
			let calls = 0;
			const error = await move([links.spy, ...replacedBeforeRemoval()], () => (from, to) => {
				calls++;
				// The call's own failure, where a path happens to hold a stale addon's words: not a refusal.
				const words = "@oh-my-pi/pi-natives export `renameNoReplaceSync` is missing";
				throw new Error(`Failed to rename ${from} to ${to}/${words}: No such file or directory (os error 2)`);
			});
			const { error: message, ...rest } = await outcome(error);
			expect({ calls, message: REPLACED.test(String(message)), ...rest }).toEqual({
				calls: 1,
				message: true,
				source: null,
				destination: null,
				left: [],
				aside: ["else\n"],
			});
		});
	});

	describe.skipIf(process.platform === "win32")("a symlinked source", () => {
		let target: string;

		beforeEach(() => {
			target = path.join(dir, "target.jsonl");
			fs.renameSync(source, target);
			fs.symlinkSync(target, source);
		});

		const isLink = (file: string) => {
			try {
				return fs.lstatSync(file).isSymbolicLink();
			} catch {
				return false;
			}
		};

		it("control: moves the file the link points at and removes only the link", async () => {
			const error = await withSpies([], () => moveFileAcrossDevices(source, destination));
			expect({ ...(await outcome(error)), link: isLink(source), target: fs.readFileSync(target, "utf8") }).toEqual({
				error: undefined,
				source: null,
				destination: "body\n",
				left: ["journal.jsonl"],
				aside: [],
				link: false,
				target: "body\n",
			});
		});

		it("keeps the link and publishes no copy when its removal fails before it takes effect", async () => {
			const spies = onRemovalOf(source, () => {
				throw fsError("EACCES", "EACCES: permission denied, unlink");
			});
			const error = await withSpies(spies, () => moveFileAcrossDevices(source, destination));
			expect({ ...(await outcome(error)), link: isLink(source) }).toEqual({
				error: "EACCES: permission denied, unlink",
				source: "body\n",
				destination: null,
				left: [],
				aside: [],
				link: true,
			});
		});
	});
});

describe("a session move across devices", () => {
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

	/** A session with three user turns and an assistant reply on disk, and where its move puts its journal. */
	async function persistedSession() {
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
		return { session, cwdB, from, destinationDir, to: path.join(destinationDir, path.basename(from)) };
	}

	/** The journal's rename fails as one across devices does, so the move copies it. */
	function renameCrossesDevices(from: string) {
		const rename = fs.promises.rename.bind(fs.promises);
		return spyOn(fs.promises, "rename").mockImplementation(async (a, b) => {
			if (path.resolve(a.toString()) === from) throw fsError("EXDEV", "EXDEV: cross-device link not permitted");
			return rename(a, b);
		});
	}

	const turns = (file: string) =>
		fs.existsSync(file)
			? loadEntriesFromFile(file).then(entries =>
					entries.flatMap(entry =>
						entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
					),
				)
			: Promise.resolve(null);

	it("keeps the session at the destination with every turn when the source's name is gone at its removal", async () => {
		const { session, cwdB, from, destinationDir, to } = await persistedSession();
		// Another hand removes the source just as the move removes it.
		const spies = [
			renameCrossesDevices(from),
			...onRemovalOf(from, remove => {
				fs.rmSync(from, { force: true });
				remove();
			}),
		];
		const error = await withSpies(spies, () => session.moveTo(cwdB, destinationDir));
		expect({
			error: error instanceof Error ? error.message : error,
			at: session.getSessionFile() === to,
			destination: await turns(to),
			source: await turns(from),
		}).toEqual({ error: undefined, at: true, destination: ["turn 0", "turn 1", "turn 2"], source: null });
		await session.close();
	});

	it("leaves a journal another file replaced during the copy at the source, untouched, and moves nothing", async () => {
		const { session, cwdB, from, destinationDir, to } = await persistedSession();
		// Another session's journal, of the same length, replaces this one while the copy is flushed.
		const other = fs.readFileSync(from, "utf8").replaceAll(session.getSessionId(), Bun.randomUUIDv7());
		let replaced = false;
		const flush = onFlush(() => {
			if (replaced) return;
			replaced = true;
			replaceWith(from, other);
		});
		const error = await withSpies([renameCrossesDevices(from), ...flush.spies], () =>
			session.moveTo(cwdB, destinationDir),
		);
		expect({
			replaced,
			error: error instanceof Error ? error.name : error,
			at: session.getSessionFile() === from,
			source: fs.readFileSync(from, "utf8") === other,
			destination: fs.existsSync(to),
		}).toEqual({ replaced: true, error: "MoveSourceChangedError", at: true, source: true, destination: false });
		await session.close().catch(() => undefined);
	});

	it("moves the journal the session itself rewrote while the copy was flushed", async () => {
		const { session, cwdB, from, destinationDir, to } = await persistedSession();
		const identity = (file: string) => {
			const stats = fs.statSync(file);
			return `${stats.dev}:${stats.ino}`;
		};
		const first = identity(from);
		let rewritten: boolean | undefined;
		const flush = onFlush(async () => {
			if (rewritten !== undefined) return;
			rewritten = false;
			// A title held for the move's own rewrite, then a turn: the session rewrites its journal whole, as a new file.
			await session.setSessionName("named during the copy", "user");
			session.appendMessage({ role: "user", content: "turn during the copy", timestamp: 9 });
			rewritten = identity(from) !== first;
		});
		const error = await withSpies([renameCrossesDevices(from), ...flush.spies], () =>
			session.moveTo(cwdB, destinationDir),
		);
		if (!rewritten) throw new Error("UNKNOWN: the session's writes during the copy did not replace its journal");
		expect({
			error: error instanceof Error ? error.message : error,
			at: session.getSessionFile() === to,
			destination: await turns(to),
			source: await turns(from),
		}).toEqual({
			error: undefined,
			at: true,
			destination: ["turn 0", "turn 1", "turn 2", "turn during the copy"],
			source: null,
		});
		await session.close();
	});
});
